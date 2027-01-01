import assert from 'node:assert/strict';

import { WtEngine as Blood } from '../build/blood/core/dist/index.mjs';
import { WtEngine as Reference } from './reference.mjs';

// Reproduce a failure with the configuration, trial, step and seed printed
// by the assertion. The generated commands use only the reference state.
function sequence(seed) {
  return (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed * limit) / 2 ** 32);
  };
}

function setup(Engine, nested, positions) {
  const fields = { price: { value: 5 }, result: { rule: 'price * 3' }, memo: {}, available: { rule: 'price > 2' } };
  if (positions) fields.rank = { rule: '$position' };
  if (nested) fields.lines = { collection: { itemSchema: { n: { value: 2 }, z: { rule: 'n + 1' } } } };
  const engine = new Engine();
  engine.compile(
    {
      items: { collection: { itemSchema: fields } },
      sum: { rule: 'SUM(items[*].result)' },
      count: { rule: 'COUNT(items[*])' },
    },
    { positionBindings: positions },
  );
  return engine;
}

function actions(reference, nested, positions, random) {
  const slots = reference.getCollectionRows('items').map(({ index }) => index);
  return Array.from({ length: random(6) + 1 }, () => {
    const at = random(slots.length);
    const index = slots[at];
    const choice = random(positions ? 15 : 10);
    const price = random(4) + 3;
    if (!slots.length || (slots.length < 15 && choice < 3)) {
      slots.push((slots.at(-1) ?? -1) + 1);
      return { type: 'APPEND_ITEM', path: 'items', payload: { price } };
    }
    if (choice < 6) {
      slots.splice(at, 1);
      return { type: 'REMOVE_ITEM', path: 'items', index };
    }
    const row = 'items[' + index + '].';
    if (choice === 6 && nested) return { type: 'APPEND_ITEM', path: row + 'lines' };
    if (choice === 7) return { type: 'DELETE', path: row + 'memo' };
    if (choice === 10) {
      // A key may have been retired by an earlier action in this batch.
      const rowKey = reference.getCollectionRowKey('items', index);
      if (rowKey) return { type: 'MOVE_ITEM', path: 'items', rowKey, toPosition: random(slots.length) };
    }
    if (choice === 11 || choice === 12) return { type: 'RESET', path: row + (choice === 11 ? 'memo' : 'price') };
    // An attempted write to a computed field must roll back the entire batch.
    if (choice === 13) return { type: 'SET_VALUE', path: row + 'result', payload: 3 };
    return { type: 'SET_VALUE', path: row + (choice === 8 ? 'memo' : 'price'), payload: price };
  });
}

function apply(engine, kind, commands) {
  try {
    const result = kind === 'batch' ? engine.batch((send) => commands.forEach(send)) : engine[kind](commands);
    const { changes, errors, visibilityChanges, deletedPaths, orderChangedPaths, presenceChangedPaths } = result;
    return {
      changes,
      errors,
      visibilityChanges,
      deleted: deletedPaths.toSorted(),
      order: orderChangedPaths?.toSorted(),
      presence: presenceChangedPaths?.toSorted(),
    };
  } catch (error) {
    if (!error.code) throw error;
    return { rejected: error.code };
  }
}

function stagedSubtotals(Engine, mode) {
  const engine = new Engine();
  const price = mode === 'standard' ? { value: 1 } : { value: '0.1', precision: 'DECIMAL' };
  const parent = {
    lines: { collection: { itemSchema: { price } } },
    fee: { value: 2 },
    subtotal: { rule: 'fee + SUM(lines[*].price)' },
  };
  if (mode === 'chain') parent.twice = { rule: 'subtotal * 2' };
  const reads = [];
  try {
    engine.compile({
      orders: { collection: { itemSchema: parent } },
      overall: { rule: 'SUM(orders[*].subtotal)' },
    });
    const { changes, errors } = engine.batch((send) => {
      for (let i = 0; i < 3; i++) {
        send({ type: 'APPEND_ITEM', path: 'orders', payload: { fee: i + 1 } });
        const path = 'orders[' + i + ']';
        const read = () => reads.push(engine.explain(path + '.subtotal'));
        read();
        for (let j = 0; j <= 11; j++) {
          const value = mode === 'standard' ? j + 1 : j + '.1';
          send({ type: 'APPEND_ITEM', path: path + '.lines', payload: { price: value } });
          read();
        }
      }
    });
    return { reads, changes, errors, state: engine.exportState(), total: engine.explain('overall') };
  } finally {
    engine.destroy();
  }
}

for (const mode of ['decimal', 'standard', 'chain']) {
  assert.deepEqual(stagedSubtotals(Blood, mode), stagedSubtotals(Reference, mode), mode);
}

const seed = 123761;
let comparisons = 0;
for (const positions of [false, true]) {
  const random = sequence(seed);
  for (const nested of [false, true]) {
    for (let trial = 0; trial < 12; trial++) {
      const reference = setup(Reference, nested, positions);
      const blood = setup(Blood, nested, positions);
      try {
        for (let step = 0; step < 256; step++) {
          const commands = actions(reference, nested, positions, random);
          const kind = ['execute', 'batch', 'preview'][random(3)];
          const label = JSON.stringify({ seed, positions, nested, trial, step, kind, commands });
          const expected = apply(reference, kind, commands);
          assert.deepEqual(apply(blood, kind, commands), expected, label);
          assert.deepEqual(blood.exportState(), reference.exportState(), label);
          comparisons++;
        }
      } finally {
        reference.destroy();
        blood.destroy();
      }
    }
  }
}
console.log(comparisons, 'mixed collection transactions matched the reference change sets and V2 snapshots.');
