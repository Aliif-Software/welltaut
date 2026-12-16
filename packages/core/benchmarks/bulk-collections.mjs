import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { CommandType, WtEngine } from '../dist/index.mjs';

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
