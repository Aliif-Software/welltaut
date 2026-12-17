import { expect, it } from 'vitest';

import { CommandType, PrecisionMode, WtEngine, WtValidation, type WtSchema } from '../src';
import { PrecisionResolver } from '../src/core/engine-precision';
import { RowMap } from '../src/core/row-index';

// Include setup, compilation, dispatch, staged reads, commit, validation and
// disposal. Count work by kind so a large linear component cannot hide a scan.
function countWork(run: () => void) {
  const work = { maps: 0, sets: 0, slots: 0, schema: 0, precision: 0, queries: 0 };
  const restore: (() => void)[] = [];
  function count(target: object, key: string, kind: keyof typeof work) {
    const original: unknown = Reflect.get(target, key);
    if (typeof original !== 'function') throw new Error(key);
    const own = Object.hasOwn(target, key);
    restore.push(() =>
      own ? Reflect.set(target, key, original) : Reflect.deleteProperty(target, key),
    );
    Reflect.set(target, key, function (this: unknown, ...args: unknown[]) {
      const result: unknown = Reflect.apply(original, this, args);
      work[kind] += kind === 'schema' && Array.isArray(result) ? result.length : 1;
      return result;
    });
  }
  try {
    count(Object.getPrototypeOf(new Map().keys()), 'next', 'maps');
    count(Object.getPrototypeOf(new Set().keys()), 'next', 'sets');
    count(Object.getPrototypeOf(new RowMap().entries()), 'next', 'slots');
    for (const key of ['get', 'set', 'delete']) count(RowMap.prototype, key, 'slots');
    for (const key of ['keys', 'entries', 'values']) count(Object, key, 'schema');
    count(PrecisionResolver.prototype, 'isEffectiveDecimalPath', 'queries');
    for (const key of ['evaluateEffectiveDecimalPath', 'resolveWildcardEffectiveDecimal'])
      count(PrecisionResolver.prototype, key, 'precision');
    run();
  } finally {
    for (const undo of restore) undo();
  }
  return work;
}

const decimal = PrecisionMode.Decimal;
const append = { type: CommandType.AppendItem, path: 'items' } as const;

function flat(size: number, mode: string) {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const exact = mode === 'decimal';
  const override = mode === 'override';
  const mixed = mode === 'mixed';
  const p = exact ? { value: '1', precision: decimal } : { value: 1 };
  const itemSchema = {
    p,
    twice: { rule: 'p * 2' },
    line: { rule: 'twice + 1', validations: [{ rule: 'p > 0', message: 'positive' }] },
    ...(mixed ? { fee: { precision: decimal, value: '1' }, price: { rule: 'fee + 1' } } : {}),
  };
  const schema: WtSchema = {
    items: { collection: { itemSchema } },
    total: { rule: 'SUM(items[*].line)' },
    ...(mixed ? { fees: { rule: 'SUM(items[*].price)' } } : {}),
  };
  if (override) schema['unrelated'] = { precision: decimal, value: '0' };
  engine.compile(schema);
  engine.batch((dispatch) => {
    for (let i = 0; i < size; i++) dispatch(append);
  });
  const initial = engine.explain('total').value;
  if (initial !== (exact ? String(size * 3) : size * 3)) throw new Error('append');
  if (mixed && engine.explain('fees').value !== String(2 * size)) throw new Error('fees');
  if (mode === 'reverse' || mode === 'replace') {
    engine.batch((dispatch) => {
      for (let i = size - 1; i >= 0; i--) {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'items',
          index: mode === 'reverse' ? i : size - 1,
        });
        if (mode === 'replace') dispatch(append);
      }
    });
    if (engine.explain('total').value !== (mode === 'reverse' ? 0 : 3 * size))
      throw new Error(mode);
  } else if (mode === 'patch') {
    engine.batch((dispatch) => {
      for (let i = 0; i < size; i++) {
        dispatch({
          type: CommandType.PatchMetadata,
          path: `items[${i}].p`,
          payload: { precision: decimal, value: '1' },
        });
        dispatch({
          type: CommandType.PatchMetadata,
          path: `items[${i}].extra`,
          payload: { value: 1 },
        });
      }
    });
    if (engine.explain('total').value !== String(3 * size)) throw new Error('patch');
    engine.batch((dispatch) => {
      for (let index = size - 1; index >= 0; index--)
        dispatch({ type: CommandType.RemoveItem, path: 'items', index });
    });
    if (engine.explain('total').value !== 0 || engine.explain('items[0].extra').exists)
      throw new Error('extras');
  } else if (override) {
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: `items[${size - 1}].p`,
      payload: { precision: decimal, value: '1' },
    });
    engine.batch((dispatch) => {
      for (let i = 0; i < size; i++) {
        dispatch(append);
        // Force repeated type checks without repeatedly summing the column.
        engine.explain(`items[${size + i}].line`);
      }
    });
    if (engine.explain('total').value !== String(size * 6)) throw new Error('override');
  } else {
    engine.batch((dispatch) => {
      for (let i = 0; i < size; i++)
        dispatch({ type: CommandType.SetValue, path: `items[${i}].p`, payload: exact ? '2' : 2 });
    });
    const snapshot = engine.exportState();
    engine.importState({ version: 1, values: {}, errors: {} });
    engine.importState(snapshot);
    if (engine.explain('total').value !== (exact ? String(size * 5) : size * 5))
      throw new Error('import');
  }
  if (!validation.getValidationStatus().ready) throw new Error('validation');
  engine.destroy();
}

function nested(size: number) {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const rule = 'SUM(items[*].line)';
  engine.compile({
    orders: {
      collection: {
        itemSchema: {
          rate: { precision: decimal, value: '1' },
          items: {
            collection: { itemSchema: { p: { value: 1 }, line: { rule: 'p * $parent.rate' } } },
          },
          subtotal: { rule, validations: [{ rule: rule + ' > 0', message: 'positive' }] },
        },
      },
    },
    total: { rule: 'SUM(orders[*].subtotal)' },
  });
  const values: Record<string, number> = {};
  for (let i = 0; i < size; i++) values[`orders[${i}].items[3].p`] = 2;
  engine.importState({ version: 1, values, errors: {} });
  if (engine.explain('total').value !== String(2 * size) || !validation.getValidationStatus().ready)
    throw new Error('nested import');
  engine.importState(engine.exportState());
  engine.batch((dispatch) => {
    for (let index = size - 1; index >= 0; index--)
      dispatch({ type: CommandType.RemoveItem, path: 'orders', index });
  });
  if (engine.getCollectionRows('orders').length) throw new Error('prune');
  engine.destroy();
}

// No shared total. Each read is a function of one parent's own children.
function subtotals(size: number, mode: string) {
  const engine = new WtEngine();
  const existing = mode === 'existing subtotal';
  const validation = existing ? new WtValidation(engine) : undefined;
  const itemSchema = { p: { value: '0.1', precision: decimal } };
  engine.compile({
    orders: {
      collection: {
        itemSchema: {
          items: { collection: { itemSchema } },
          subtotal: { rule: 'SUM(items[*].p)' },
          ...(validation
            ? { check: { validations: [{ rule: 'SUM(items[*].p) == 0.1', message: 'amount' }] } }
            : {}),
        },
      },
    },
  });
  const parent = { ...append, path: 'orders' };
  if (existing) {
    engine.batch((send) => {
      for (let i = 0; i < size; i++) send(parent);
    });
  }
  engine.batch((send) => {
    for (let i = 0; i < size; i++) {
      if (!existing) send(parent);
      const prefix = `orders[${i}].`;
      send({ ...append, path: prefix + 'items' });
      if (mode !== 'deferred subtotal' && engine.explain(prefix + 'subtotal').value !== '0.1')
        throw new Error('subtotal');
    }
  });
  if (engine.explain(`orders[${size - 1}].subtotal`).value !== '0.1') throw new Error('commit');
  if (validation && !validation.getValidationStatus().ready) throw new Error('subtotal validation');
  engine.destroy();
}

function nestedPatch(size: number) {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const itemSchema = {
    p: { value: 1 },
    line: { rule: 'extra + p', validations: [{ rule: 'extra > 0', message: 'positive' }] },
  };
  engine.compile({
    extra: { value: 2 },
    orders: { collection: { itemSchema: { items: { collection: { itemSchema } } } } },
    total: { rule: 'SUM(orders[*].items[*].line)' },
  });
  const path = 'orders[0].items';
  engine.appendItem('orders');
  engine.batch((send) => {
    for (let i = 0; i < size; i++) send({ ...append, path });
  });
  engine.batch((send) => {
    for (let i = 0; i < size; i++)
      send({
        type: CommandType.PatchMetadata,
        path: `${path}[${i}].extra`,
        payload: { precision: decimal, value: '0.5' },
      });
  });
  if (
    engine.explain('total').value !== String(size * 1.5) ||
    !validation.getValidationStatus().ready
  )
    throw new Error('nested patch');
  engine.destroy();
}

function rebind(size: number) {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const schema: WtSchema = {
    items: { collection: { itemSchema: { p: { value: 1 }, line: { rule: 'p' } } } },
    total: { rule: 'SUM(items[*].line)' },
  };
  for (let i = 0; i < size; i++)
    schema[`items[${i}].line`] = {
      rule: 'p',
      validations: [{ rule: 'p > 0', message: 'positive' }],
    };
  engine.compile(schema, { allowUnresolvedDependencies: true });
  engine.dispatch({
    type: CommandType.PatchMetadata,
    path: 'p',
    payload: { precision: decimal, value: '1' },
  });
  if (engine.explain('total').value !== String(size) || !validation.getValidationStatus().ready)
    throw new Error('root');
  // This workload installs the missing row-local defaults on restore.
  // V2 otherwise preserves absent inputs.
  engine.importState(engine.exportState(), { applyDefaults: true });
  if (engine.explain('total').value !== size) throw new Error('local');
  engine.destroy();
}

it.each([
  'patch',
  'standard',
  'decimal',
  'mixed',
  'override',
  'reverse',
  'replace',
  'nested',
  'nested patch',
  'deferred subtotal',
  'staged subtotal',
  'existing subtotal',
  'rebind',
])('bounds %s collection work across a fourfold increase', (mode) => {
  const measure = (size: number) =>
    countWork(() => {
      if (mode === 'nested') nested(size);
      else if (mode === 'nested patch') nestedPatch(size);
      else if (mode.endsWith('subtotal')) subtotals(size, mode);
      else if (mode === 'rebind') rebind(size);
      else flat(size, mode);
    });
  const small = measure(256);
  const large = measure(1024);
  for (const key of ['maps', 'sets', 'slots', 'schema', 'precision', 'queries'] as const) {
    expect(large[key], `${mode} ${key}: ${small[key]} -> ${large[key]}`).toBeLessThanOrEqual(
      small[key] * 5,
    );
  }
});
