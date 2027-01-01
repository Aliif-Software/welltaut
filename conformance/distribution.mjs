import assert from 'node:assert/strict';
import { isAscii } from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

import { build } from 'esbuild';

import { browserPayload } from '../scripts/blood-browser.mjs';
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

const patternBinary = await readFile(new URL('../build/blood/welltaut-pattern.wasm', import.meta.url));
const payload = browserPayload(binary);
const full = await WebAssembly.compile(binary);
const scalar = await WebAssembly.compile(scalarBinary);

async function checkPreload(api) {
  const original = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async (url) => {
      assert.equal(url, '/core.wasm');
      calls++;
      if (calls === 1) return new Response(null, { status: 503 });
      if (calls === 2) return new Response(scalarBinary);
      return new Response(binary, { headers: { 'Content-Type': 'application/wasm' } });
    };
    await assert.rejects(api.preloadWasm('/core.wasm'), /HTTP 503/);
    await assert.rejects(api.preloadWasm('/core.wasm'), /full welltaut.wasm/);
    const ready = api.preloadWasm('/core.wasm');
    assert.equal(ready, api.preloadWasm('/core.wasm'));
    await assert.rejects(api.preloadWasm('/other.wasm'), /different WellTaut URL/);
    await ready;
    await api.preloadWasm('/core.wasm');
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = original;
  }
}

async function checkEntry(entry, file = entry) {
  const reference = await baseline(entry);
  const Module = WebAssembly.Module;
  const external = file === 'external';
  let patterns = 0;
  let decodes = 0;
  const original = Object.getOwnPropertyDescriptor(Uint8Array, 'fromBase64');
  const compressed = JSON.parse(payload.define.WELLTAUT_WASM_ZSTD);
  Object.defineProperty(Uint8Array, 'fromBase64', {
    configurable: true,
    value(text) {
      if (text === compressed) decodes++;
      return Buffer.from(text, 'base64');
    },
  });
  let fullCompilations = 0;
  let scalarCompilations = 0;
  WebAssembly.Module = new Proxy(Module, {
    construct(target, args) {
      if (scalarBinary.equals(args[0])) scalarCompilations++;
      else if (patternBinary.equals(args[0])) patterns++;
      else if (binary.equals(args[0])) fullCompilations++;
      else assert.fail('Engine bytes differ from the standalone modules');
      return Reflect.construct(target, args);
    },
  });
  try {
    const esm = await import(target(file + '.mjs'));
    const cjs = require(fileURLToPath(target(file + '.js')));
    assert.equal(
      fullCompilations + scalarCompilations + patterns + decodes,
      0,
      'Imports must leave the engine unloaded',
    );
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
      const keys = Object.keys(reference);
      if (external) keys.push('installWasm', 'preloadWasm');
      assert.deepEqual(Object.keys(api).sort(), keys.sort(), file + ' runtime exports');
      for (const name of Object.keys(reference)) assert.equal(typeof api[name], typeof reference[name], name);
      if (entry !== 'index') continue;
      const registry = api.FunctionRegistry.createWithBuiltins();
      registry.registerFunction('LOCAL', { kind: 'exact', count: 0 }, () => 1);
      registry.freeze();
      const other = api.FunctionRegistry.createWithBuiltins();
      assert.equal(other.get('LOCAL'), undefined);
      assert.equal(other.isFrozen(), false);
      assert.ok(Object.isFrozen(other.get('ABS').arity));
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
      const beforeDecodes = decodes;
      const beforeScalar = scalarCompilations;
      if (file === 'browser' || external) {
        const before = patterns;
        for (const pattern of ['', 'a+b', '^(a|b)*$', '[z-a]', '(', '😀', '\ud800', '\\1', 'a'.repeat(201)]) {
          assert.deepEqual(api.checkPattern(pattern), reference.checkPattern(pattern));
          for (const text of ['', 'aab', '😀', '\ud800', 'x'.repeat(16385)])
            assert.deepEqual(api.testPattern(text, pattern), reference.testPattern(text, pattern));
        }
        // The two ESM entry points share a matcher chunk. CJS builds are standalone.
        assert.equal(patterns, before + (external && api === esm ? 0 : 1), 'Compile each matcher once');
        assert.equal(scalarCompilations + fullCompilations, beforeScalar + beforeFull);
      }
      // Run before any promotion or installWasm call. Loading the full
      // module here regresses both default and external first-invoice cost.
      const decimal = new api.WtEngine();
      try {
        decimal.compile({
          price: { precision: 'DECIMAL', value: '12.49' },
          qty: { value: 3 },
          total: { rule: 'price * qty' },
        });
        assert.equal(decimal.exportState().values.total, '37.47');
        const edit = { type: 'SET_VALUE', origin: 'USER', path: 'qty', payload: 2 };
        assert.equal(decimal.preview([edit]).changes.total, '24.98');
        assert.equal(decimal.getBlackboard().get('total').value, '37.47');
        assert.equal(decimal.dispatch(edit).changes.total, '24.98');
        assert.ok(decimal.isDecimalResult('total'));
        assert.equal(decodes, beforeDecodes);
        assert.equal(fullCompilations, beforeFull, 'Exact invoices must stay on the scalar module');
      } finally {
        decimal.destroy();
      }
      for (const x of [2, 5]) {
        const engine = new api.WtEngine();
        try {
          engine.compile({ x: { value: x }, square: { rule: 'x * x' } });
          assert.equal(engine.exportState().values.square, x * x);
          assert.equal(decodes, beforeDecodes, 'Scalar invoices must not decompress the full engine');
          assert.equal(fullCompilations, beforeFull, 'Numeric invoices must stay on the scalar module');
          if (x === 5) {
            engine.dispatch({ type: 'SET_VALUE', path: 'x', origin: 'USER', payload: 6 });
            if (external) {
              assert.throws(() => api.installWasm(scalar), /full welltaut.wasm/);
              assert.throws(() => engine.getSchema(), /installWasm/);
              assert.equal(engine.exportState().values.square, 36);
              if (api === esm) {
                await checkPreload(api);
              } else {
                api.installWasm(full);
                api.installWasm(full);
                await assert.rejects(api.preloadWasm('/other.wasm'), /already installed/);
              }
              assert.throws(() => api.installWasm(scalar), /already installed/);
            }
            assert.equal(engine.getSchema().x.value, 5);
            assert.equal(engine.exportState().values.square, 36);
          }
        } finally {
          engine.destroy();
        }
      }
      assert.equal(decodes, beforeDecodes + (file === 'browser' ? 1 : 0), 'Decode at most once per entry');
      assert.equal(scalarCompilations, beforeScalar + 1, 'Each entry compiles the scalar module once');
      assert.equal(fullCompilations, beforeFull + (external ? 0 : 1), 'Reuse the full module after promotion');
    }
  } finally {
    WebAssembly.Module = Module;
    if (original) Object.defineProperty(Uint8Array, 'fromBase64', original);
    else Reflect.deleteProperty(Uint8Array, 'fromBase64');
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
  define: payload.define,
  write: false,
});
for (const globals of [{ Buffer }, { atob }, { fromBase64: (text) => Buffer.from(text, 'base64') }]) {
  const context = {
    ...globals,
    WebAssembly: {
      Instance: WebAssembly.Instance,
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

const scalarDecoder = await build({
  absWorkingDir: root,
  entryPoints: ['bindings/typescript/wasm-scalar.ts'],
  bundle: true,
  format: 'iife',
  globalName: 'embedded',
  define: { WELLTAUT_SCALAR_HEX: JSON.stringify(scalarBinary.toString('hex')) },
  write: false,
});
for (const fromHex of [undefined, (text) => Buffer.from(text, 'hex')]) {
  runInNewContext(
    'Object.defineProperty(Uint8Array, "fromHex", { value: globalThis.fromHex });\n' +
      scalarDecoder.outputFiles[0].text +
      '\nembedded.loadScalarModule();',
    {
      fromHex,
      WebAssembly: {
        Module: class {
          constructor(bytes) {
            assert.ok(scalarBinary.equals(bytes), 'Scalar decoder must preserve every module byte');
          }
        },
      },
    },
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
  assert.equal(conditions['welltaut-external'], manifest.exports['./external'][mode].default);
  assert.equal(conditions.node, './dist/index.' + ext);
  assert.equal(conditions.default, './dist/browser.' + ext);
  assert.equal(conditions.browser, conditions.default);
  if (mode === 'import') assert.equal(conditions.module, './dist/browser.mjs');
  else assert.equal(conditions.module, undefined);
  const nodeBytes = await readFile(target('index.' + ext));
  assert.ok(isAscii(nodeBytes), 'Escape Unicode literals in the Node entry to keep source strings compact');
  const nodeSource = nodeBytes.toString('utf8');
  assert.doesNotMatch(nodeSource, /AGFzbQEAAAA/);
  assert.match(nodeSource, /welltaut-scalar\.wasm/);
  assert.match(nodeSource, /welltaut\.wasm/);
}
assert.equal(manifest.exports['./welltaut-scalar.wasm'].default, './dist/welltaut-scalar.wasm');
const scalarWasm = await WebAssembly.compile(scalarBinary);
assert.deepEqual(WebAssembly.Module.imports(scalarWasm), []);
await checkEntry('index');
await checkEntry('index', 'browser');
await checkEntry('index', 'external');
await checkEntry('adapter');

const wasm = full;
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
