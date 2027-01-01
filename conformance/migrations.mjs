import assert from 'node:assert/strict';

import { runNativeCommands } from './native-host.mjs';
import { renamePath, ensureDefault } from './reference.mjs';

const rename = (from, to) => ({ type: 'rename', from, to });
const insert = (path, value = 1) => ({ type: 'default', path, value });

function fixtures() {
  const cases = [];
  const add = (state, ...steps) => cases.push({ migrate: { state, steps } });
  const legacy = { version: 1, schemaVersion: '1', values: { 'a.x': 1, 'items[0].price': '2.5' }, errors: {} };
  const rowKeys = { items: [{ key: 'items#1', index: 0 }] };
  const problem = {
    code: 'EVAL_DIVISION_BY_ZERO',
    message: 'Division by zero',
    path: 'items[0].net',
    dependencyPath: 'a.x',
    dependencyChain: ['a.x', 'items[0].net'],
    rowKey: 'items#1',
    phase: 'evaluate',
  };
  // The post-tag regression uses the same incompatible targets whether V1
  // supplies row keys or infers all collections from value paths.
  for (const state of [legacy, { ...legacy, rowKeys }]) {
    for (const step of [
      rename('items', 'a'),
      rename('a', 'items'),
      insert('a'),
      insert('a.x.y'),
      insert('items'),
      rename('a.x', 'a.y'),
      rename('a.x', 'a.x'),
      insert('a.x', 5),
      insert('items[0].tax', null),
      insert('items.price'),
      rename('a.x', 'items[0].qty'),
      rename('a', 'nested.billing'),
      rename('absent', 'items'),
    ])
      add(state, step);
    const failed = { ...state, errors: { 'items[0].net': problem } };
    add(failed, rename('items', 'invoice.lines'), rename('a.x', 'rate'));
    add(failed, insert('items[0].net.value'));
    add(failed, insert('items[0].net', 5));
    add(failed, rename('a', 'items[0].net'));
    add(failed, rename('a', 'b'), insert('b.x.child'));
  }
  const ordered = {
    ...legacy,
    version: 2,
    values: { ...legacy.values, computed: 1 },
    errors: { 'items[0].net': problem },
    rowKeys,
    order: { items: ['items#1'] },
    presentContainers: ['a', 'items'],
  };
  for (const target of [
    'computed[0].child',
    'items[99].qty',
    'a[0].qty',
    'items[0].net',
    'items',
    'a',
    'computed',
    'computed.tax',
    'invalid..item',
    '__proto__.x',
    'nested.__proto__[0].x',
    'a.location.lat',
  ]) {
    add(ordered, rename('a.x', target));
    add(ordered, insert(target));
  }
  add(ordered, rename('a', 'doc.nested'), rename('items', 'doc.nested.lines'), insert('address.city', 'İstanbul'));
  add(ordered, rename('items', 'invoice.rows'));
  add(ordered, rename('items', 'items[0].sub'));
  add(ordered, insert('a.x', false));
  add(ordered, insert('a.location.point', [1, null, 2]));
  add(ordered, rename('items', 'failed'), insert('failed', true));
  return cases;
}

export async function checkMigrations({ runtime, nativeFile, example, directory }) {
  const sequence = fixtures();
  const native = await runNativeCommands(sequence, example, nativeFile, directory, 'migration-');
  const session = runtime.createSession();
  let rejected = 0;
  try {
    for (const [i, command] of sequence.entries()) {
      const { state, steps } = command.migrate;
      const original = structuredClone(state);
      const actual = session.execute(command);
      const label = 'migration ' + i + ' ' + JSON.stringify(steps);
      assert.deepEqual(actual, native[i], label);
      let expected = state;
      try {
        for (const step of steps)
          expected =
            step.type === 'rename'
              ? renamePath(expected, step.from, step.to)
              : ensureDefault(expected, step.path, step.value);
      } catch (error) {
        if (!error.code) throw error;
        assert.equal(actual.ok, false, label);
        assert.equal(actual.code, error.code, label);
        if (error.details?.path) assert.equal(actual.path, error.details.path, label);
        rejected++;
        continue;
      } finally {
        assert.deepEqual(state, original, label + ' mutated the supplied state');
      }
      assert.equal(actual.ok, true, label);
      assert.deepEqual(actual.state, expected, label);
      assert.equal(actual.revision, 0, label);
    }
  } finally {
    session.dispose();
  }
  console.log(
    sequence.length + ' V1/V2 migrations matched the reference including ' + rejected + ' expected rejections.',
  );
}
