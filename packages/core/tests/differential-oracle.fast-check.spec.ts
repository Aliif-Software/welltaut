import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { isDeepStrictEqual } from 'node:util';

import fc from 'fast-check';
import { it } from 'vitest';

import { restoreOwnedState } from '../src/adapter';
import { CommandType, ErrorCode, ResetMode, ResetScope } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { getEngineInternalHost } from '../src/core/engine-internal';
import { EngineHistory } from '../src/core/history';
import {
  type ActionCommand,
  type CollectionRowEntry,
  type EngineValue,
  type ExportedEngineState,
  HiddenValueBehavior,
  PrecisionMode,
  type WtField,
  type WtSchema,
} from '../src/core/model';
import { type CustomValidatorFn, WtValidation } from '../src/validation/wt-validation';
import { referencePrecision, resolver } from './reference-precision';

const visibleWhen = (rule: string) => ({ rule, onHide: HiddenValueBehavior.Preserve });
const schema: WtSchema = {
  limit: { value: 1, validations: [{ rule: 'minimum', message: 'Below minimum' }] },
  price: { value: '2.5', precision: PrecisionMode.Decimal },
  subtotal: { rule: 'SUM(groups[*].items[*].line)' },
  first: {
    rule: 'SUM(groups[0].items[*].line)',
    visibility: visibleWhen('SUM(groups[0].items[*].line) >= 0'),
    validations: [{ rule: 'SUM(groups[0].items[*].line) >= 0', message: 'Negative' }],
  },
  rowCount: { rule: 'COUNT(groups[*].items[*])' },
  total: {
    rule: 'SUM(groups[*].items[*].qty) * price',
    validations: [{ rule: 'value >= limit', message: 'Total too small' }],
  },
  groups: {
    collection: {
      itemSchema: {
        weight: { value: 1 },
        items: {
          visibility: visibleWhen('weight >= 0'),
          collection: {
            itemSchema: {
              qty: { value: 0, validations: [{ rule: 'allowed', message: 'Rejected quantity' }] },
              line: { rule: 'qty * $parent.weight' },
              ratio: { rule: '$parent.weight / qty' },
            },
          },
        },
      },
    },
  },
};

const operation = fc.record({
  kind: fc.constantFrom(
    'set',
    'no-op',
    'decimal',
    'delete',
    'reset',
    'rule',
    'precision',
    'parentPrecision',
    'validation',
    'visibility',
    'default',
    'sparse',
    'container',
    'append',
    'remove',
    'quantity',
    'register',
    'batch',
    'rollback',
    'escape',
    'swallow',
    'preview',
    'undo',
    'redo',
    'json',
    'reject',
  ),
  amount: fc.integer({ min: -3, max: 3 }),
  slot: fc.nat(7),
  flag: fc.boolean(),
});

type Step = ReturnType<typeof operation.generate>['value'];

interface Snapshot {
  schema: WtSchema;
  inputs: Record<string, EngineValue>;
  rows: Record<string, readonly CollectionRowEntry[]>;
}

function runtime(schema: WtSchema, validators: Map<string, CustomValidatorFn>, fullScan = false) {
  let id = 0;
  const engine = new WtEngine({ clock: () => 1, idGenerator: () => String(++id) });
  if (fullScan) resolver(engine).isEffectiveDecimalPath = referencePrecision(engine);
  const validation = new WtValidation(engine);
  validation.registerValidators([...validators]);
  engine.compile(schema);
  return { engine, validation };
}

type Runtime = ReturnType<typeof runtime>;

// Registration and error insertion order can change after undo restores a removed row.
function byPath<T extends { readonly path: string }>(entries: readonly T[]) {
  return [...entries].sort((a, b) => a.path.localeCompare(b.path));
}

function observe({ engine, validation }: Runtime) {
  const declarations = engine.getSchema();
  const status = validation.getValidationStatus();
  const precision = resolver(engine);
  const paths = [
    ...Object.keys(declarations),
    'groups[*].items[*].line',
    'groups[0].items[*].line',
    'groups[*].items[*].qty',
  ];
  return {
    precision: Object.fromEntries(
      paths.map((path) => [path, precision.isEffectiveDecimalPath(path)]),
    ),
    schema: declarations,
    board: engine.getBlackboard().snapshot(),
    visibility: engine.evaluateVisibility(),
    visibilityErrors: Object.fromEntries(getEngineInternalHost(engine).getVisibilityErrors()),
    results: byPath(validation.getValidationResults()),
    status: { ...status, results: byPath(status.results), issues: byPath(status.issues) },
    slices: Object.fromEntries(
      Object.keys(declarations).map((path) => [path, validation.getFieldSlice(path)]),
    ),
    rows: engine.exportCollectionRows(),
  };
}

function verifyUnchanged(live: Runtime, history: EngineHistory, run: () => void) {
  const { engine, validation } = live;
  const capture = () => {
    const state = observe(live);
    const graph = Object.fromEntries(
      Object.keys(state.schema).map((path) => {
        const { dependencies, dependents } = engine.explain(path);
        return [path, { dependencies: dependencies.sort(), dependents: dependents.sort() }];
      }),
    );
    return {
      ...state,
      graph,
      history: history.getSnapshot(),
      schemaRevision: engine.getSchemaRevision(),
      validationRevision: validation.getValidationStatusRevision(),
    };
  };
  const snapshot = capture();
  let emissions = 0;
  const count = () => {
    emissions += 1;
  };
  const unsubscribe = engine.subscribe(count);
  const unsubscribeValidation = validation.subscribeToValidations(count);
  const unsubscribeStatus = validation.subscribeToValidationStatus(count);
  const unsubscribeHistory = history.subscribe(count);
  try {
    run();
    deepStrictEqual(capture(), snapshot);
    strictEqual(emissions, 0);
  } finally {
    unsubscribe();
    unsubscribeValidation();
    unsubscribeStatus();
    unsubscribeHistory();
  }
}

function pick(rows: readonly CollectionRowEntry[] | undefined, slot: number) {
  return rows?.[slot % rows.length];
}

/** Inputs, declarations and history come exclusively from commands, never from the live engine. */
class OracleModel {
  current: Snapshot = { schema: { ...schema }, inputs: { limit: 1, price: '2.5' }, rows: {} };
  readonly validators = new Map<string, CustomValidatorFn>([
    ['minimum', (value) => Number(value) >= 0],
    ['allowed', () => true],
  ]);
  private readonly past: Snapshot[] = [];
  private readonly future: Snapshot[] = [];
  // New keys remain monotone across undo. Validator registrations also survive rollback.
  private sequence = 0;

  materialize(next: Snapshot, path: string, index: number) {
    const rows = next.rows[path] ?? [];
    if (rows.some((row) => row.index === index)) return;
    const template = next.schema[path]?.collection?.itemSchema;
    if (!template) throw new Error(`Missing model collection ${path}`);
    const key = `${path}#${++this.sequence}`;
    next.rows[path] = [...rows, { key, index }].sort((a, b) => a.index - b.index);
    for (const [name, field] of Object.entries(template)) {
      const child = `${path}[${index}].${name}`;
      next.schema[child] = field;
      if (field.value !== undefined) next.inputs[child] = field.value;
    }
  }

  private remove(next: Snapshot, path: string, index: number) {
    const rows = next.rows[path]?.filter((row) => row.index !== index);
    if (rows?.length) next.rows[path] = rows;
    else delete next.rows[path];
    const prefix = `${path}[${index}].`;
    for (const child of Object.keys(next.schema)) {
      if (!child.startsWith(prefix)) continue;
      delete next.schema[child];
      delete next.inputs[child];
      delete next.rows[child];
    }
  }

  private register(validation: WtValidation, amount: number, multi: boolean) {
    const minimum: CustomValidatorFn = (value) => Number(value) >= amount;
    this.validators.set('minimum', minimum);
    if (multi) {
      const allowed: CustomValidatorFn = (value) => value !== amount;
      this.validators.set('allowed', allowed);
      validation.registerValidators([
        ['minimum', minimum],
        ['allowed', allowed],
      ]);
    } else validation.registerValidator('minimum', minimum);
  }

  step(live: Runtime, history: EngineHistory, { kind, amount, slot, flag }: Step) {
    const { engine, validation } = live;
    const before = this.current;
    if (kind === 'undo' || kind === 'redo') {
      const undo = kind === 'undo';
      const target = (undo ? this.past : this.future).pop();
      strictEqual(undo ? history.undo() : history.redo(), target !== undefined);
      if (target) {
        (undo ? this.future : this.past).push(before);
        this.current = target;
      }
      return;
    }
    // Only new records and arrays are written. Prior checkpoints retain their declarations.
    const next = {
      schema: { ...before.schema },
      inputs: { ...before.inputs },
      rows: { ...before.rows },
    };
    const group = pick(next.rows.groups, slot);
    const collection = group ? `groups[${group.index}].items` : 'groups';
    const item = pick(next.rows[collection], slot);
    const qty = item ? `${collection}[${item.index}].qty` : 'limit';
    const target = flag ? qty : 'limit';
    const set = (path: string, payload: EngineValue) => {
      engine.dispatch({ type: CommandType.SetValue, path, payload });
      // Signed zero is normalized at each engine input boundary.
      next.inputs[path] = Object.is(payload, -0) ? 0 : payload;
    };
    const patch = (path: string, payload: WtField) => {
      engine.dispatch({ type: CommandType.PatchMetadata, path, payload });
      next.schema[path] = { ...next.schema[path], ...payload };
      if (payload.value !== undefined) next.inputs[path] = payload.value;
    };
    switch (kind) {
      case 'set':
        set('limit', flag ? amount : slot % 2 === 0 ? -0 : null);
        break;
      case 'quantity':
        set(qty, amount);
        break;
      case 'no-op':
        if (next.inputs[target] !== undefined) set(target, next.inputs[target]);
        else set('price', next.inputs.price ?? null);
        break;
      case 'decimal':
        set('price', flag ? `${amount}.25` : null);
        break;
      case 'delete':
        engine.dispatch({ type: CommandType.Delete, path: target });
        delete next.inputs[target];
        break;
      case 'reset': {
        const scope = flag ? ResetScope.Subtree : ResetScope.Path;
        const mode = slot % 2 === 0 ? ResetMode.ToSchemaDefault : ResetMode.Delete;
        const path = flag ? 'groups' : qty;
        engine.dispatch({ type: CommandType.Reset, path, payload: { scope, mode } });
        for (const [name, field] of Object.entries(next.schema)) {
          if (flag ? !name.startsWith('groups[') : name !== path) continue;
          if (mode === ResetMode.Delete || field.value === undefined) delete next.inputs[name];
          else next.inputs[name] = field.value;
        }
        break;
      }
      case 'rule':
        patch('total', { rule: `SUM(groups[*].items[*].qty) * price + ${slot}` });
        break;
      case 'precision':
        patch('price', {
          precision:
            next.schema.price?.precision === PrecisionMode.Decimal
              ? PrecisionMode.Standard
              : PrecisionMode.Decimal,
        });
        break;
      case 'parentPrecision': {
        if (!group) break;
        const path = `groups[${group.index}].weight`;
        const decimal = next.schema[path]?.precision !== PrecisionMode.Decimal;
        patch(path, {
          precision: decimal ? PrecisionMode.Decimal : PrecisionMode.Standard,
          value: decimal ? String(amount) : amount,
        });
        break;
      }
      case 'validation':
        patch('total', {
          validations: [{ rule: `value >= limit + ${slot}`, message: 'Low total' }],
        });
        break;
      case 'visibility':
        patch('price', { visibility: visibleWhen(flag ? '1 / limit > 0' : 'limit >= 0') });
        break;
      case 'default':
        patch(target, { value: amount });
        break;
      case 'container':
      case 'sparse': {
        const index = slot + 2;
        const nested = `groups[${index}].items`;
        this.materialize(next, 'groups', index);
        if (kind === 'container') {
          patch(nested, { visibility: visibleWhen(`weight >= ${slot}`) });
        } else {
          this.materialize(next, nested, index);
          patch(`${nested}[${index}].qty`, { value: amount });
        }
        break;
      }
      case 'append':
      case 'remove': {
        const path = slot % 3 === 0 ? 'groups' : collection;
        const row = pick(next.rows[path], slot);
        if (kind === 'remove' && row) {
          if (flag) engine.removeItemByKey(path, row.key);
          else engine.removeItem(path, row.index);
          this.remove(next, path, row.index);
        } else {
          const index = (next.rows[path]?.at(-1)?.index ?? -1) + 1;
          const input = path === 'groups' ? 'weight' : 'qty';
          engine.appendItem(path, { [input]: amount });
          this.materialize(next, path, index);
          next.inputs[`${path}[${index}].${input}`] = amount;
        }
        break;
      }
      case 'register':
        this.register(validation, amount, flag);
        break;
      case 'batch':
      case 'rollback': {
        const rollback = new Error('Abort savepoint');
        const batch = () =>
          engine.batch((send) => {
            send({ type: CommandType.SetValue, path: 'limit', payload: amount });
            throws(
              () =>
                engine.batch((inner) => {
                  inner({ type: CommandType.AppendItem, path: collection });
                  inner({
                    type: CommandType.PatchMetadata,
                    path: 'total',
                    payload: { rule: '42' },
                  });
                  if (slot % 2 === 0) this.register(validation, amount, flag);
                  throw rollback;
                }),
              (error) => error === rollback,
            );
            if (slot % 2 === 1) this.register(validation, amount, flag);
            if (kind === 'rollback') throw rollback;
          });
        if (kind === 'rollback') throws(batch, (error) => error === rollback);
        else {
          batch();
          next.inputs.limit = amount;
        }
        break;
      }
      case 'escape':
        verifyUnchanged(live, history, () => {
          let escaped: (() => void) | undefined;
          const rollback = new Error('Abort the originating batch');
          const capture = () =>
            engine.batch((send) => {
              escaped = () =>
                send({
                  type: CommandType.PatchMetadata,
                  path: 'total',
                  payload: { rule: String(amount) },
                });
              if (slot % 2 === 0) throw rollback;
            });
          if (slot % 2 === 0) throws(capture, (error) => error === rollback);
          else capture();
          const stale = escaped;
          if (stale === undefined) throw new Error('Dispatcher was not supplied');
          const reject = () => throws(stale, { code: ErrorCode.NoActiveTransaction });
          if (flag) engine.batch(reject);
          else reject();
        });
        break;
      case 'swallow':
        verifyUnchanged(live, history, () => {
          const failing = () =>
            engine.batch((send) => {
              send({ type: CommandType.SetValue, path: target, payload: amount });
              send({ type: CommandType.AppendItem, path: collection });
              // Catch the command failure locally. Its frame still has to roll back.
              throws(
                () =>
                  send({
                    type: CommandType.PatchMetadata,
                    path: 'total',
                    payload: { rule: 'total + 1' },
                  }),
                { code: ErrorCode.CompileCycleDetected },
              );
            });
          const reject = () => throws(failing, { code: ErrorCode.CompileCycleDetected });
          if (flag) engine.batch(reject);
          else reject();
        });
        break;
      case 'preview':
        verifyUnchanged(live, history, () => {
          const commands: ActionCommand[] = [
            { type: CommandType.SetValue, path: 'limit', payload: amount },
            { type: CommandType.AppendItem, path: collection },
            { type: CommandType.PatchMetadata, path: 'total', payload: { rule: '1 / limit' } },
          ];
          const preview = engine.preview(commands);
          const fresh = runtime(before.schema, this.validators, true);
          try {
            restoreOwnedState(fresh.engine, {
              version: 1,
              values: before.inputs,
              errors: {},
              rowKeys: before.rows,
            });
            fresh.engine.execute(commands);
            engine.withPreview(commands, (view, changes) => {
              deepStrictEqual(changes.changes, preview.changes);
              deepStrictEqual(changes.errors, preview.errors);
              for (const path of Object.keys(fresh.engine.getSchema())) {
                const expected = fresh.engine.explain(path);
                const actual = view.explain(path);
                deepStrictEqual(actual.value, expected.value);
                strictEqual(actual.error?.code, expected.error?.code);
                strictEqual(actual.visible, expected.visible);
                strictEqual(
                  resolver(engine).isEffectiveDecimalPath(path),
                  resolver(fresh.engine).isEffectiveDecimalPath(path),
                );
              }
              deepStrictEqual(
                view.getCollectionRows(collection).map((row) => row.index),
                fresh.engine.getCollectionRows(collection).map((row) => row.index),
              );
            });
          } finally {
            fresh.engine.destroy();
          }
        });
        break;
      case 'reject':
        // Reject an invalid declaration or validation after staging a real structural change.
        throws(
          () =>
            engine.batch((send) => {
              send({ type: CommandType.AppendItem, path: collection });
              send({
                type: CommandType.PatchMetadata,
                path: flag ? `${collection}[0${slot}].qty` : target,
                payload: flag
                  ? { value: amount }
                  : { validations: [{ rule: 'value >', message: 'Broken' }] },
              });
            }),
          { code: flag ? ErrorCode.InvalidCommand : ErrorCode.CompileInvalidMetadata },
        );
        break;
      case 'json': {
        const state: ExportedEngineState = JSON.parse(JSON.stringify(engine.exportState()));
        const imported = runtime(before.schema, this.validators);
        try {
          imported.engine.importState(state, { applyDefaults: false });
          deepStrictEqual(imported.engine.exportState(), state);
          this.compare(imported, before);
        } finally {
          imported.engine.destroy();
        }
        break;
      }
    }
    // An explicit DELETE is recorded even if the value was already absent.
    if (kind === 'delete' || !isDeepStrictEqual(before, next)) {
      this.past.push(before);
      this.future.length = 0;
      this.current = next;
    }
  }

  private compare(live: Runtime, expected: Snapshot) {
    const reference = runtime(expected.schema, this.validators, true);
    try {
      restoreOwnedState(reference.engine, {
        version: 1,
        values: expected.inputs,
        errors: {},
        rowKeys: expected.rows,
      });
      // Node's strict comparison uses Object.is for primitives, including signed zero.
      const actual = observe(live);
      deepStrictEqual(actual.schema, expected.schema);
      deepStrictEqual(actual.rows, expected.rows);
      for (const [path, input] of Object.entries(expected.inputs)) {
        deepStrictEqual(actual.board[path], { kind: 'value', value: input });
      }
      deepStrictEqual(actual, observe(reference));
    } finally {
      reference.engine.destroy();
    }
  }

  check(live: Runtime, history: EngineHistory) {
    deepStrictEqual(history.depth(), { undo: this.past.length, redo: this.future.length });
    strictEqual(history.canUndo(), this.past.length > 0);
    strictEqual(history.canRedo(), this.future.length > 0);
    this.compare(live, this.current);
  }
}

it(
  'matches fresh evaluation and independent history after every mixed command',
  { timeout: 30_000 },
  () => {
    fc.assert(
      fc.property(fc.array(operation, { minLength: 25, maxLength: 40 }), (steps) => {
        const model = new OracleModel();
        const live = runtime(schema, model.validators);
        for (const path of ['groups', 'groups[0].items']) {
          live.engine.appendItem(path);
          model.materialize(model.current, path, 0);
        }
        const history = new EngineHistory(live.engine);
        history.attach();
        try {
          model.check(live, history);
          for (const step of steps) {
            model.step(live, history, step);
            model.check(live, history);
          }
        } finally {
          history.detach();
          live.engine.destroy();
        }
      }),
      {
        numRuns: 100,
        seed: Number(process.env.FC_SEED ?? 160918),
        path: process.env.FC_PATH ?? '',
      },
    );
  },
);
