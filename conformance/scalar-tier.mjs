import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createScalarRuntime } from '../bindings/typescript/scalar-tier.mts';
import { EngineHistory, WtEngine, WtProtocolError, WtValidation } from '../build/blood/core/dist/index.mjs';

const scalarModulePath = new URL('../build/blood/welltaut-scalar.wasm', import.meta.url);
const defaultOptions = {
  maxReplyBytes: 134_217_728,
  maxCollectionRows: 1_000,
  maxTotalCollectionRows: 10_000,
  maxCollectionIndex: 10_000,
  maxHiddenResetPasses: 10,
};

// Exercise the packaged pool before any engine has warmed its first instance.
{
  const Instance = WebAssembly.Instance;
  let instances = 0;
  try {
    WebAssembly.Instance = class extends Instance {
      get exports() {
        const wasm = super.exports;
        if (!wasm.wt_scalar_compile_v1 || ++instances !== 1) return wasm;
        return {
          ...wasm,
          wt_scalar_compile_v1(handle, _ptr, length, out, capacity) {
            return wasm.wt_scalar_compile_v1(handle, wasm.memory.buffer.byteLength, length, out, capacity);
          },
        };
      }
    };
    const schema = { amount: { value: 42 } };
    const first = new WtEngine();
    const sibling = new WtEngine();
    assert.throws(() => first.compile(schema), WebAssembly.RuntimeError);
    assert.throws(() => sibling.compile(schema), /retired/);
    const fresh = new WtEngine();
    fresh.compile(schema);
    assert.equal(fresh.exportState().values.amount, 42);
    assert.equal(instances, 2);
    first.destroy();
    sibling.destroy();
    fresh.destroy();
  } finally {
    WebAssembly.Instance = Instance;
  }
}

function encodeCompile(entries, options = defaultOptions) {
  let total = 32;
  for (const entry of entries) {
    total += 3 + entry.name.length;
    if (entry.tag === 4) total += 8;
    else if (entry.tag === 5 || entry.tag === 6 || entry.tag === 7) total += 4 + entry.text.length;
  }
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, 1);
  view.setUint32(4, options.maxHiddenResetPasses, true);
  view.setUint32(8, options.maxCollectionRows, true);
  view.setUint32(12, options.maxTotalCollectionRows, true);
  view.setUint32(16, options.maxCollectionIndex, true);
  view.setUint32(20, options.maxReplyBytes, true);
  view.setUint32(24, entries.length, true);
  let at = 32;
  for (const entry of entries) {
    view.setUint16(at, entry.name.length, true);
    at += 2;
    for (let i = 0; i < entry.name.length; i++) bytes[at++] = entry.name.charCodeAt(i);
    bytes[at++] = entry.tag;
    if (entry.tag === 4) {
      view.setFloat64(at, entry.num, true);
      at += 8;
    } else if (entry.tag === 5 || entry.tag === 6 || entry.tag === 7) {
      view.setUint32(at, entry.text.length, true);
      at += 4;
      for (let i = 0; i < entry.text.length; i++) bytes[at++] = entry.text.charCodeAt(i);
    }
  }
  return bytes;
}

function checkScalarAbi() {
  const bytes = readFileSync(scalarModulePath);
  const mod = new WebAssembly.Module(bytes);
  assert.equal(WebAssembly.Module.imports(mod).length, 0);
  const wasm = new WebAssembly.Instance(mod).exports;
  wasm.__wasm_call_ctors?.();
  const handle = wasm.wt_scalar_create_v1();
  assert.ok(handle !== 0n);
  const cap = 4096;
  const ptr = wasm.blood_alloc(cap, 16) >>> 0;
  const write = (offset, data) => new Uint8Array(wasm.memory.buffer, ptr + offset, data.length).set(data);
  const textBytes = (text) => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  const compile = (entries, options) => {
    const payload = encodeCompile(entries, options);
    write(0, payload);
    return wasm.wt_scalar_compile_v1(handle, ptr, payload.length, ptr + payload.length, 8);
  };
  const edit = (path, value, mode, outCap = 512) => {
    const name = textBytes(path);
    write(0, name);
    return wasm.wt_scalar_edit_v1(handle, ptr, name.length, value, mode, ptr + 256, outCap);
  };
  const read = (path) => {
    const name = textBytes(path);
    write(0, name);
    const n = wasm.wt_scalar_read_v1(handle, ptr, name.length, ptr + 256, 512);
    assert.ok(n > 0);
    return new Uint8Array(wasm.memory.buffer, ptr + 256, n).slice();
  };
  try {
    assert.equal(
      compile([
        { name: 'a', tag: 4, num: 1 },
        { name: 'b', tag: 6, text: 'a + 1' },
      ]),
      8,
    );
    assert.equal(
      new DataView(wasm.memory.buffer, ptr + 32 + 2 + 1 + 1 + 8 + 2 + 1 + 1 + 4 + 5, 8).getBigUint64(0, true),
      1n,
    );
    // Reject cycle, div-by-zero, scientific notation, and >15 digit literal without mutating state.
    assert.equal(
      compile([
        { name: 'x', tag: 6, text: 'y + 1' },
        { name: 'y', tag: 6, text: 'x + 1' },
      ]),
      0,
    );
    assert.equal(compile([{ name: 'x', tag: 6, text: '1 / 0' }]), 0);
    assert.equal(compile([{ name: 'x', tag: 6, text: '1e2' }]), 0);
    assert.equal(compile([{ name: 'x', tag: 6, text: '1000000000000000' }]), 0);
    assert.equal(edit('a', 3, 1), 29);
    assert.equal(read('a')[0], 4);
    assert.equal(new DataView(read('a').buffer).getFloat64(1, true), 1);
    assert.equal(edit('a', 3, 0), 29);
    assert.equal(new DataView(read('b').buffer).getFloat64(1, true), 4);
    // Readonly computed write, missing field, invalid mode, and oversized reply decline cleanly.
    assert.equal(edit('b', 9, 0), 0);
    assert.equal(edit('missing', 9, 0), 0);
    assert.equal(edit('a', 9, 3), 0);
    assert.equal(edit('a', Number.POSITIVE_INFINITY, 0), 0);
    assert.equal(edit('a', 4, 0, 7), 0);
    assert.equal(read('absent')[0], 0);
    // Compile with empty field and promote-friendly export.
    assert.equal(compile([{ name: 'empty', tag: 0 }]), 8);
    assert.equal(read('empty')[0], 0);
    assert.equal(wasm.wt_scalar_export_v1(handle, ptr, cap), 16);
    assert.equal(
      compile([
        { name: 'input', tag: 4, num: 1 },
        { name: 'calc', tag: 6, text: 'input + 1' },
      ]),
      8,
    );
    const isRule = (path) => {
      const name = textBytes(path);
      write(0, name);
      return wasm.wt_scalar_is_rule_v1(handle, ptr, name.length);
    };
    assert.equal(isRule('input'), 0);
    assert.equal(isRule('calc'), 1);
    assert.equal(isRule('missing'), 0);
    const invoice = [
      { name: 'unit', tag: 7, text: '12.4900' },
      { name: 'qty', tag: 4, num: 3 },
      { name: 'total', tag: 6, text: 'unit * qty' },
      { name: 'net', tag: 6, text: 'total - unit' },
    ];
    assert.equal(compile(invoice), 8);
    const readText = (name) => {
      const raw = read(name);
      assert.equal(raw[0], name === 'unit' ? 5 : 6);
      assert.equal(new DataView(raw.buffer).getUint32(1, true), raw.length - 5);
      return String.fromCharCode(...raw.slice(5));
    };
    for (const text of ['', '-', '.1', '01', '1.', '1.2.3', '1e4', '9007199254740993', '0.0000000000000001']) {
      assert.equal(compile([{ name: 'unit', tag: 7, text }]), 0);
    }
    for (const text of [
      'unit / 3',
      'unit / 0',
      'unit + 0.1',
      'unit * (1 / 2)',
      'unit == 1',
      'unit * 999999999999999',
    ]) {
      assert.equal(compile([...invoice, { name: 'other', tag: 6, text }]), 0);
    }
    assert.equal(edit('unit', 2, 0), 0);
    assert.equal(edit('qty', 1.5, 0), 0);
    assert.equal(edit('qty', 999999999999999, 0), 0);
    assert.equal(edit('qty', 2, 0, 35), 0); // total fits, net does not
    assert.ok(edit('qty', -2, 1) > 8);
    assert.equal(readText('unit'), '12.49');
    assert.equal(readText('total'), '37.47');
    assert.equal(readText('net'), '24.98');
    assert.ok(edit('qty', -2, 0) > 8);
    assert.equal(readText('net'), '-37.47');
    assert.equal(compile([...invoice, { name: 'share', tag: 6, text: 'total / -2' }]), 8);
    assert.equal(readText('share'), '-18.735');
    assert.ok(edit('qty', -2, 0) > 8);
    assert.equal(readText('share'), '12.49');
    assert.equal(compile([...invoice, { name: 'portion', tag: 6, text: 'unit / qty' }]), 0);
    assert.equal(
      compile([invoice[0], { name: 'qty', tag: 4, num: 2 }, { name: 'portion', tag: 6, text: 'unit / qty' }]),
      8,
    );
    assert.equal(edit('qty', 3, 0), 0);
    assert.equal(edit('qty', 0, 0), 0);
    assert.equal(readText('portion'), '6.245');
    assert.equal(wasm.wt_scalar_dispose_v1(handle), 1);
    assert.equal(edit('a', 1, 0), -2);
  } finally {
    wasm.blood_free(ptr, cap);
  }
}

function checkEnginePromotion() {
  // Live edits including empty field and type change preserve original defaults on promotion.
  {
    const engine = new WtEngine();
    engine.compile({
      qty: { value: 2 },
      price: { value: 10 },
      empty: {},
      flag: { value: true },
      note: { value: 'ok' },
      total: { rule: 'qty * price' },
    });
    assert.deepEqual(engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'qty', payload: 5 }).changes, {
      qty: 5,
      total: 50,
    });
    assert.deepEqual(engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'empty', payload: 42 }).changes, {
      empty: 42,
    });
    const failed = engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'price', payload: false });
    assert.equal(failed.errors.total?.code, 'EVAL_TYPE_MISMATCH');
    assert.equal(engine.getBlackboard().get('empty')?.value, 42);
    assert.equal(engine.getBlackboard().get('note')?.value, 'ok');
    assert.equal(engine.getBlackboard().get('missing'), undefined);
    assert.equal(engine.getSchema().qty.value, 2);
    assert.equal(engine.getSchema().price.value, 10);
    assert.deepEqual(engine.getSchema().empty, {});
    assert.equal(engine.exportState().values.empty, 42);
    engine.dispatch({ type: 'RESET', origin: 'USER', path: 'qty' });
    assert.equal(engine.exportState().values.qty, 2);
    engine.dispatch({ type: 'RESET', origin: 'USER', path: 'empty' });
    assert.equal(Object.hasOwn(engine.exportState().values, 'empty'), false);
    engine.destroy();
  }

  // Invalid recompile promotes previous valid state first and leaves it intact.
  {
    const engine = new WtEngine();
    engine.compile({ a: { value: 3 }, b: { rule: 'a * 4' } });
    engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 7 });
    assert.throws(() => engine.compile({ bad: { rule: '1 +' } }), WtProtocolError);
    assert.equal(engine.exportState().values.a, 7);
    assert.equal(engine.exportState().values.b, 28);
    assert.equal(engine.getSchema().a.value, 3);
    engine.destroy();
  }

  // Preview leaves scalar state unchanged.
  {
    const engine = new WtEngine();
    engine.compile({ a: { value: 10 }, b: { rule: 'a + 5' } });
    const preview = engine.preview([{ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 20 }]);
    assert.equal(preview.transactionId, 'preview');
    assert.deepEqual(preview.changes, { a: 20, b: 25 });
    assert.equal(engine.exportState().values.a, 10);
    assert.equal(engine.exportState().values.b, 15);
    engine.destroy();
  }

  // Unary minus, decimals, short-circuit logic, null equality, string equality, and -0.
  {
    const engine = new WtEngine();
    engine.compile({
      a: { value: 0 },
      b: { value: null },
      s1: { value: 'hi' },
      s2: { value: 'hi' },
      r1: { rule: '-5 + 2' },
      r2: { rule: '1 - -2' },
      r3: { rule: '0.5 + 1.25' },
      r4: { rule: 'false && (1 / a == 1)' },
      r5: { rule: 'true || (1 / a == 1)' },
      r6: { rule: 'b == null' },
      r7: { rule: 'a == null' },
      r8: { rule: 's1 == s2' },
      r9: { rule: '1.0 / 2.0' },
    });
    const values = engine.exportState().values;
    assert.equal(values.r1, -3);
    assert.equal(values.r2, 3);
    assert.equal(values.r3, 1.75);
    assert.equal(values.r4, false);
    assert.equal(values.r5, true);
    assert.equal(values.r6, true);
    assert.equal(values.r7, false);
    assert.equal(values.r8, true);
    assert.equal(values.r9, 0.5);
    assert.deepEqual(engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: -0 }).changes, {});
    engine.destroy();
  }

  // idGenerator and clock run once when scalar edit declines and promotes.
  {
    let ids = 0;
    const engine = new WtEngine({ idGenerator: () => 'id-' + ++ids });
    engine.compile({ a: { value: 1 }, b: { rule: '10 / a' } });
    assert.equal(engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 2 }).transactionId, 'id-1');
    const divZero = engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 0 });
    assert.equal(divZero.transactionId, 'id-2');
    assert.equal(divZero.errors.b?.code, 'EVAL_DIVISION_BY_ZERO');
    engine.destroy();
  }

  // EngineHistory attach and undo promote cleanly and restore prior edits.
  {
    const engine = new WtEngine();
    engine.compile({ a: { value: 1 }, b: { rule: 'a * 10' } });
    const history = new EngineHistory(engine);
    history.attach();
    engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 2 });
    engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 3 });
    assert.equal(engine.exportState().values.b, 30);
    assert.equal(history.undo(), true);
    assert.equal(engine.exportState().values.a, 2);
    assert.equal(engine.exportState().values.b, 20);
    history.detach();
    engine.destroy();
  }

  // Execute single, readonly computed error, non-ASCII text, scientific notation, and destroy/recompile.
  {
    const engine = new WtEngine();
    engine.compile({ a: { value: 2 }, b: { rule: 'a * 3' } });
    assert.deepEqual(engine.execute([{ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 4 }]).changes, {
      a: 4,
      b: 12,
    });
    assert.throws(() => engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'b', payload: 9 }), WtProtocolError);
    assert.equal(engine.exportState().values.b, 12);
    engine.destroy();
    engine.compile({ x: { value: 5 }, y: { rule: 'x + 2' } });
    assert.equal(engine.exportState().values.y, 7);
    engine.destroy();

    const full = new WtEngine();
    full.compile({
      note: { value: 'café' },
      a: { rule: '1e3 + 2.5e-1' },
      b: { rule: '1000000000000000 + 1' },
      c: { rule: '0.0000000000000001' },
      d: { rule: '0.0000000000000000' },
    });
    const values = full.exportState().values;
    assert.equal(values.note, 'café');
    assert.equal(values.a, 1000.25);
    assert.equal(values.b, 1_000_000_000_000_001);
    assert.equal(values.c, 1e-16);
    assert.equal(values.d, 0);
    full.destroy();
  }

  // Changing 400 boolean fields to numbers must export cleanly and keep defaults on promotion.
  {
    const count = 400;
    const schema = {};
    for (let i = 0; i < count; i++) schema['flag_' + i] = { value: i % 2 === 0 };
    const engine = new WtEngine();
    engine.compile(schema);
    for (let i = 0; i < count; i++) {
      engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'flag_' + i, payload: 1000 + i });
    }
    const exported = engine.exportState();
    assert.equal(exported.values.flag_0, 1000);
    assert.equal(exported.values.flag_399, 1399);
    assert.equal(engine.isComputedField('flag_0'), false);
    assert.equal(engine.getSchema().flag_0.value, true);
    assert.equal(engine.exportState().values.flag_399, 1399);
    engine.destroy();
  }

  // Throwing idGenerator or clock must leave scalar state unchanged.
  {
    let failId = false;
    let failClock = false;
    const engine = new WtEngine({
      idGenerator: () => {
        if (failId) throw new Error('id failed');
        return 'ok-id';
      },
      clock: () => {
        if (failClock) throw new Error('clock failed');
        return 1234;
      },
    });
    engine.compile({ a: { value: 2 }, b: { rule: 'a * 5' } });
    failId = true;
    assert.throws(() => engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 9 }), /id failed/);
    assert.equal(engine.exportState().values.a, 2);
    assert.equal(engine.exportState().values.b, 10);
    failId = false;
    failClock = true;
    assert.throws(() => engine.execute([{ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 7 }]), /clock failed/);
    assert.equal(engine.exportState().values.a, 2);
    assert.equal(engine.exportState().values.b, 10);
    failClock = false;
    assert.equal(engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 4 }).changes.b, 20);
    engine.destroy();
  }

  // Calling getSchema() inside idGenerator or clock promotes cleanly without throwing.
  {
    let seenRule;
    const engine = new WtEngine({
      idGenerator: () => {
        seenRule = engine.getSchema().b?.rule;
        return 'promo-id';
      },
    });
    engine.compile({ a: { value: 2 }, b: { rule: 'a * 5' } });
    const change = engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 6 });
    assert.equal(seenRule, 'a * 5');
    assert.equal(change.transactionId, 'promo-id');
    assert.deepEqual(change.changes, { a: 6, b: 30 });
    engine.destroy();

    let clockRule;
    const engine2 = new WtEngine({
      clock: () => {
        clockRule = engine2.getSchema().b?.rule;
        return 4242;
      },
    });
    engine2.compile({ a: { value: 3 }, b: { rule: 'a + 4' } });
    const change2 = engine2.execute([{ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 8 }]);
    assert.equal(clockRule, 'a + 4');
    assert.equal(change2.timestamp, 4242);
    assert.deepEqual(change2.changes, { a: 8, b: 12 });
    engine2.destroy();
  }

  // WtValidation attaches over a scalar engine and promotes as needed.
  {
    const engine = new WtEngine();
    engine.compile({ a: { value: 1 }, b: { rule: 'a + 1' } });
    const validation = new WtValidation(engine);
    engine.dispatch({ type: 'SET_VALUE', origin: 'USER', path: 'a', payload: 5 });
    assert.equal(engine.exportState().values.b, 6);
    validation.destroy?.();
    engine.destroy();
  }
}

function checkDecimalPromotion() {
  const schema = {
    qty: { value: 3 },
    price: { value: '12.4900', precision: 'DECIMAL' },
    discount: { precision: 'DECIMAL', value: '-0.05' },
    total: { rule: 'qty * price' },
    net: { rule: 'total + discount * (qty - 1)' },
    refund: { rule: '-net' },
    half: { rule: 'net / -2' },
    count: { rule: 'total / price' },
    copy: { rule: 'price' },
  };
  const set = (path, payload) => ({ type: 'SET_VALUE', origin: 'USER', path, payload });
  for (const trigger of [set('qty', 0.5), set('qty', 999999999999999), set('price', '2.995'), set('price', 4)]) {
    const scalar = new WtEngine();
    const full = new WtEngine();
    try {
      full.getFunctionRegistry(); // Force full evaluation from the start.
      const original = structuredClone(schema);
      scalar.compile(original);
      full.compile(schema);
      original.price.value = '99';
      for (const qty of [0, -2, 11, 11, 2]) {
        const action = set('qty', qty);
        assert.deepEqual(scalar.preview([action]).changes, full.preview([action]).changes);
        assert.deepEqual(scalar.exportState(), full.exportState());
        assert.deepEqual(scalar.dispatch(action).changes, full.dispatch(action).changes);
        for (const key of Object.keys(schema)) {
          assert.deepEqual(scalar.getBlackboard().get(key), full.getBlackboard().get(key));
        }
      }
      if (trigger.path === 'price' && typeof trigger.payload === 'number') {
        for (const engine of [scalar, full]) {
          assert.throws(() => engine.dispatch(trigger), { code: 'WT_INVALID_COMMAND' });
        }
      } else {
        assert.deepEqual(scalar.dispatch(trigger).changes, full.dispatch(trigger).changes);
      }
      assert.deepEqual(scalar.getSchema(), full.getSchema());
      assert.deepEqual(scalar.exportState(), full.exportState());
    } finally {
      scalar.destroy();
      full.destroy();
    }
  }
}

// Force detachment after the first edit at each buffer size. Subsequent
// edits and previews must reuse the allocation and read the refreshed view.
function checkEditScratch() {
  const Instance = WebAssembly.Instance;
  const module = new WebAssembly.Module(readFileSync(scalarModulePath));
  let allocations = 0;
  let grow = false;
  let runtime;
  try {
    WebAssembly.Instance = class extends Instance {
      get exports() {
        const wasm = super.exports;
        return {
          ...wasm,
          blood_alloc(...args) {
            allocations++;
            return wasm.blood_alloc(...args);
          },
          wt_scalar_edit_v1(...args) {
            const n = wasm.wt_scalar_edit_v1(...args);
            if (grow) wasm.memory.grow(1);
            return n;
          },
        };
      }
    };
    runtime = createScalarRuntime(module);
  } finally {
    WebAssembly.Instance = Instance;
  }
  for (const size of [100, 1000, 10000]) {
    const session = runtime.createSession();
    try {
      const schema = { x: { value: 1 }, y: { rule: 'x * 2' } };
      for (let i = 2; i < size; i++) schema['input_' + i] = { value: i };
      assert.ok(session.compile(schema, defaultOptions));
      grow = true;
      assert.equal(session.edit('x', 2, false).result.values.y, 4);
      grow = false;
      const before = allocations;
      assert.equal(session.edit('x', 3, true).result.values.y, 6);
      assert.equal(session.edit('x', 4, false).result.values.y, 8);
      assert.equal(allocations, before);
    } finally {
      session.dispose();
    }
  }
}

checkEditScratch();
checkDecimalPromotion();
checkScalarAbi();
checkEnginePromotion();
console.log('scalar-tier conformance ok');
