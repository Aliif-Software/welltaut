import assert from 'node:assert/strict';

import { Engine } from '../bindings/typescript/engine.mts';
import { internalHost } from '../bindings/typescript/lifecycle.mts';
import { executeWrite } from '../bindings/typescript/scalar.mts';

const set = (path, payload) => ({ path, origin: 'USER', type: 'SET_VALUE', payload });

// Keep a second session on the unmarked, public JSON transport. Compare
// entire replies and notification order, including reads after failed edits.
export function checkScalar(runtime) {
  const direct = runtime.createSession();
  const json = runtime.createSession();
  const revisions = [[], []];
  direct.onRevision((n) => revisions[0].push(n));
  json.onRevision((n) => revisions[1].push(n));
  function compare(command, captured = false) {
    const expected = json.execute(command);
    const actual = captured ? executeWrite(direct, command) : direct.execute(command);
    assert.deepEqual(actual, expected);
    if (actual.values) assert.deepEqual(Object.keys(actual.values), Object.keys(expected.values));
    assert.deepEqual(revisions[0], revisions[1]);
    return actual;
  }
  function compile(schema, options = {}) {
    const result = compare({ compile: { schema, options: { retainHistory: false, ...options } } });
    assert.equal(result.ok, true, JSON.stringify(result));
  }
  function edit(path, value) {
    const batch = [set(path, value)];
    compare({ preview: batch }, true);
    compare({ read: null });
    const result = compare({ batch }, true);
    compare({ read: null });
    return result;
  }
  try {
    compile({ a: { value: 1 }, b: { rule: '10 / a' }, z: {}, 名: { value: false } });
    for (const value of [-0, 0, 0.1, Number.MIN_VALUE, Number.MAX_VALUE, 3, 3, true, 1]) edit('a', value);
    const retained = { batch: [set('a', 7)] };
    compare(retained, true);
    retained.toJSON = () => ({ read: null });
    assert.equal(compare(retained).values.a, 7);
    edit('z', true);
    edit('名', true);
    assert.equal(edit('b', 2).code, 'WT_READONLY_COMPUTED_FIELD');
    assert.equal(edit('unknown', 1).code, 'WT_INVALID_COMMAND');
    // Both endpoints can change roles while the same session stays open.
    const patch = (path, rule) => compare({ batch: [{ type: 'PATCH_METADATA', path, payload: { rule } }] });
    assert.equal(patch('b', 'a + 3').ok, true);
    assert.equal(edit('a', 8).values.b, 11);
    assert.equal(patch('a', '42').ok, true);
    assert.equal(edit('a', 9).code, 'WT_READONLY_COMPUTED_FIELD');
    compile({
      a: { value: 1 },
      b: { rule: 'a * 2' },
      c: { rule: 'a + b' },
      flag: { value: true },
      item: { value: 9, visibility: { rule: 'flag == true', onHide: 'preserve' } },
    });
    edit('flag', false);
    edit('flag', true);
    edit('a', 3);
    for (const onHide of ['preserve', 'omit', 'reset']) {
      compile({
        n: { value: 1 },
        note: { value: 'visible', visibility: { rule: '(n * 2 + 3) > 4', onHide } },
      });
      for (const value of [0, -3, 9, 9, false, 5]) {
        edit('n', value);
        compare({ visibility: null });
        compare({ explain: 'note' });
        compare({ export: null });
      }
    }
    compile({ n: { value: 0 }, flag: { value: true, visibility: { rule: '1 / n > 0', onHide: 'preserve' } } });
    for (const value of [1, -1, 0]) {
      edit('n', value);
      compare({ visibility: null });
    }
    compile({ n: { value: 1 }, x: { rule: 'n * 2 + 1' }, y: { rule: 'n > 0 && 10 / n > 1' } });
    for (const value of [3, 0, 1e308, 1e-300, -0, -1]) edit('n', value);
    compile({ a: { value: 1 }, b: { rule: 'a / 2' }, c: { value: 2 }, d: { rule: 'a + c' } });
    for (const edits of [
      [
        ['a', 5],
        ['c', 9],
      ],
      [
        ['a', 6],
        ['a', 5],
      ],
      [['c', 10]],
    ]) {
      compare({ stage: { begin: false } }, true);
      for (const [path, value] of edits) compare({ stage: { apply: set(path, value) } }, true);
      const result = compare({ stage: { finish: null } }, true);
      assert.equal(result.ok, true);
      compare({ read: null });
    }
    compile({ a: { value: 1 }, b: { rule: 'a + 1' }, c: { value: 3 }, d: { rule: 'c * 2' } });
    compare({ batch: [set('c', 8), set('a', 4), set('a', -0)] }, true);
    const failed = compare({ batch: [set('a', 7), set('d', 1)] }, true);
    assert.equal(failed.code, 'WT_READONLY_COMPUTED_FIELD');
    assert.equal(compare({ read: null }).values.a, 0);
    compare({ stage: { begin: false } }, true);
    for (const action of [set('c', 9), set('a', 3)]) compare({ stage: { apply: action } }, true);
    assert.deepEqual(Object.keys(compare({ stage: { finish: null } }, true).values), ['a', 'b', 'c', 'd']);
    compile({
      items: { collection: { itemSchema: { price: { value: 2 }, total: { rule: 'price * 2' } } } },
      sum: { rule: 'SUM(items[*].total)' },
    });
    compare({ stage: { begin: false } }, true);
    const append = { type: 'APPEND_ITEM', path: 'items' };
    for (const action of [
      append,
      { ...append, payload: { price: 3 } },
      { type: 'REMOVE_ITEM', path: 'items', index: 0 },
    ]) {
      assert.equal(compare({ stage: { apply: action } }, true).ok, true);
    }
    assert.equal(compare({ stage: { finish: null } }, true).values.sum, 6);
    compare({ stage: { begin: false } }, true);
    compare({ stage: { apply: append } }, true);
    compare({ stage: { discard: null } });
    assert.equal(compare({ read: null }).values.sum, 6);
    compile({ x: { value: 1 }, y: { rule: 'x + 1' } }, { retainHistory: true });
    edit('x', 4);
    compare({ undo: null });
    compare({ redo: null });
    compile({ x: { value: 1 } }, { maxReplyBytes: 105 });
    assert.equal(edit('x', Number.MAX_VALUE).code, 'WT_RESPONSE_TOO_LARGE');
    compare({ stage: { begin: false } }, true);
    compare({ stage: { apply: set('x', Number.MAX_VALUE) } }, true);
    assert.equal(compare({ stage: { finish: null } }, true).code, 'WT_RESPONSE_TOO_LARGE');
    compare({ stage: { discard: null } });
    assert.equal(compare({ read: ['x'] }).values.x, 1);
    compile({ x: { value: 1 }, ['v'.repeat(260)]: { rule: 'x + 1' } });
    edit('x', 2);
    compare({ stage: { begin: false } }, true);
    compare({ stage: { apply: set('x', 16) } }, true);
    compare({ stage: { finish: null } }, true);
  } finally {
    direct.dispose();
    json.dispose();
  }
  assert.deepEqual(revisions[0], revisions[1]);
  checkPublication(runtime);
}

// Copying the command envelope forces the same engine through JSON. Record
// notifications outside observers because the engine isolates callback errors.
function checkPublication(runtime) {
  const jsonRuntime = {
    createSession() {
      const session = runtime.createSession();
      return { ...session, execute: (command) => session.execute({ ...command }) };
    },
  };
  function exercise(transport) {
    const log = [];
    const options = { clock: () => 42, idGenerator: () => 'test' };
    const engine = new Engine(transport, options);
    const other = new Engine(transport, options);
    try {
      engine.compile({ x: { value: 2 }, y: { rule: '10 / x' } }, { retainHistory: false });
      other.compile({ z: { value: 0 } }, { retainHistory: false });
      const host = engine[internalHost];
      const record = (label) => ({ onBeforeEmit: () => log.push([label, host.getRawBlackboardNode('y')]) });
      let stop;
      let first = true;
      host.attachLifecycleObserver({
        onBeforeEmit() {
          if (!first) return;
          first = false;
          stop();
          host.attachLifecycleObserver(record('next'));
        },
      });
      stop = host.attachLifecycleObserver(record('initial'));
      engine.session.onRevision((revision) => {
        if (revision !== null) log.push(['nested', other.dispatch(set('z', revision))]);
      });
      engine.observeUpdates(({ effective, actions }) => log.push(['update', effective, actions]));
      engine.subscribe((change) => {
        log.push(['change', change, Object.isFrozen(change), Object.isFrozen(change.changes)]);
        if (change.changes.x === 5) engine.dispatch(set('x', 4));
      });
      for (const value of [5, 4, 0, 2]) engine.dispatch(set('x', value));
      assert.deepEqual(
        log.filter(([kind]) => kind === 'initial' || kind === 'next').map(([kind]) => kind),
        ['initial', 'next', 'next', 'next'],
      );
      assert.equal(log.filter(([kind]) => kind === 'nested').length, 4);
      return log;
    } finally {
      engine.destroy();
      other.destroy();
    }
  }
  assert.deepEqual(exercise(runtime), exercise(jsonRuntime));
}

// Exercise the actual compact bytes independently of the JS decoder. A
// fallback after commit must fetch the pending result, never resubmit it.
export function checkEditHandles(module) {
  const wasm = new WebAssembly.Instance(module).exports;
  wasm.__wasm_call_ctors?.();
  const handle = wasm.wt_session_create_v1();
  const ptr = wasm.blood_alloc(1024, 16) >>> 0;
  const output = ptr + 512;
  const edit = (number, mode, size = 512) => wasm.wt_session_edit_v1(handle, ptr, 1, number, mode, output, size);
  function write(data) {
    new Uint8Array(wasm.memory.buffer, ptr, data.length).set(data);
    return data.length;
  }
  function take(length) {
    assert.ok(length > 3 && length <= 512);
    assert.equal(wasm.wt_session_take_v1(handle, output, length), length);
    return JSON.parse(Buffer.from(wasm.memory.buffer, output, length).toString());
  }
  try {
    const initial = {
      compile: { schema: { x: { value: 2 }, y: { rule: 'x * 2' } }, options: { retainHistory: false } },
    };
    const result = take(wasm.wt_session_submit_v1(handle, ptr, write(Buffer.from(JSON.stringify(initial)))));
    assert.equal(result.revision, 1);
    write(Buffer.from('x'));
    assert.equal(edit(Infinity, 0), 0);
    assert.equal(edit(3, 0, 7), 0);
    assert.equal(edit(3, 1), 29);
    const data = new DataView(wasm.memory.buffer, output, 29);
    assert.equal(data.getBigUint64(0, true), 1n);
    assert.equal(data.getUint16(8, true), 0);
    assert.equal(data.getFloat64(10, true), 3);
    assert.equal(data.getUint8(18), 0);
    assert.equal(data.getUint8(19), 1);
    assert.equal(data.getUint8(20), 'y'.charCodeAt(0));
    assert.equal(data.getFloat64(21, true), 6);

    const n = -edit(4, 0, 8);
    assert.ok(n > 3);
    assert.equal(edit(7, 0), -3);
    assert.equal(wasm.wt_session_take_v1(handle, output, 1), -n);
    assert.deepEqual(take(n).values, { x: 4, y: 8 });
    assert.equal(edit(4, 0), 8);
    assert.equal(new DataView(wasm.memory.buffer, output, 8).getBigUint64(0, true), 2n);

    const batch = Buffer.alloc(20);
    for (const i of [0, 10]) {
      batch[i] = 1;
      batch[i + 1] = 'x'.charCodeAt(0);
      batch.writeDoubleLE(i + 1, i + 2);
    }
    write(batch);
    assert.equal(wasm.wt_session_numbers_v1(handle, ptr, 19), 0);
    const next = take(wasm.wt_session_numbers_v1(handle, ptr, 20));
    assert.equal(next.revision, 3);
    assert.deepEqual(next.values, { x: 11, y: 22 });
    const stage = (mode, size = 512) => wasm.wt_session_stage_v1(handle, mode, output, size);
    assert.equal(stage(1), 0);
    assert.equal(stage(0, 8), 0);
    assert.equal(stage(0), 16);
    assert.equal(stage(0), 0);
    write(Buffer.from('x'));
    assert.equal(edit(19, 2), 8);
    assert.equal(stage(1), 30);
    const committed = new DataView(wasm.memory.buffer, output, 30);
    assert.equal(committed.getBigUint64(0, true), 4n);
    assert.equal(committed.getFloat64(11, true), 19);
    assert.equal(committed.getFloat64(22, true), 38);
    assert.equal(stage(0), 16);
    assert.equal(edit(23, 2), 8);
    const pending = -stage(1, 16);
    assert.ok(pending > 3);
    assert.equal(stage(0), -3);
    assert.deepEqual(take(pending).values, { x: 23, y: 46 });

    // Exercise wt_session_edit_v2 with exact decimals (tag 5) and retained history (tags 6 and 7).
    const editV2 = (number, mode, size = 512) => wasm.wt_session_edit_v2(handle, ptr, 3, number, mode, output, size);
    const compileV2 = (schema, options) =>
      take(
        wasm.wt_session_submit_v1(handle, ptr, write(Buffer.from(JSON.stringify({ compile: { schema, options } })))),
      );
    const dec = compileV2(
      { price: { value: '12.49', precision: 'DECIMAL' }, qty: { value: 3 }, total: { rule: 'price * qty' } },
      { retainHistory: false },
    );
    assert.equal(dec.ok, true);
    write(Buffer.from('qty'));
    const decLen = editV2(2, 0);
    assert.ok(decLen > 8);
    const decView = new DataView(wasm.memory.buffer, output, decLen);
    assert.equal(decView.getUint8(8), 0);
    assert.equal(decView.getUint8(9), 0);
    assert.equal(decView.getFloat64(10, true), 2);
    assert.equal(decView.getUint8(18), 5);
    assert.equal(decView.getUint8(19), 5);
    assert.equal(Buffer.from(wasm.memory.buffer, output + 20, 5).toString(), 'total');
    const textLen = decView.getUint16(25, true);
    assert.equal(Buffer.from(wasm.memory.buffer, output + 27, textLen).toString(), '24.98');
    assert.equal(27 + textLen, decLen);

    const hist = compileV2(
      { price: { value: '12.49', precision: 'DECIMAL' }, qty: { value: 3 }, total: { rule: 'price * qty' } },
      { retainHistory: true },
    );
    assert.equal(hist.ok, true);
    write(Buffer.from('qty'));
    const hLen = editV2(2, 0);
    assert.ok(hLen > 8);
    assert.equal(new DataView(wasm.memory.buffer, output, hLen).getUint8(hLen - 1), 6);
    const undo = take(wasm.wt_session_submit_v1(handle, ptr, write(Buffer.from('{"undo":null}'))));
    assert.equal(undo.values.total, '37.47');
    write(Buffer.from('qty'));
    const noopLen = editV2(3, 0);
    assert.equal(noopLen, 9);
    assert.equal(new DataView(wasm.memory.buffer, output, noopLen).getUint8(8), 7);
    const previewLen = editV2(2, 1);
    assert.ok(previewLen > 8);
    assert.equal(new DataView(wasm.memory.buffer, output, previewLen).getUint8(previewLen - 1), 7);
  } finally {
    assert.equal(wasm.wt_session_dispose_v1(handle), 1);
    write(Buffer.from('x'));
    assert.equal(edit(5, 0), -2);
    wasm.blood_free(ptr, 1024);
  }
}
