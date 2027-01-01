import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { instance } = await WebAssembly.instantiate(await readFile(process.env.WT_WASM ?? process.argv[2]));
const wasm = instance.exports;
wasm.__wasm_call_ctors?.();

export function runWasm(probe, input, capacity) {
  const size = input.length + capacity;
  const ptr = wasm.blood_alloc(size, 16) >>> 0;
  assert.ok(ptr);
  try {
    new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
    const start = ptr + input.length;
    const length = wasm['wt_probe_' + probe](ptr, input.length, start, capacity);
    assert.ok(length >= 0 && length <= capacity, `${probe} returned ${length}`);
    return Buffer.from(wasm.memory.buffer, start, length).toString();
  } finally {
    wasm.blood_free(ptr, size);
  }
}

export function compareTargets(probe, input, capacity, check) {
  check('WASM', runWasm(probe, input, capacity));
  check('Native', runNative(probe, input, capacity));
}
export function runNative(probe, input, capacity) {
  return execFileSync(
    'python3',
    [
      fileURLToPath(new URL('./native.py', import.meta.url)),
      process.env.WT_NATIVE ?? process.argv[3],
      String(capacity),
      probe,
    ],
    { input, encoding: 'utf8', maxBuffer: capacity },
  );
}
