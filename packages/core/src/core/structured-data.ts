import { ErrorCode } from '../constants';
import type { WtEngine } from './engine';
import { getEngineInternalHost } from './engine-internal';
import type { EngineSchema } from './engine-schema';
import { WtProtocolError } from './errors';
import type {
  ChangeSet,
  EvalError,
  ReadonlyBlackboard,
  StructuredData,
  StructuredExportOptions,
  StructuredImportOptions,
  StructuredValue,
} from './model';
import { parseTemplatePath } from './path';
import {
  type Location,
  ROOT,
  StructuredBoundary,
  StructuredOperation,
  element,
  property,
} from './structured-json';
import type { Shape } from './structured-shape';
import { cloneEvalError } from './transaction';

/** Project committed domain values in presentation order. Use exportState for persistence. */
export function toStructuredData(
  engine: WtEngine,
  options?: StructuredExportOptions,
): StructuredData {
  return getEngineInternalHost(engine).toStructuredData(options);
}

/** Atomically replace or patch domain inputs. Every supplied collection receives new row keys. */
export function importStructuredData(
  engine: WtEngine,
  data: unknown,
  options: StructuredImportOptions,
): ChangeSet {
  return getEngineInternalHost(engine).importStructuredData(data, options);
}

export function assertShape(model: EngineSchema, json: StructuredBoundary): void {
  const path = model.shape.issue();
  if (path === undefined) return;
  let at = ROOT;
  for (const part of parseTemplatePath(path) ?? []) {
    if (part.kind === 'field') at = property(at, part.name);
    else if (part.kind === 'index') {
      const key = model.rowRegistry.getRowKey(at.path, part.index);
      const offset = key && model.rowRegistry.order(at.path)?.rank(key);
      if (typeof offset !== 'number') break;
      at = element(at, offset, part.index);
    } else break;
  }
  json.fail('shape', { ...at, path });
}

export function projectStructuredData(
  model: EngineSchema,
  board: ReadonlyBlackboard,
  active: boolean,
  options?: StructuredExportOptions,
): StructuredData {
  model.assertCompiled();
  if (active)
    throw new WtProtocolError(
      ErrorCode.TransactionAlreadyActive,
      'Structured projection requires committed state.',
    );
  const json: StructuredBoundary = new StructuredBoundary(StructuredOperation.Export);
  const computed = json.includeComputed(options);
  assertShape(model, json);

  function fail(error: EvalError, at: Location): never {
    json.fail('evaluation', at, error.code, { error: cloneEvalError(error) });
  }

  function project(shape: Shape | undefined, at: Location): StructuredData {
    const entries = shape?.children;
    if (!entries) return Object.freeze({});
    const output: Record<string, StructuredValue> = Object.create(null);
    for (const name of [...entries.keys()].sort()) {
      const child = entries.get(name);
      if (!child) continue;
      const { field, item } = child;
      if (!computed && field?.rule !== undefined) continue;
      const next = property(at, name);
      const path = next.path;
      const container = item !== undefined || !field || field.group;
      if (container && !model.containers.has(path)) continue;
      if (field?.visibility) {
        const store = model.visibilityStore;
        const error = store.getError(path);
        if (error) fail(error, next);
        if (store.isOmitPath(path) && store.getCommitted(path) === false) continue;
      }
      if (item) {
        json.enter(next, name);
        json.capacity(next, model.rowRegistry.getRowCount(path));
        const rows: StructuredData[] = [];
        model.rowRegistry.order(path)?.forEach((_, index) => {
          const row = element(next, rows.length, index);
          json.enter(row);
          rows.push(project(child.rows?.get(index), row));
        });
        output[name] = Object.freeze(rows);
      } else if (container) {
        json.enter(next, name);
        output[name] = project(child, next);
      } else {
        const node = board.get(path);
        if (node?.kind === 'error') fail(node.error, next);
        if (node) output[name] = json.copy(node.value, next, name);
      }
    }
    // Define own data properties even if the prototype has an inherited setter.
    return Object.freeze({ ...output });
  }

  json.enter(ROOT);
  return project(model.shape.root, ROOT);
}
