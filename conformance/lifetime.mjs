import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createRuntime } from '../bindings/typescript/calculate.mts';
import { createGraphClass } from '../bindings/typescript/standalone.mts';

export async function checkLimits(runtime, example, nativeFile, directory) {
  const rules = { big: 'CONCAT(v,v,v,v,v,v,v)' };
  const value = 'w'.repeat(600_000);
  const sequence = [
    { compile: { rules, inputs: { v: 'z' } } },
    { batch: [{ path: 'v', value }] },
    { read: null },
    { compile: { rules, inputs: { v: value } } },
    { read: null },
    { read: ['undeclared'] },
    { read: null },
  ];
  const paths = await Promise.all(
    sequence.map(async (request, i) => {
      const path = join(directory, 'limits-' + i + '.json');
      await writeFile(path, JSON.stringify(request));
      return path;
    }),
  );
  const native = execFileSync('dotnet', [example, nativeFile, '--session', ...paths], { encoding: 'utf8' })
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const session = runtime.createSession();
  try {
    const results = sequence.map((op) => session.execute(op));
    assert.deepEqual(results, native);
    assert.equal(results[1].code, 'WT_RESPONSE_TOO_LARGE');
    assert.equal(results[3].code, 'WT_RESPONSE_TOO_LARGE');
    assert.equal(results[5].code, 'WT_INVALID_COMMAND');
    for (const index of [2, 4, 6]) assert.deepEqual(results[index], results[0]);
  } finally {
    session.dispose();
  }
}

// Isolate the optional finalization hook from GC scheduling. Explicit
// disposal must work in runtimes that have no FinalizationRegistry at all.
function checkCleanup(module) {
  const Registry = globalThis.FinalizationRegistry;
  const tokens = new Set();
  try {
    globalThis.FinalizationRegistry = class {
      register(session, handle, token) {
        assert.equal(token, session);
        assert.equal(typeof handle, 'bigint');
        tokens.add(token);
      }
      unregister(token) {
        assert.ok(tokens.delete(token));
      }
    };
    const session = createRuntime(module).createSession();
    assert.ok(tokens.has(session));
    session.dispose();
    session.dispose();
    assert.equal(tokens.size, 0);
    globalThis.FinalizationRegistry = undefined;
    const Graph = createGraphClass(createRuntime(module));
    const graph = new Graph();
    graph.register('total', ['amount']);
    const clone = graph.clone();
    graph.dispose();
    assert.deepEqual(clone.getDependencies('total'), ['amount']);
    clone.dispose();
    clone.dispose();
    assert.throws(() => clone.hasPath('total'), /disposed/);
  } finally {
    globalThis.FinalizationRegistry = Registry;
  }
}

// Force a real Blood trap while scratch cleanup and session disposal are pending.
function checkTrap(module) {
  const Instance = WebAssembly.Instance;
  let retirements = 0;
  let cleanupCalls = 0;
  let runtime;
  try {
    WebAssembly.Instance = class extends Instance {
      get exports() {
        const wasm = super.exports;
        return {
          ...wasm,
          wt_session_submit_v1(handle, _ptr, length) {
            return wasm.wt_session_submit_v1(handle, wasm.memory.buffer.byteLength, length);
          },
          blood_free() {
            cleanupCalls++;
          },
          wt_session_dispose_v1() {
            cleanupCalls++;
            return 1;
          },
        };
      }
    };
    runtime = createRuntime(module, undefined, () => retirements++);
  } finally {
    WebAssembly.Instance = Instance;
  }
  const session = runtime.createSession();
  const sibling = runtime.createSession();
  const revisions = [];
  sibling.onRevision((revision) => revisions.push(revision));
  assert.throws(() => session.execute({ read: null }), WebAssembly.RuntimeError);
  assert.deepEqual(revisions, [null]);
  assert.throws(() => sibling.execute({ read: null }), /retired/);
  assert.throws(() => sibling.onRevision(() => {}), /disposed/);
  assert.throws(() => runtime.createSession(), /retired/);
  sibling.dispose();
  assert.equal(retirements, 1);
  assert.equal(cleanupCalls, 0);
  createRuntime(module).createSession().dispose();
}

export function checkHandles(module) {
  checkTrap(module);
  checkCleanup(module);
  const wasm = new WebAssembly.Instance(module).exports;
  wasm.__wasm_call_ctors?.();
  const ptr = wasm.blood_alloc(1024, 16) >>> 0;
  assert.ok(ptr);
  const input = Buffer.from(JSON.stringify({ compile: { inputs: { n: 2 }, rules: { twice: 'n*2' } } }));
  let previous = 0n;
  let warmupSize;
  try {
    for (let i = 0; i < 1000; i++) {
      const handle = wasm.wt_session_create_v1();
      assert.notEqual(handle, 0n);
      assert.notEqual(handle, previous);
      assert.equal(wasm.wt_session_submit_v1(previous, ptr, 0), -2);
      new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
      const n = wasm.wt_session_submit_v1(handle, ptr, input.length);
      assert.ok(n > 3 && n <= 1024);
      assert.equal(wasm.wt_session_take_v1(handle, ptr, 3), -n);
      assert.equal(wasm.wt_session_submit_v1(handle, ptr, input.length), -3);
      if (i % 2 === 0) {
        assert.equal(wasm.wt_session_take_v1(handle, ptr, n), n);
        assert.equal(JSON.parse(Buffer.from(wasm.memory.buffer, ptr, n).toString()).values.twice, 4);
        assert.equal(wasm.wt_session_take_v1(handle, ptr, n), -3);
      }
      assert.equal(wasm.wt_session_dispose_v1(handle), 1);
      assert.equal(wasm.wt_session_dispose_v1(handle), 0);
      previous = handle;
      if (i === 99) warmupSize = wasm.memory.buffer.byteLength;
    }
    const finalSize = wasm.memory.buffer.byteLength;
    console.log('WASM memory after 100 and 1,000 session lifecycles:', warmupSize, finalSize);
    assert.ok(finalSize <= warmupSize + 65536, 'Unexpected retained WASM growth');
  } finally {
    wasm.blood_free(ptr, 1024);
  }
}
