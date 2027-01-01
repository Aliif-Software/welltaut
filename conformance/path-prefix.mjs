import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { DependencyGraph } from './reference.mjs';

const cases = JSON.parse(await readFile(new URL('./path-prefix.json', import.meta.url), 'utf8'));
function clearsEdge(path, prefix) {
  const graph = new DependencyGraph();
  const wildcard = path.replace(/\[\d+\]/g, '[*]');
  graph.register('total', [wildcard]);
  graph.replaceWildcardEdges(wildcard, [path]);
  assert.deepEqual(graph.getExecutionPlan([path]), [path, 'total']);
  graph.clearDynamicEdgesForPrefix(prefix);
  return !graph.getExecutionPlan([path]).includes('total');
}

const { instance } = await WebAssembly.instantiate(await readFile(process.argv[2]));
const wasm = instance.exports;
wasm.__wasm_call_ctors?.();

function matchesPrefix(path, prefix) {
  const a = Buffer.from(path);
  const b = Buffer.from(prefix);
  const length = a.length + b.length;
  const ptr = wasm.blood_alloc(length, 16) >>> 0;
  assert.ok(ptr);
  try {
    const bytes = new Uint8Array(wasm.memory.buffer, ptr, length);
    bytes.set(a);
    bytes.set(b, a.length);
    return Boolean(wasm.wt_probe_path_prefix(ptr, a.length, ptr + a.length, b.length));
  } finally {
    wasm.blood_free(ptr, length);
  }
}

for (const [path, prefix, expected] of cases) {
  const label = JSON.stringify({ path, prefix });
  assert.equal(clearsEdge(path, prefix), expected, 'TypeScript graph ' + label);
  assert.equal(matchesPrefix(path, prefix), expected, 'Blood predicate ' + label);
}
console.log(`Passed ${cases.length} prefix cases in TypeScript and WASM`);
