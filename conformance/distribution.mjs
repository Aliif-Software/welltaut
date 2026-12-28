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
// Bundle the actual Hono app against the static export. Its source tests
// also bundle the reference core directly, independently of Vitest aliases.
const appUrl = new URL('../build/blood/edge.mjs', import.meta.url);
const manifest = require(fileURLToPath(new URL('package.json', packageUrl)));
const staticEntry = new URL(manifest.exports['.'].workerd.default, packageUrl);
const { metafile } = await build({
  absWorkingDir: root,
  entryPoints: ['apps/edge/rules-api/src/index.ts'],
  outfile: fileURLToPath(appUrl),
  bundle: true,
  platform: 'neutral',
  format: 'esm',
  alias: { '@welltaut/core': fileURLToPath(staticEntry) },
  external: ['./welltaut.wasm'],
  conditions: ['workerd', 'worker'],
  metafile: true,
});
const [output] = Object.values(metafile.outputs);
assert.deepEqual(
  output.imports.map((i) => i.path),
  ['./welltaut.wasm'],
);
assert.ok(!Object.keys(output.inputs).some((path) => path.startsWith('packages/core/src/')));

// Supply a precompiled module under Node, as a workerd module loader would.
const key = Symbol.for('welltaut.test.workerModule');
globalThis[key] = wasm;
const hooks = registerHooks({
  load(url, context, next) {
    if (url !== target('welltaut.wasm').href && url !== new URL('./welltaut.wasm', appUrl).href)
      return next(url, context);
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
  const { default: app } = await import(appUrl);
  const request = (body) =>
    app.fetch(
      new Request('https://example.test/evaluate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
    );
  const invoice = JSON.stringify({
    items: [
      { description: 'Review', quantity: 10, unitPrice: '150' },
      { description: 'Shipping', quantity: 5, unitPrice: '100' },
    ],
    inputs: { discountRate: '0.1' },
    clock: Date.UTC(2026, 2, 15, 12),
    idPrefix: 'invoice',
  });
  for (const reply of await Promise.all([request(invoice), request(invoice)])) {
    assert.equal(reply.status, 200);
    const { values, changeSet } = await reply.json();
    assert.equal(values.total, '1944');
    assert.equal(changeSet.transactionId, 'invoice-1');
  }
  assert.equal((await request('{')).status, 400);
  console.log('Static edge bundle calculated two independent invoices and rejected invalid JSON.');
} finally {
  hooks.deregister();
  delete globalThis[key];
}
console.log('Static Worker module loaded a precompiled, import-free engine.');
