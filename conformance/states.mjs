import assert from 'node:assert/strict';

import { runNativeCommands } from './native-host.mjs';
import { EngineHistory } from './reference.mjs';
import { rows } from './schemas.mjs';

const request = {
  options: { positionBindings: true, schemaVersion: '2' },
  schema: {
    'address.city': { value: 'x' },
    'other.optional': {},
    items: rows({ name: { value: 'new' }, rank: { rule: '$position' }, tags: rows({}) }),
  },
};
const legacy = {
  version: 1,
  values: { 'items[4].name': 'held' },
  errors: {},
  rowKeys: {
    items: [
      { index: 4, key: 'B' },
      { index: 0, key: 'A' },
    ],
    'items[4].tags': [{ index: 3, key: 'T' }],
  },
};
const restore = (state, options) => ({ import: { state, ...(options ? { options } : {}) } });
const put = (path, payload) => ({ type: 'SET_VALUE', path, payload });
const add = (path) => ({ type: 'APPEND_ITEM', path });

function generate(compile) {
  const { engine } = compile(request);
  let valid;
  try {
    engine.importState(legacy);
    engine.moveItemByKey('items', 'B', 0);
    engine.dispatch({ type: 'DELETE', path: 'items[0].name' });
    engine.dispatch({ type: 'DELETE', path: 'address.city' });
    valid = engine.exportState();
  } finally {
    engine.destroy();
  }
  const empty = {
    version: 2,
    rowKeys: { items: [] },
    order: { items: [] },
    presentContainers: [],
    values: {},
    errors: {},
  };
  const sequence = [
    { compile: request },
    restore(legacy),
    restore({ ...valid, values: { ...valid.values, 'items[4].rank': 77 } }),
    { undo: null },
    { redo: null },
    restore(valid, { applyDefaults: true }),
    restore(legacy),
    restore(valid),
    restore({ ...valid, schemaVersion: 'old' }),
    restore({ ...valid, schemaVersion: 'old' }, { allowSchemaVersionMismatch: true }),
  ];
  const invalid = (patch) => sequence.push(restore({ ...valid, ...patch }));
  for (const items of [['B'], ['B', 'B'], ['B', 'C'], ['A', 'B', 'B']]) invalid({ order: { ...valid.order, items } });
  invalid({ order: {} });
  invalid({ version: 3 });
  invalid({ order: { ...valid.order, unknown: [] } });
  const [a, b] = valid.rowKeys.items;
  for (const items of [
    [b, a],
    [a, { ...b, key: a.key }],
    [a, { ...b, index: a.index }],
    [a, { ...b, key: '  ' }],
  ])
    invalid({ rowKeys: { ...valid.rowKeys, items } });
  for (const name of ['items[5].tags', 'unknown'])
    invalid({ rowKeys: { ...valid.rowKeys, [name]: [] }, order: { ...valid.order, [name]: [] } });
  invalid({ values: { 'items[9].name': null } });
  invalid({ values: { items: 'bad' } });
  invalid({ values: { 'items[01].name': false } });
  invalid({ values: { 'items[4].name': { bad: 1 } } });
  invalid({ errors: { 'items[4].name': { code: 'EVAL_TYPE_MISMATCH', message: 'collision' } } });
  for (const error of [
    {},
    { code: 123, message: 'bad' },
    { code: 'a', message: 'b', phase: 'impossible' },
    { code: 'a', message: 'b', patternProblem: 'other' },
    { code: 'a', message: 'b', dependencyChain: [0] },
  ])
    invalid({ errors: { 'items[0].name': error } });
  for (const presentContainers of [
    [],
    ['items'],
    ['extra', 'items'],
    ['items', 'items'],
    [...valid.presentContainers].reverse(),
  ])
    invalid({ presentContainers });
  const reserved = 'private#9007199254740992';
  invalid({
    rowKeys: { ...valid.rowKeys, items: [{ ...a, key: reserved }, b] },
    order: { ...valid.order, items: [reserved, b.key] },
  });
  sequence.push(
    { batch: [put('items[4].name', 'modified')] },
    restore({
      version: 1,
      values: { 'items[01].name': 'no', 'items[*].name': 'no', 'items[-1].name': 'no', 'items[3].name': 'yes' },
      errors: { 'items[0foo].name': { code: 'EVAL_TYPE_MISMATCH', message: 'Stray' } },
    }),
    restore({
      version: 1,
      values: { 'items[7].name': 'x' },
      errors: {},
      rowKeys: { items: [{ key: 'custom#90', index: 4 }] },
    }),
    { batch: [add('items')] },
    { undo: null },
    { redo: null },
    restore({ version: 1, values: {}, errors: {} }, { applyDefaults: false }),
    { compile: request },
    restore(valid),
    restore(empty),
    { batch: [put('other.optional', null)] },
    { undo: null },
    restore({ ...empty, presentContainers: ['bad'] }),
    { redo: null },
    restore(empty, { applyDefaults: true }),
    { batch: [add('items')] },
    { undo: null },
    { redo: null },
    restore(valid),
    { batch: [add('items')] },
    { batch: [add('items[4].tags')] },
    { undo: null },
    { redo: null },
  );
  return sequence.flatMap((command) => [command, { export: null }]);
}

export async function checkStates({ runtime, compile, nativeFile, example, directory }) {
  const sequence = generate(compile);
  const native = await runNativeCommands(sequence, example, nativeFile, directory, 'state-');
  const session = runtime.createSession();
  let engine,
    history,
    rejected = 0;
  try {
    for (const [index, op] of sequence.entries()) {
      const label = 'state step ' + index + ' ' + Object.keys(op)[0];
      const actual = session.execute(op);
      assert.deepEqual(actual, native[index], label + ' host parity');
      if ('export' in op) {
        assert.deepEqual(actual.state, engine.exportState(), label + ' reference snapshot');
        assert.equal(actual.canUndo, history.canUndo(), label + ' undo');
        assert.equal(actual.canRedo, history.canRedo(), label + ' redo');
        continue;
      }
      try {
        if (op.compile) {
          history?.detach();
          engine?.destroy();
          ({ engine } = compile(op.compile));
          history = new EngineHistory(engine);
          history.attach();
        } else if ('import' in op) engine.importState(op.import.state, op.import.options);
        else if (op.batch) engine.batch((dispatch) => op.batch.forEach(dispatch));
        else if ('undo' in op) history.undo();
        else history.redo();
      } catch (error) {
        if (!error.code) throw error;
        assert.equal(actual.ok, false, label + ' expected ' + error.message);
        assert.equal(actual.code, error.code, label + ' ' + error.message);
        rejected++;
        continue;
      }
      assert.equal(actual.ok, true, label + ' ' + actual.code + ' ' + actual.path);
    }
  } finally {
    history?.detach();
    engine?.destroy();
    session.dispose();
  }
  console.log(sequence.length + ' import and export checks matched, including ' + rejected + ' invalid snapshots.');
}
