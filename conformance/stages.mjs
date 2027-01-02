import assert from 'node:assert/strict';

import { Engine } from '../bindings/typescript/engine.mts';
import { WtValidation } from '../bindings/typescript/validation.mts';
import { runNativeCommands } from './native-host.mjs';

export async function checkStages({ runtime, nativeFile, example, directory }) {
  const raw = new Engine(runtime);
  const validation = new WtValidation(raw);
  try {
    raw.compile({ $wtArray: { value: [[1, 2]] } });
    assert.deepEqual(raw.exportState().values, { $wtArray: [[1, 2]] });
    const cyclic = {};
    cyclic.items = { collection: { itemSchema: cyclic } };
    assert.throws(
      () => raw.dispatch({ type: 'PATCH_METADATA', path: '$wtArray', payload: { collection: { itemSchema: cyclic } } }),
      { code: 'COMPILE_INVALID_METADATA' },
    );
    raw.compile({
      a: { value: 'old' },
      b: { value: 'kept' },
      hidden: {
        value: 1,
        visibility: { rule: 'false', onHide: 'preserve' },
        validations: [{ rule: 'spy', message: 'invalid' }],
      },
    });
    let called = 0;
    validation.registerValidator('spy', () => {
      called++;
      return false;
    });
    assert.equal(validation.validateFieldValue('hidden', 1).valid, true);
    assert.equal(called, 0);
    raw.batch((send) => {
      send({ type: 'SET_VALUE', path: 'a', payload: 'new' });
      validation.setDraft('a', { text: 'stale', message: 'reset' });
      validation.setDraft('b', { text: 'keep', message: 'keep' });
    });
    assert.equal(validation.getDrafts().has('a'), false);
    assert.equal(validation.getDrafts().get('b').text, 'keep');
  } finally {
    raw.destroy();
  }
  const session = runtime.createSession();
  const sequence = [];
  const replies = [];
  const run = (command, code) => {
    sequence.push(command);
    const reply = session.execute(command);
    replies.push(reply);
    assert.equal(reply.ok, code === undefined);
    if (code) assert.equal(reply.code, code);
    return reply;
  };
  const stage = (operation, code) => run({ stage: operation }, code);
  const read = (path) => stage({ read: { explain: path } }).explanation;
  try {
    assert.equal(run({ validatorName: '\u00a0\ufeffallowed\u2029' }).name, 'allowed');
    run({ validatorName: '\u2003\u3000' }, 'WT_INVALID_VALIDATOR_NAME');
    const initial = run({
      compile: {
        schema: {
          n: { value: 2 },
          amount: { rule: 'n * 2' },
          detail: { value: 'retained', visibility: { rule: 'amount > 0', onHide: 'reset' } },
          lines: { collection: { itemSchema: { price: { value: 4 } } } },
          total: { rule: 'SUM(lines[*].price)' },
        },
      },
    });
    assert.equal(stage({ begin: true }).maxDerivedCommands, 256);
    stage({ apply: { path: 'n', value: 4 } });
    stage({ begin: null });
    stage({ apply: { path: 'n', value: -1 } });
    assert.equal(read('detail').visible, false);
    assert.equal(read('detail').value, 'retained');
    assert.deepEqual(stage({ read: { cell: 'detail' } }).cell, { exists: true, visible: false, value: 'retained' });
    assert.deepEqual(run({ cell: 'absent' }).cell, { exists: false, visible: true });
    stage({ discard: null });
    assert.equal(read('amount').value, 8);
    assert.deepEqual(run({ read: null }), initial);
    run({ undo: null }, 'WT_TRANSACTION_ALREADY_ACTIVE');
    stage({ begin: null });
    stage({ apply: { type: 'APPEND_ITEM', path: 'lines' } });
    stage({ commit: null });
    assert.equal(read('total').value, 4);
    assert.equal(run({ lookup: 'lines[0].price' }).field, null);
    assert.deepEqual(stage({ read: { lookup: 'lines[0].price' } }).field.ancestors, [
      { collectionPath: 'lines', index: 0, key: 'lines#1' },
    ]);
    const delta = stage({ seal: null });
    assert.deepEqual(delta.evaluatedPaths, ['amount', 'total']);
    assert.equal(delta.values['lines[0].price'], 4);
    assert.deepEqual(run({ read: null }), initial);
    stage({ apply: { path: 'n', value: 99 } }, 'WT_INVALID_COMMAND');
    stage({ discard: null });
    assert.deepEqual(run({ read: null }), initial);
    stage({ read: { read: null } }, 'WT_NO_ACTIVE_TRANSACTION');
    stage({ begin: true });
    for (let i = 0; i < 32; i++) stage({ apply: { path: 'n', value: i } });
    const sealed = stage({ seal: null });
    assert.deepEqual(sealed.evaluatedPaths, ['amount']);
    assert.equal(sealed.values.amount, 62);
    const committed = stage({ commit: null });
    assert.deepEqual(committed.values, sealed.values);
    assert.equal(committed.revision, 2);
    run({ undo: null });
    assert.deepEqual(run({ read: null }).values, initial.values);
    const state = run({ export: null }).state;
    const schema = run({ schema: null }).schema;
    run({ batch: [{ type: 'PATCH_METADATA', path: 'amount', payload: { rule: 'n+7' } }] });
    run({ restore: { state, schema: { ...schema, amount: { rule: '(' } } } }, 'COMPILE_INVALID_SYNTAX');
    assert.equal(run({ explain: 'amount' }).explanation.value, 9);
    run({ restore: { state, schema } });
    assert.deepEqual(run({ export: null }).state, state);
    stage({ begin: null });
    stage({ import: { state: { ...state, values: { ...state.values, n: 8 } } } });
    assert.equal(read('amount').value, 16);
    assert.deepEqual(run({ export: null }).state, state);
    stage({ discard: null });
    assert.deepEqual(run({ export: null }).state, state);
    stage({ begin: null });
    stage({ apply: { path: 'n', value: 6 } });
    const direct = stage({ finish: null });
    assert.equal(direct.values.amount, 12);
    stage({ finish: null }, 'WT_NO_ACTIVE_TRANSACTION');
    stage({ begin: null });
    stage({ apply: { path: 'n', value: 6 } });
    assert.equal(stage({ finish: null }).revision, direct.revision);
    run({ undo: null });
    assert.deepEqual(run({ export: null }).state, state);
    stage({ begin: true });
    stage({ begin: null });
    stage({ finish: null }, 'WT_INVALID_COMMAND');
    stage({ apply: { type: 'APPEND_ITEM', path: 'lines' } });
    stage({ commit: null });
    const structural = stage({ finish: null });
    assert.deepEqual(structural.evaluatedPaths, ['total']);
    assert.equal(structural.values.total, 4);
    run({ undo: null });
    assert.deepEqual(run({ export: null }).state, state);
    run({ redo: null });
    assert.equal(run({ explain: 'total' }).explanation.value, 4);
    // An external sink can accept the seal delta and request only an acknowledgment.
    stage({ begin: null });
    stage({ publish: null }, 'WT_INVALID_COMMAND');
    stage({ discard: null });
    for (const [action, field, expected, increment] of [
      [{ path: 'n', value: 5 }, 'amount', 10, 1],
      [{ path: 'n', value: 5 }, 'amount', 10, 0],
      [{ type: 'APPEND_ITEM', path: 'lines' }, 'total', 8, 1],
    ]) {
      const start = stage({ begin: null });
      stage({ apply: action });
      const prepared = stage({ seal: null });
      if (increment) assert.equal(prepared.values[field], expected);
      const ack = stage({ publish: null });
      assert.equal(ack.revision, start.revision + increment);
      assert.ok(!('values' in ack));
      assert.equal(run({ explain: field }).explanation.value, expected);
    }
    run({
      compile: {
        schema: { flag: { value: true }, secret: { value: 1, visibility: { rule: 'flag', onHide: 'preserve' } } },
      },
    });
    stage({ begin: null });
    stage({ apply: { path: 'flag', value: false } });
    assert.deepEqual(stage({ read: { validationPaths: ['secret'] } }).paths, []);
    stage({ discard: null });
    run({ compile: { schema: { a: { value: 1 }, b: { rule: 'a + 1' }, c: { rule: 'b + 1' } } } });
    run({
      batch: [
        { type: 'PATCH_METADATA', path: 'a', payload: { rule: 'c' } },
        { type: 'PATCH_METADATA', path: 'b', payload: {}, unset: ['rule'] },
      ],
    });
    assert.equal(run({ explain: 'b' }).explanation.value, 2);
    assert.equal(run({ explain: 'a' }).explanation.value, 3);
    run({ compile: { schema: { x: { value: 1 } } } });
    run({
      batch: [
        { type: 'SET_VALUE', path: 'x', payload: 3 },
        { type: 'PATCH_METADATA', path: 'y', payload: { rule: 'x+1' } },
        { type: 'PATCH_METADATA', path: 'x', payload: { rule: 'y' } },
        { type: 'PATCH_METADATA', path: 'x', payload: { rule: 'y+2' } },
        { type: 'PATCH_METADATA', path: 'z', payload: { rule: 'y+3' } },
        { type: 'PATCH_METADATA', path: 'y', payload: {}, unset: ['rule'] },
      ],
    });
    assert.equal(run({ explain: 'y' }).explanation.value, 4);
    assert.equal(run({ explain: 'z' }).explanation.value, 7);
    // Rewinding b exposes a second cycle through c. Both edits must
    // remain available while materializing the current value of t.
    run({
      compile: {
        schema: { a: { rule: 'b+1' }, b: { rule: 'c+1' }, c: { value: 10 }, x: { value: 100 }, t: { rule: 'x+1' } },
      },
    });
    run({
      batch: [
        { type: 'SET_VALUE', path: 'x', payload: 200 },
        { type: 'PATCH_METADATA', path: 'b', payload: { rule: 'a+1' } },
        { type: 'PATCH_METADATA', path: 'c', payload: { rule: 'a+1' } },
        { type: 'PATCH_METADATA', path: 't', payload: {}, unset: ['rule'] },
        { type: 'PATCH_METADATA', path: 'c', payload: { value: 10 }, unset: ['rule'] },
        { type: 'PATCH_METADATA', path: 'b', payload: { rule: 'c+1' } },
      ],
    });
    assert.equal(run({ explain: 't' }).explanation.value, 201);
    run({ lint: { schema: { p: { precision: 'DECIMAL', rule: 'POWER(2, -9223372036854775808)' } } } });
    const { lint } = run({
      lint: {
        schema: {
          rows: { collection: { itemSchema: { a: { rule: 'total' } } } },
          'rows[0].a': { rule: 'rows[0].a', validations: [{ rule: '1 +', message: 'bad' }] },
          total: { rule: 'rows[3].a' },
        },
      },
    });
    assert.deepEqual(
      lint.issues
        .filter((issue) => issue.code === 'CYCLE_DETECTED')
        .map((issue) => issue.path)
        .sort(),
      ['rows[0].a', 'rows[3].a'],
    );
    assert.deepEqual(await runNativeCommands(sequence, example, nativeFile, directory, 'stages'), replies);
    console.log(
      sequence.length +
        ' staged operations matched on .NET and WASM, including nested rollback and one calculation for 32 writes.',
    );
  } finally {
    session.dispose();
  }
}
