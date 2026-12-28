import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { EngineHistory } from './reference.mjs';
import { rows } from './schemas.mjs';

const append = (path, payload = {}) => ({ type: 'APPEND_ITEM', path, payload });
const remove = (path, index) => ({ type: 'REMOVE_ITEM', path, index });
const move = (path, rowKey, toPosition) => ({ type: 'MOVE_ITEM', path, rowKey, toPosition });
const write = (path, payload) => ({ type: 'SET_VALUE', path, payload });
const erase = (path) => ({ type: 'DELETE', path });
const batch = (...actions) => ({ batch: actions });

const request = {
  options: { positionBindings: true, schemaVersion: 'orders-v1' },
  schema: {
    orders: rows({
      factor: { value: 1 },
      lines: rows({
        price: { value: '0', precision: 'DECIMAL' },
        qty: { value: 1 },
        memo: {},
        line: { rule: 'price*qty*$parent.factor' },
        slot: { rule: '$index' },
        display: { rule: '$position' },
        parentRank: { rule: '$parent.position' },
      }),
      subtotal: { rule: 'SUM(lines[*].line)' },
      linesCount: { rule: 'COUNT(lines[*])' },
      rank: { rule: '$position' },
      slot: { rule: '$index' },
    }),
    extras: rows({}),
    'user.address.name': {},
    'user.address.city': {},
    all: { rule: 'SUM(orders[*].lines[*].line)' },
    total: { rule: 'SUM(orders[*].subtotal)' },
    first: { rule: 'SUM(orders[0].lines[*].line)' },
    count: { rule: 'COUNT(orders[*])' },
    keys: { rule: 'orders[*]' },
    nestedKeys: { rule: 'orders[*].lines[*]' },
    emptyKeys: { rule: 'extras[*]' },
    fixed: { rule: 'orders[0].lines[0].price' },
  },
};

function operations() {
  const a = 'orders[0].lines',
    b = 'orders[1].lines';
  const mutations = [
    { compile: request },
    { preview: [write('user.address.city', null)] },
    batch(write('user.address.city', null), write('total', 0)),
    batch(write('user.address.city', null), write('user.address.name', 'J')),
    { undo: null },
    { redo: null },
    batch(erase('user.address.city')),
    { preview: [append('orders'), append(a, { price: '2.15' })] },
    batch(append('orders'), append('orders', { factor: 3 })),
    batch(
      append(a, { price: '1.20', qty: 2 }),
      append(a, { price: '0.33', qty: 3 }),
      append(b, { price: '10.2', qty: 2 }),
    ),
    batch(write(a + '[0].price', '0.99'), write('orders[1].factor', 2)),
    batch(move('orders', 'orders#2', 0), move(a, a + '#4', 0)),
    { preview: [remove('orders', 0)] },
    batch(append(b), write('orders[1].subtotal', 5)),
    batch(append(a, { line: 1 })),
    batch(move(a, a + '#3', 20)),
    batch(move('orders', 'stale', 0)),
    batch(remove(a, 0), append(a, { price: '1.10', qty: 2 })),
    batch(write(a + '[2].memo', 'notes')),
    batch(erase(a + '[2].memo')),
    batch(append('extras'), append('extras')),
    batch(remove('orders', 0)),
    { undo: null },
    { undo: null },
    { redo: null },
    { redo: null },
    batch(append('orders')),
    batch(remove('orders', 2)),
    batch(append('orders')),
    batch(remove('orders', 60)),
    batch(remove('extras', 0)),
    { undo: null },
    batch(append('extras')),
    batch(append('orders[2].lines', { price: '3.20' })),
    batch(write('orders[2].factor', 10)),
    { undo: null },
    { undo: null },
    { redo: null },
    { redo: null },
  ];
  return mutations.flatMap((operation) => [
    operation,
    { read: null },
    { export: null },
    ...['orders', a, b, 'orders[2].lines', 'extras'].map((path) => ({ rows: path })),
  ]);
}

export async function runNativeCommands(sequence, example, nativeFile, directory, prefix) {
  const paths = await Promise.all(
    sequence.map(async (op, i) => {
      const path = join(directory, prefix + i + '.json');
      await writeFile(path, JSON.stringify(op));
      return path;
    }),
  );
  const output = execFileSync('dotnet', [example, nativeFile, '--session', ...paths], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const results = output
    .trim()
    .split(/\r?\n/)
    .map((row) => JSON.parse(row));
  assert.equal(results.length, sequence.length);
  return results;
}

export async function checkCollections({ runtime, example, nativeFile, directory, compile, snapshot }) {
  const sequence = operations();
  const native = await runNativeCommands(sequence, example, nativeFile, directory, 'rows-');
  const session = runtime.createSession();
  let engine, history;
  try {
    for (const [index, op] of sequence.entries()) {
      const actual = session.execute(op);
      const label = 'collection step ' + index + ' ' + JSON.stringify(op).slice(0, 100);
      assert.deepEqual(actual, native[index], label + ' host parity');
      let expected;
      try {
        if (op.compile) {
          ({ engine } = compile(op.compile));
          history = new EngineHistory(engine);
          history.attach();
        } else if (op.batch) expected = engine.batch((dispatch) => op.batch.forEach(dispatch));
        else if (op.preview) expected = engine.preview(op.preview);
        else if (op.rows) expected = engine.getPresentationRows(op.rows);
        else if ('undo' in op) history.undo();
        else if ('redo' in op) history.redo();
      } catch (error) {
        if (!error.code) throw error;
        assert.equal(actual.ok, false, label);
        assert.equal(actual.code, error.code, label + ' failure');
        continue;
      }
      assert.equal(actual.ok, true, label + ' ' + actual.code);
      if (op.compile || 'read' in op) {
        const state = snapshot(engine, Object.keys(engine.getSchema()));
        assert.deepEqual(actual.values, state.values, label + ' values');
        assert.deepEqual(actual.errors, state.errors, label + ' errors');
        assert.deepEqual([...actual.decimals].sort(), state.decimals.sort(), label + ' decimal tags');
      } else if ('export' in op) {
        assert.deepEqual(actual.state, engine.exportState(), label + ' V2 state');
      } else if (op.rows) {
        assert.deepEqual(actual.rows.numeric, engine.getCollectionRows(op.rows), label + ' numeric rows');
        assert.deepEqual(actual.rows.presentation, expected, label + ' presentation rows');
      } else if (expected) {
        assert.deepEqual(actual.values, expected.changes, label + ' changes');
        assert.deepEqual(
          actual.errors,
          Object.fromEntries(Object.entries(expected.errors).map(([path, issue]) => [path, issue.code])),
          label + ' errors',
        );
        for (const key of ['deletedPaths', 'orderChangedPaths', 'presenceChangedPaths']) {
          assert.deepEqual([...(actual[key] ?? [])].sort(), [...(expected[key] ?? [])].sort(), label + ' ' + key);
        }
      }
      assert.equal(actual.canUndo, history.canUndo(), label + ' undo');
      assert.equal(actual.canRedo, history.canRedo(), label + ' redo');
    }
  } finally {
    history?.detach();
    engine?.destroy();
    session.dispose();
  }
  console.log(
    sequence.length + ' nested collection commands and reads matched, including stable keys and presentation order.',
  );
}
