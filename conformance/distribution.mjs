import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../', import.meta.url));
const packageUrl = new URL('../build/blood/core/', import.meta.url);
const target = (name) => new URL('dist/' + name, packageUrl);

async function baseline(entry) {
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['packages/core/src/' + entry + '.ts'],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    platform: 'neutral',
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}

for (const entry of ['index', 'adapter']) {
  const reference = await baseline(entry);
  const esm = await import(target(entry + '.mjs'));
  const cjs = require(fileURLToPath(target(entry + '.js')));
  for (const api of [esm, cjs]) {
    assert.deepEqual(Object.keys(api).sort(), Object.keys(reference).sort(), entry + ' runtime exports');
    for (const name of Object.keys(reference)) assert.equal(typeof api[name], typeof reference[name], name);
  }
  console.log(entry, Object.keys(esm).length, 'ESM and CommonJS exports match the reference.');
}

const wasm = await WebAssembly.compile(await readFile(target('welltaut.wasm')));
assert.deepEqual(WebAssembly.Module.imports(wasm), []);
const source = await readFile(target('worker.mjs'), 'utf8');
assert.match(source, /from ["']\.\/welltaut\.wasm["']/);
assert.doesNotMatch(source, /\b(?:RegExp|eval|Function|WebAssembly\.(?:Module|compile))\s*\(/);
assert.doesNotMatch(source, /["']node:|\b(?:window|document|localStorage|process|Buffer)\b/);
// Supply a precompiled module under Node, as a workerd module loader would.
const key = Symbol.for('welltaut.test.workerModule');
globalThis[key] = wasm;
const hooks = registerHooks({
  load(url, context, next) {
    if (url !== target('welltaut.wasm').href) return next(url, context);
    return {
      format: 'module',
      source: "export default globalThis[Symbol.for('welltaut.test.workerModule')]",
      shortCircuit: true,
    };
  },
});
try {
  const worker = await import(target('worker.mjs'));
  const engine = new worker.WtEngine();
  try {
    engine.compile({ qty: { value: 3 }, price: { value: 7 }, total: { rule: 'qty * price' } });
    assert.equal(engine.getBlackboard().get('total').value, 21);
    assert.deepEqual(worker.testPattern('aab', 'a+b'), { ok: true, value: true });
  } finally {
    engine.destroy();
  }
} finally {
  hooks.deregister();
  delete globalThis[key];
}
console.log('Static Worker module loaded a precompiled, import-free engine.');
