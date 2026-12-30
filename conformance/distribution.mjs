import assert from 'node:assert/strict';
import { isAscii } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { build } from 'esbuild';

import { checkEdge } from './worker-fixture.mjs';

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

const binary = await readFile(target('welltaut.wasm'));
const scalarBinary = await readFile(target('welltaut-scalar.wasm'));

async function checkEntry(entry, file = entry) {
  const reference = await baseline(entry);
  const Module = WebAssembly.Module;
  const allowScalar = file === 'index';
  let fullCompilations = 0;
  let scalarCompilations = 0;
  WebAssembly.Module = new Proxy(Module, {
    construct(target, args) {
      if (allowScalar && scalarBinary.equals(args[0])) scalarCompilations++;
      else if (binary.equals(args[0])) fullCompilations++;
      else assert.fail('Engine bytes differ from the standalone modules');
      return Reflect.construct(target, args);
    },
  });
  try {
    const esm = await import(target(file + '.mjs'));
    const cjs = require(fileURLToPath(target(file + '.js')));
    assert.equal(fullCompilations + scalarCompilations, 0, 'Imports must leave the engine unloaded');
    if (entry === 'index') {
      const types = [reference.WtProtocolError, esm.WtProtocolError, cjs.WtProtocolError];
      for (const Type of types) {
        const issue = new Type('WT_INVALID_COMMAND');
        for (const Other of types) {
          assert.ok(issue instanceof Other);
          assert.ok(!({ name: 'WtProtocolError', code: issue.code } instanceof Other));
          assert.ok(!(null instanceof Other));
        }
        class Subclass extends Type {}
        assert.ok(!(issue instanceof Subclass));
        assert.ok(new Subclass('WT_INVALID_COMMAND') instanceof Subclass);
      }
    }
    for (const api of [esm, cjs]) {
      assert.deepEqual(Object.keys(api).sort(), Object.keys(reference).sort(), entry + ' runtime exports');
      for (const name of Object.keys(reference)) assert.equal(typeof api[name], typeof reference[name], name);
      if (entry !== 'index') continue;
      // The Node bundle escapes these literals. Check their public behavior
      // in both module formats and in the embedded browser build.
      const unique = api.createUniqueValidator(new Set(['Straße', 'ος']));
      for (const value of ['STRASSE', 'οσ']) {
        assert.equal((await unique({ path: 'label', value })).valid, false);
      }
      const migrated = api.applyMigrations({ version: 1, values: {}, errors: {} }, {}, 'v1', 'v2', [
        { from: 'v1', to: 'v2', migrate: (state) => state },
      ]);
      assert.deepEqual(migrated.steps, ['v1→v2']);
      const beforeFull = fullCompilations;
      const beforeScalar = scalarCompilations;
      for (const x of [2, 5]) {
        const engine = new api.WtEngine();
        try {
          engine.compile({ x: { value: x }, square: { rule: 'x * x' } });
          assert.equal(engine.exportState().values.square, x * x);
          if (allowScalar && x === 5) assert.equal(engine.getSchema().x.value, 5);
        } finally {
          engine.destroy();
        }
      }
      if (allowScalar) {
        assert.equal(scalarCompilations, beforeScalar + 1, 'Node must compile the scalar module once');
        assert.equal(fullCompilations, beforeFull + 1, 'Node must compile the full module once on promotion');
      } else {
        assert.equal(scalarCompilations, beforeScalar, 'Portable entries must not load the scalar module');
        assert.equal(fullCompilations, beforeFull + 1, 'Each entry must compile exactly once across sessions');
      }
    }
  } finally {
    WebAssembly.Module = Module;
  }
  console.log(file, Object.keys(reference).length, 'ESM and CommonJS exports match the reference.');
}

// Exercise hosts both with and without a native decoder, independent of
// the Node version running this test. No process globals need to change.
const decoder = await build({
  absWorkingDir: root,
  entryPoints: ['bindings/typescript/wasm.ts'],
  bundle: true,
  format: 'iife',
  globalName: 'embedded',
  define: { WELLTAUT_WASM_BASE64: JSON.stringify(binary.toString('base64')) },
  write: false,
});
for (const globals of [{ Buffer }, { atob }, { fromBase64: (text) => Buffer.from(text, 'base64') }]) {
  const context = {
    ...globals,
    WebAssembly: {
      Module: class {
        constructor(bytes) {
          assert.ok(binary.equals(bytes), 'Decoder must preserve every module byte');
        }
      },
    },
  };
  runInNewContext(
    'Object.defineProperty(Uint8Array, "fromBase64", { value: globalThis.fromBase64 });\n' +
      decoder.outputFiles[0].text +
      '\nembedded.loadModule();',
    context,
  );
}

// Direct Node loaders reuse the packaged asset. Hosts that move a bundled
// entry away from the package must get the self-contained browser build.
const manifest = require(fileURLToPath(new URL('package.json', packageUrl)));
for (const [mode, ext] of [
  ['import', 'mjs'],
  ['require', 'js'],
]) {
  const conditions = manifest.exports['.'][mode];
  assert.equal(conditions.node, './dist/index.' + ext);
  assert.equal(conditions.default, './dist/browser.' + ext);
  assert.equal(conditions.browser, conditions.default);
  assert.equal(conditions.module, './dist/browser.mjs');
  const nodeBytes = await readFile(target('index.' + ext));
  assert.ok(isAscii(nodeBytes), 'Escape Unicode literals in the Node entry to keep source strings compact');
  const nodeSource = nodeBytes.toString('utf8');
  assert.doesNotMatch(nodeSource, /AGFzbQEAAAA/);
  assert.match(nodeSource, /welltaut-scalar\.wasm/);
  assert.match(nodeSource, /welltaut\.wasm/);
}
assert.equal(manifest.exports['./welltaut-scalar.wasm'], './dist/welltaut-scalar.wasm');
const scalarWasm = await WebAssembly.compile(scalarBinary);
assert.deepEqual(WebAssembly.Module.imports(scalarWasm), []);
await checkEntry('index');
await checkEntry('index', 'browser');
await checkEntry('adapter');

const wasm = await WebAssembly.compile(binary);
assert.deepEqual(WebAssembly.Module.imports(wasm), []);
const source = await readFile(target('worker.mjs'), 'utf8');
assert.match(source, /from ["']\.\/welltaut\.wasm["']/);
assert.doesNotMatch(source, /\b(?:RegExp|eval|Function|WebAssembly\.(?:Module|compile))\s*\(/);
assert.doesNotMatch(source, /["']node:|\b(?:window|document|localStorage|process|Buffer)\b/);
// Bundle the actual Hono app against the static export. Its source tests
// also bundle the reference core directly, independently of Vitest aliases.
const appUrl = new URL('../build/blood/edge.mjs', import.meta.url);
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
  await checkEdge(app);
  console.log('Static edge bundle calculated two independent invoices and rejected invalid JSON.');
} finally {
  hooks.deregister();
  delete globalThis[key];
}
console.log('Static Worker module loaded a precompiled, import-free engine.');
