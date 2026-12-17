import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { CommandType, PrecisionMode, WtEngine } from '../dist/index.mjs';

const EXECUTE = 'execute';
const IMPORT = 'importState';
const APPEND = 'AppendItem in batch';
const INITIAL_PRICE = 1;
const UPDATED_PRICE = 2;
const SMALL_ROWS = 4_000;
const LARGE_ROWS = 16_000;
const WARMUP_ROWS = 256;

function createEngine(rows, aggregate) {
  const engine = new WtEngine();
  const schema = { items: { collection: { itemSchema: { p: { value: INITIAL_PRICE } } } } };
  if (aggregate) schema.s = { rule: 'SUM(items[*].p)' };
  for (let i = 0; i < rows; i++) {
    schema[`items[${i}].p`] = { value: INITIAL_PRICE };
  }
  engine.compile(schema);
  return engine;
}

function prepare(operation, rows) {
  if (operation === EXECUTE) {
    const commands = Array.from({ length: rows }, (_, index) => ({
      type: CommandType.SetValue,
      path: `items[${index}].p`,
      payload: UPDATED_PRICE,
    }));
    return (engine) => engine.execute(commands);
  }
  if (operation === IMPORT) {
    const source = createEngine(rows, true);
    const state = source.exportState();
    source.destroy();
    for (const path of Object.keys(state.values)) state.values[path] = UPDATED_PRICE;
    return (engine) => engine.importState(state);
  }
  assert.equal(operation, APPEND);
  return (engine) =>
    engine.batch((dispatch) => {
      for (let i = 0; i < rows; i++) {
        dispatch({ type: CommandType.AppendItem, path: 'items', payload: { p: UPDATED_PRICE } });
      }
    });
}

function measure(operation, rows, aggregate, samples) {
  const run = prepare(operation, rows);
  const times = [];
  for (let i = 0; i < samples; i++) {
    const engine = createEngine(operation === EXECUTE ? rows : 0, aggregate);
    globalThis.gc?.();
    const start = performance.now();
    run(engine);
    times.push(performance.now() - start);
    assert.equal(engine.getCollectionRows('items').length, rows);
    assert.equal(engine.explain(`items[${rows - 1}].p`).value, UPDATED_PRICE);
    if (aggregate) assert.equal(engine.explain('s').value, rows * UPDATED_PRICE);
    engine.destroy();
  }
  return { operation, rows, aggregate, times };
}

export function benchmarkBulkCollections(samples) {
  const results = [];
  for (const aggregate of [false, true]) {
    measure(EXECUTE, WARMUP_ROWS, aggregate, 1);
    results.push(measure(EXECUTE, SMALL_ROWS, aggregate, samples));
  }
  for (const operation of [APPEND, IMPORT]) {
    measure(operation, WARMUP_ROWS, true, 1);
    for (const rows of [SMALL_ROWS, LARGE_ROWS]) {
      results.push(measure(operation, rows, true, samples));
    }
  }
  return results;
}

function collectionPass(operation, rows, samples) {
  const nested = operation.startsWith('Nested');
  const remove = operation.endsWith('remove');
  const replace = operation === 'Replace highest';
  const decimal = operation === 'Decimal append';
  const mixed = operation === 'One override append';
  const p = decimal ? { value: '1', precision: PrecisionMode.Decimal } : { value: 1 };
  const itemSchema = { p, line: { rule: 'p * 2' } };
  const schema = nested
    ? { orders: { collection: { itemSchema: { items: { collection: { itemSchema } } } } } }
    : { items: { collection: { itemSchema } } };
  const column = nested ? 'orders[*].items[*]' : 'items[*]';
  schema.total = { rule: `SUM(${column}.line)` };
  if (mixed) {
    schema['items[0].p'] = { value: '1', precision: PrecisionMode.Decimal };
    schema['items[0].line'] = itemSchema.line;
  }
  const state = { version: 1, values: {}, errors: {} };
  for (let i = 0; i < rows; i++) {
    const row = nested ? `orders[${i}].items[0]` : `items[${i}]`;
    state.values[row + '.p'] = 1;
  }
  const path = nested ? 'orders' : 'items';
  const times = [];
  for (let sample = 0; sample < samples; sample++) {
    const engine = new WtEngine();
    engine.compile(schema);
    if (remove || replace) engine.importState(state);
    globalThis.gc?.();
    const start = performance.now();
    if (operation === 'Nested import') {
      engine.importState(state);
    } else {
      engine.batch((dispatch) => {
        for (let i = rows - 1; i >= (mixed ? 1 : 0); i--) {
          if (remove || replace)
            dispatch({ type: CommandType.RemoveItem, path, index: replace ? rows - 1 : i });
          if (!remove) dispatch({ type: CommandType.AppendItem, path });
        }
      });
    }
    times.push(performance.now() - start);
    const count = remove ? 0 : rows;
    assert.equal(engine.getCollectionRows(path).length, count);
    assert.equal(engine.explain('total').value, decimal || mixed ? String(count * 2) : count * 2);
    engine.destroy();
  }
  return { operation, rows, aggregate: true, times };
}

function stagedSubtotals(rows, samples) {
  const times = [];
  const itemSchema = { p: { precision: PrecisionMode.Decimal, value: '0.1' } };
  const parent = {
    items: { collection: { itemSchema } },
    subtotal: { rule: 'SUM(items[*].p)' },
  };
  for (let sample = 0; sample < samples; sample++) {
    const engine = new WtEngine();
    engine.compile({ orders: { collection: { itemSchema: parent } } });
    globalThis.gc?.();
    const start = performance.now();
    engine.batch((send) => {
      for (let i = 0; i < rows; i++) {
        send({ type: CommandType.AppendItem, path: 'orders' });
        send({ type: CommandType.AppendItem, path: `orders[${i}].items` });
        assert.equal(engine.explain(`orders[${i}].subtotal`).value, '0.1');
      }
    });
    times.push(performance.now() - start);
    assert.equal(engine.getCollectionRows('orders').length, rows);
    engine.destroy();
  }
  return { operation: 'Staged subtotal', rows, aggregate: true, times };
}

export function benchmarkCollectionPass(samples = 3) {
  const results = [];
  for (const operation of [
    'Standard append',
    'Decimal append',
    'One override append',
    'Reverse remove',
    'Replace highest',
    'Nested import',
    'Nested remove',
  ]) {
    collectionPass(operation, WARMUP_ROWS, 1);
    for (const rows of [1024, 4096]) results.push(collectionPass(operation, rows, samples));
  }
  stagedSubtotals(WARMUP_ROWS, 1);
  for (const rows of [1024, 4096]) results.push(stagedSubtotals(rows, samples));
  return results;
}
