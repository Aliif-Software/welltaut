import { CommandOrigin, CommandType, ErrorCode, ResetScope } from '../constants';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import type { WtEngine } from './engine';
import type { EngineEvaluation } from './engine-evaluation';
import { getEngineInternalHost } from './engine-internal';
import type { EngineSchema } from './engine-schema';
import { WtProtocolError } from './errors';
import type {
  ActionCommand,
  ChangeSet,
  EngineValue,
  StructuredData,
  StructuredImportOptions,
  StructuredValue,
  WtField,
} from './model';
import { parseTemplatePath } from './path';
import { assertShape } from './structured-data';
import {
  type Location,
  ROOT,
  StructuredBoundary,
  StructuredOperation,
  element,
  isObject,
  property,
} from './structured-json';
import type { Shape } from './structured-shape';
import { type TransactionFrameSavepoint, valuesEqual } from './transaction';

/** Atomically replace or patch domain inputs. Every supplied collection receives new row keys. */
export function importStructuredData(engine: WtEngine, data: unknown, options: StructuredImportOptions): ChangeSet {
  return getEngineInternalHost(engine).importStructuredData(StructuredImport, data, options);
}

interface Replacement {
  readonly at: Location;
  readonly count: number;
  readonly keys: string[];
}

type Step = ActionCommand | { path: string; present: boolean };

function checkLeaf(value: StructuredValue, at: Location, json: StructuredBoundary): asserts value is EngineValue {
  if (isObject(value)) json.fail('shape', at);
  if (Array.isArray(value)) {
    for (const [i, child] of value.entries()) checkLeaf(child, element(at, i), json);
  }
}

/**
 * Plan the entire input without opening a frame, reserving keys or changing any registry. Execution uses ordinary
 * commands in one batch/savepoint.
 */
export class StructuredImport {
  // Avoid a top-level property read that retains the import planner in unrelated bundles.
  static get operation() {
    return StructuredOperation.Import;
  }

  private readonly json: StructuredBoundary = new StructuredBoundary(
    StructuredImport.operation,
    (at, target, value) => this.accept(at, target, value),
    (at, length) => this.checkCollectionBounds(at, length),
  );
  private readonly limits;
  private readonly rawData: unknown;
  private seenNewRows = 0;
  private readonly options;
  private readonly retirements: ActionCommand[] = [];
  private readonly steps: Step[] = [];
  private readonly regions = new Map<string, Replacement>();
  private readonly targets = new Map<string, Shape>();
  private readonly supplied = new Map<string, EngineValue>();
  private readonly absentParentInputs = new Set<string>();
  private planned: ActionCommand | undefined;
  private retired = 0;

  constructor(
    private readonly model: EngineSchema,
    private readonly evaluation: Pick<EngineEvaluation, 'readRawNode'>,
    data: unknown,
    options: StructuredImportOptions,
  ) {
    this.rawData = data;
    this.limits = model.getCollectionLimits();
    this.options = this.json.importOptions(options);
    assertShape(model, this.json);
    const root = model.shape.root;
    const owned = this.json.copy(data, ROOT, undefined, root);
    if (!isObject(owned)) this.json.fail('json');
    this.object(root, ROOT, owned, this.options.mode === 'replace', false);
    const registry = model.rowRegistry;
    let total = registry.getTotalRowCount() - this.retired;
    let sequence = registry.getRowKeySeq();
    for (const { at, count } of this.regions.values()) {
      this.quota(at, (total += count), this.limits.maxTotalCollectionRows, 'total rows');
      this.quota(at, (sequence += count), Number.MAX_SAFE_INTEGER, 'row key sequence');
    }
  }

  private checkCollectionBounds(at: Location, length: number): void {
    this.quota(at, length, this.limits.maxCollectionRows, 'rows');
    this.quota(at, length - 1, this.limits.maxCollectionIndex, 'slot index');
    this.seenNewRows += length;
    // Every supplied row survives into the final state; add retained rows on failure for an exact patch diagnostic.
    if (this.seenNewRows > this.limits.maxTotalCollectionRows) {
      const actual = this.retainedRows(this.rawData) + this.seenNewRows;
      this.quota(at, actual, this.limits.maxTotalCollectionRows, 'total rows');
    }
  }

  private retainedRows(data: unknown): number {
    if (this.options.mode === 'replace') return 0;
    const registry = this.model.rowRegistry;
    let retired = 0;
    const visit = (shape: Shape, value: unknown, path: string): void => {
      if (!isObject(value) || !shape.children) return;
      for (const [name, target] of shape.children) {
        const descriptor = Object.getOwnPropertyDescriptor(value, name);
        if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) continue;
        const childPath = path ? `${path}.${name}` : name;
        const entry = descriptor.value;
        if (target.item) {
          if (!Array.isArray(entry)) continue;
          registry.order(childPath)?.forEach((_, index) => {
            retired += registry.subtreeRowCount(childPath, index);
          });
        } else if (!target.field || target.field.group) {
          visit(target, entry, childPath);
        }
      }
    };
    visit(this.model.shape.root, data, '');
    return registry.getTotalRowCount() - retired;
  }

  private quota(at: Location, actual: number, limit: number, units: string): void {
    this.json.limit(at, actual, limit, units, ErrorCode.CollectionLimitExceeded);
  }

  private accept(at: Location, target: Shape | undefined, value: StructuredValue): void {
    if (!target) this.json.fail('unknownKey', at);
    const { field, item } = target;
    if (item) {
      if (!Array.isArray(value)) this.json.fail('shape', at);
    } else if (!field || field.group) {
      if (!isObject(value)) this.json.fail('shape', at);
    } else if (field.rule !== undefined) {
      this.json.fail('computed', at, ErrorCode.ReadOnlyComputedField);
    } else {
      this.supplied.set(at.path, this.input(field, at, value));
    }
  }

  private object(
    shape: Shape,
    parent: Location,
    data: StructuredData | undefined,
    replace: boolean,
    fresh: boolean,
  ): void {
    // A patch only looks up supplied names. Replacement must also visit
    // omitted declarations to delete old values or apply requested defaults.
    const names = replace ? [...(shape.children?.keys() ?? [])] : Object.keys(data ?? {});
    for (const name of names.sort()) {
      const at = property(parent, name);
      const { path } = at;
      const target = shape.children?.get(name);
      if (!target) this.json.fail('unknownKey', at);
      this.json.path(at);
      this.targets.set(path, target);
      const value = data?.[name];
      const { field, item } = target;
      if (item || !field || field.group) {
        this.steps.push({ path, present: value !== undefined });
        if (item) {
          if (value !== undefined && !Array.isArray(value)) this.json.fail('shape', at);
          this.collection(item, at, value ?? [], fresh);
        } else {
          if (value !== undefined && !isObject(value)) this.json.fail('shape', at);
          this.object(target, at, value, replace, fresh);
        }
      } else if (field.rule !== undefined) {
        continue;
      } else if (value !== undefined) {
        const payload = this.supplied.get(path);
        if (payload === undefined) this.json.fail('shape', at);
        this.steps.push({ type: CommandType.SetValue, path, payload });
      } else if (replace && data && this.options.applyDefaults && field.value !== undefined) {
        // An array default can legitimately be shared by every row template.
        const local = Array.isArray(field.value) ? new WeakSet<object>() : undefined;
        const payload = this.input(field, at, this.json.copy(field.value, at, undefined, undefined, local, true));
        this.steps.push({ type: CommandType.SetValue, path, payload });
      } else {
        // A derived write before a later presence step would otherwise
        // leave a stored input under an absent parent, invalid even in V2.
        if (!data) this.absentParentInputs.add(path);
        if (!fresh && this.evaluation.readRawNode(path)) this.steps.push({ type: CommandType.Delete, path });
      }
    }
  }

  private input(field: WtField, at: Location, value: StructuredValue): EngineValue {
    const decimal = isDecimalInput(field, this.model.defaultPrecision);
    if (decimal && value !== null && typeof value !== 'string') this.json.fail('decimal', at);
    checkLeaf(value, at, this.json);
    if (decimal) {
      try {
        return normalizeDecimalInput(value, this.model.decimalArithmetic, ErrorCode.InvalidCommand);
      } catch (error) {
        if (error instanceof WtProtocolError) this.json.fail('decimal', at);
        throw error;
      }
    }
    return value;
  }

  private collection(item: Shape, at: Location, rows: readonly StructuredValue[], fresh: boolean): void {
    const { path } = at;
    const count = rows.length;
    this.quota(at, count, this.limits.maxCollectionRows, 'rows');
    this.quota(at, count - 1, this.limits.maxCollectionIndex, 'slot index');
    this.regions.set(path, { at, count, keys: [] });
    if (!fresh) {
      const registry = this.model.rowRegistry;
      const retired: number[] = [];
      registry.order(path)?.forEach((_, index) => {
        this.retired += registry.subtreeRowCount(path, index);
        retired.push(index);
      });
      for (const index of retired.reverse()) this.retirements.push({ type: CommandType.RemoveItem, path, index });
    }
    for (const [slot, row] of rows.entries()) {
      const location = element(at, slot, slot);
      if (!isObject(row)) this.json.fail('shape', location);
      this.steps.push({ type: CommandType.AppendItem, path });
      this.object(item, location, row, true, true);
    }
  }

  /**
   * Consume the planned command exactly once. Plugins (even if they return the same command object) cannot rewrite
   * supplied inputs or redefine a replacement region. Ordinary business writes to other inputs are allowed.
   */
  checkCommand(command: ActionCommand): boolean {
    if (this.planned === command) {
      this.planned = undefined;
      return true;
    }
    if (!command || typeof command.path !== 'string') return false;
    const { path, type } = command;
    const bracket = path.indexOf('[');
    const withinReplacement = bracket !== -1 && this.regions.has(path.slice(0, bracket));
    if (type === CommandType.SetValue || type === CommandType.Delete || type === CommandType.Reset) {
      if (
        this.supplied.has(path) ||
        (type !== CommandType.Delete && this.absentParentInputs.has(path)) ||
        (type === CommandType.Reset &&
          command.payload?.scope === ResetScope.Subtree &&
          (this.targets.has(path) || withinReplacement))
      )
        this.conflict(path);
    } else {
      if (this.options.mode === 'replace' || this.targets.has(path)) this.conflict(path);
      if (withinReplacement) this.conflict(path);
    }
    return false;
  }

  conflict(path: string): never {
    // Planned arrays are dense. Their prospective slots are their pointers,
    // even if the old presentation still contains unrelated sparse slots.
    let at = ROOT;
    for (const part of parseTemplatePath(path) ?? []) {
      if (part.kind === 'field') at = property(at, part.name);
      if (part.kind === 'index') at = element(at, part.index, part.index);
    }
    this.json.fail('targetChanged', { ...at, path });
  }

  apply(send: (command: ActionCommand) => void, frame: TransactionFrameSavepoint | undefined): void {
    const { containers, rowRegistry } = this.model;
    const dispatch = (command: ActionCommand) => {
      this.planned = { ...command, origin: CommandOrigin.System };
      send(this.planned);
    };
    for (const command of this.retirements) dispatch(command);
    for (const step of this.steps) {
      if ('present' in step) {
        containers.set(step.path, step.present, frame);
        continue;
      }
      dispatch(step);
      if (step.type === CommandType.AppendItem) {
        const region = this.regions.get(step.path);
        if (!region) this.conflict(step.path);
        const key = rowRegistry.getRowKey(step.path, region.keys.length);
        if (key === undefined) this.conflict(step.path);
        region.keys.push(key);
      }
    }
    this.verify();
  }

  private verify(): void {
    const { shape, schema, rowRegistry, containers } = this.model;
    const issue = shape.issue();
    if (issue !== undefined) this.conflict(issue);
    for (const [path, { count, keys }] of this.regions) {
      if (rowRegistry.getRowCount(path) !== count) this.conflict(path);
      let offset = 0;
      rowRegistry.order(path)?.forEach((key, slot) => {
        if (slot !== offset || key !== keys[offset++]) this.conflict(path);
      });
    }
    // Nested metadata rollback restores equivalent cloned declarations.
    // A newly allocated row also has a shallow copy of its template.
    for (const [path, { field }] of this.targets) {
      const actual = Object.hasOwn(schema, path) ? schema[path] : undefined;
      if (!valuesEqual(actual, field)) this.conflict(path);
    }
    for (const step of this.steps) {
      if ('present' in step && containers.has(step.path) !== step.present) this.conflict(step.path);
    }
    this.quota(ROOT, rowRegistry.getTotalRowCount(), this.limits.maxTotalCollectionRows, 'total rows');
  }
}
