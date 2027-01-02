import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { browserPayload } from './blood-browser.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = resolve(root, 'build/blood');
const destination = join(out, 'core');
const dist = join(destination, 'dist');
const core = join(root, 'packages/core');
const modulePath = join(out, 'welltaut.wasm');
const bytes = await readFile(modulePath);
const scalarPath = join(out, 'welltaut-scalar.wasm');
const scalarBytes = await readFile(scalarPath);
const patternBytes = await readFile(join(out, 'welltaut-pattern.wasm'));
if (WebAssembly.Module.imports(await WebAssembly.compile(patternBytes)).length)
  throw new Error('The pattern module must load without host imports');
const payload = browserPayload(bytes);
const wasm = await WebAssembly.compile(bytes);
const scalarWasm = await WebAssembly.compile(scalarBytes);
if (WebAssembly.Module.imports(wasm).length) throw new Error('The core must load without host imports');
if (WebAssembly.Module.imports(scalarWasm).length) throw new Error('The scalar core must load without host imports');
const source = await readFile(join(root, 'core/package.blood'), 'utf8');
const version = source.match(/^\s*version: "([^"]+)"/m)?.[1];
if (!version) throw new Error('Missing version in core/package.blood');
const pkg = JSON.parse(await readFile(join(core, 'package.json'), 'utf8'));
delete pkg.scripts;
delete pkg.devDependencies;
pkg.publishConfig = { ...pkg.publishConfig, tag: 'blood' };
pkg.version = version;
// Direct Node consumers read the adjacent asset on first use. Bundlers
// that request the module or browser condition get the portable build,
// including SSR bundlers that would otherwise move the JS without its WASM.
pkg.module = 'dist/browser.mjs';
pkg.exports['./external'] = {};
pkg.exports['./lazy'] = {};
for (const [mode, ext] of [
  ['import', 'mjs'],
  ['require', 'js'],
]) {
  const entry = pkg.exports['.'][mode];
  const external = './dist/external.' + ext;
  pkg.exports['./external'][mode] = {
    types: './dist/external.d.' + (mode === 'import' ? 'mts' : 'ts'),
    default: external,
  };
  pkg.exports['./lazy'][mode] = {
    types: './dist/lazy.d.' + (mode === 'import' ? 'mts' : 'ts'),
    default: './dist/lazy.' + ext,
  };
  const portable = './dist/browser.' + ext;
  pkg.exports['.'][mode] = {
    types: entry.types,
    'welltaut-external': external,
    browser: portable,
    ...(mode === 'import' && { module: portable }),
    node: entry.default,
    default: portable,
  };
}
pkg.exports['.'] = { workerd: { types: './dist/index.d.mts', default: './dist/worker.mjs' }, ...pkg.exports['.'] };
pkg.exports['./welltaut.wasm'] = { types: './dist/wasm-exports.d.ts', default: './dist/welltaut.wasm' };
pkg.exports['./welltaut-scalar.wasm'] = {
  types: './dist/wasm-scalar-exports.d.ts',
  default: './dist/welltaut-scalar.wasm',
};
pkg.typesVersions['*']['welltaut-scalar.wasm'] = ['dist/wasm-scalar-exports.d.ts'];
pkg.typesVersions['*'].lazy = ['dist/lazy.d.ts'];
pkg.typesVersions['*'].external = ['dist/external.d.ts'];
pkg.typesVersions['*']['welltaut.wasm'] = ['dist/wasm-exports.d.ts'];
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await Promise.all([
  copyFile(modulePath, join(dist, 'welltaut.wasm')),
  copyFile(join(out, 'welltaut-scalar.wasm'), join(dist, 'welltaut-scalar.wasm')),
  copyFile(join(root, 'bindings/typescript/wasm-scalar-exports.d.mts'), join(dist, 'wasm-scalar-exports.d.ts')),
  copyFile(join(root, 'bindings/typescript/wasm-exports.d.mts'), join(dist, 'wasm-exports.d.ts')),
  writeFile(
    join(destination, 'LICENSE'),
    (await readFile(join(root, 'LICENSE'), 'utf8')) +
      '\nBundled browser decoder (fzstd)\n\n' +
      (await readFile(join(root, 'node_modules/fzstd/LICENSE'), 'utf8')),
  ),
  writeFile(
    join(dist, 'external.d.ts'),
    "export * from './index.js';\nexport declare function installWasm(module: WebAssembly.Module): void;\nexport declare function preloadWasm(url: string): Promise<void>;\n",
  ),
  writeFile(
    join(dist, 'lazy.d.ts'),
    "export * from './external.js';\nexport declare function preloadEngine(): Promise<void>;\n",
  ),
  copyFile(join(root, 'bindings/typescript/README.md'), join(destination, 'README.md')),
  copyFile(join(root, 'bindings/typescript/CHANGELOG.md'), join(destination, 'CHANGELOG.md')),
  writeFile(join(destination, 'package.json'), JSON.stringify(pkg, null, 2) + '\n'),
]);

// Earlier groups own shared dependencies. Keep the module bytes and engine
// classes out of small helpers even when consumers re-bundle our ESM entry.
const { rolldown } = createRequire(join(core, 'package.json'))('rolldown');
const groups = [
  ['adapter-internal', /[/\\]adapter-internal\.ts$/],
  ['constants', /[/\\]constants\.ts$/],
  ['decimal', /[/\\]precision[/\\](decimal-input|numeric-draft)\.ts$/],
  ['language', /[/\\]schema-transform\.ts$/],
  ['helpers', /[/\\]bindings[/\\]typescript[/\\](errors|immutable|request|wasm-instance)\.mts$/],
  ['structured', /[/\\]bindings[/\\]typescript[/\\]structured\.ts$/],
  ['history', /[/\\]core[/\\]history\.ts$/],
  ['extras', /[/\\]src[/\\](core|validation|schema|precision|parser|graph)[/\\]/],
  ['engine', /[/\\]bindings[/\\]typescript[/\\]engine\.mts$/],
  ['validation', /[/\\]bindings[/\\]typescript[/\\](validation-client\.ts|validation\.mts)$/],
  ['async-validation', /[/\\]async-validation\.mts$/],
  ['standalone', /[/\\]bindings[/\\]typescript[/\\](standalone\.mts|wasm-decode\.ts)$/],
  ['matcher', /[/\\]bindings[/\\]typescript[/\\]browser-pattern\.ts$/],
  ['payload', /[/\\]bindings[/\\]typescript[/\\]wasm\.ts$/],
  ['external-runtime', /[/\\]bindings[/\\]typescript[/\\]runtime-external\.ts$/],
  ['wasm', /[/\\]bindings[/\\]typescript[/\\]runtime\.ts$/],
];

function nodeModule(format) {
  // Avoid asset URL rewriting in Vite's simulated browser environment.
  const directory = format === 'esm' ? 'import.meta.dirname' : '__dirname';
  return {
    name: 'node-wasm',
    resolveId(id) {
      if (id === './wasm') return '\0node-wasm';
      if (id === './wasm-scalar') return '\0node-scalar-wasm';
    },
    load(id) {
      if (id === '\0node-wasm')
        return `export function loadModule() { return new WebAssembly.Module(process.getBuiltinModule('node:fs').readFileSync(${directory} + '/welltaut.wasm')); }`;
      if (id === '\0node-scalar-wasm')
        return `export function loadScalarModule() { return new WebAssembly.Module(process.getBuiltinModule('node:fs').readFileSync(${directory} + '/welltaut-scalar.wasm')); }`;
    },
  };
}

// Both ESM entries share the same client chunks. Give the external entry
// its own runtime closure so installing a module never affects other imports.
const externalEntry = join(root, 'bindings/typescript/external.ts');
const externalRuntime = join(root, 'bindings/typescript/runtime-external.ts');
const externalModule = {
  name: 'external-wasm',
  resolveId(id, importer) {
    if (importer === externalEntry && id === './runtime') return externalRuntime;
    if (importer === externalRuntime && id === './wasm') return join(root, 'bindings/typescript/wasm-external.ts');
  },
  load(id) {
    if (id === externalRuntime) return readFile(join(root, 'bindings/typescript/runtime.ts'), 'utf8');
  },
};
const workerModule = {
  name: 'static-wasm',
  resolveId(id) {
    if (id === './wasm') return '\0worker-wasm';
    if (id === './wasm-scalar') return '\0no-scalar';
    if (id === './welltaut.wasm') return { id, external: true };
  },
  load(id) {
    if (id === '\0no-scalar') return 'export function loadScalarModule() {}';
    if (id === '\0worker-wasm') return "import wasm from './welltaut.wasm'; export function loadModule(){return wasm}";
  },
};
// History shares snapshot readers in engine-state-io. Exclude the compiler,
// evaluator, transaction machinery and pattern implementation.
// The public TransactionCoordinator and snapshot helpers are shared SDK exports.
// Check rendered symbols so an engine import through these modules still fails.
const sharedTransactionExports = new Map([
  ['transaction.ts', new Set(['TransactionCoordinator'])],
  ['transaction-frame.ts', new Set(['mergeUndoMap', 'ABSENT_ENTRY', 'mergeUndoSet'])],
  [
    'transaction-values.ts',
    new Set([
      'setOwnProperty',
      'cloneValue',
      'ownArrayIndices',
      'isLargeSparseArray',
      'markPairSeen',
      'nodeEquals',
      'cloneNode',
      'valuesEqual',
      'EMPTY_RECORD',
      'snapshotValue',
      'evalErrorsEqual',
      'observeThenable',
      'freezeDetachedError',
      'emptyChangeSet',
      'EMPTY_PATHS',
      'cloneEvalError',
    ]),
  ],
]);
const forbidden =
  /^packages\/core\/src\/(?:graph\/|parser\/|core\/(?:engine(?:-commands|-compiler|-evaluation|-precision|-schema|-transactions)?|hidden-resets|visibility-runtime|collection-runtime|transaction(?:-frame|-session|-values)?|builtins|numeric-builtins|pattern-engine|pattern-machine|pattern-parser)\.ts)/;
// The shared transition runner creates its own validation instance for the engine-only overload.
const transitionValidation = {
  name: 'transition-validation',
  resolveId(id, importer) {
    if (id === './wt-validation' && importer === join(core, 'src/validation/engine-transitions.ts')) {
      return join(root, 'bindings/typescript/validation-client.ts');
    }
  },
};
async function emit(name, format) {
  const worker = name === 'worker';
  const node = name === 'index';
  const external = name === 'external';
  const browserEsm = name === 'browser' && format === 'esm';
  const entry =
    name === 'adapter'
      ? 'packages/core/src/adapter.ts'
      : external
        ? externalEntry
        : name === 'browser'
          ? 'bindings/typescript/browser.ts'
          : 'bindings/typescript/public.ts';
  const bundle = await rolldown({
    cwd: root,
    input: browserEsm
      ? { browser: entry, external: externalEntry, embedded: 'bindings/typescript/wasm.ts' }
      : { [name]: entry },
    // Match the published sideEffects flag. Otherwise a re-export in the
    // client barrel produces a spurious bare import of the validation chunk.
    treeshake: { moduleSideEffects: false },
    platform: node ? 'node' : 'neutral',
    plugins: [
      transitionValidation,
      node ? nodeModule(format) : worker ? workerModule : external || browserEsm ? externalModule : null,
    ],
    transform: {
      target: 'es2022',
      define: {
        ...(name === 'browser' && payload.define),
        ...((name === 'browser' || external) && {
          WELLTAUT_SCALAR_HEX: JSON.stringify(scalarBytes.toString('hex')),
          WELLTAUT_PATTERN_BASE64: JSON.stringify(patternBytes.toString('base64')),
        }),
      },
    },
  });
  try {
    const ext = format === 'esm' ? '.mjs' : '.js';
    const split = (name === 'browser' || name === 'index') && format === 'esm';
    const { output } = await bundle.write({
      dir: dist,
      // Escape non-ASCII literals so V8 can keep the Node entry in a
      // one-byte string, including when a helper uses Unicode symbols.
      charset: node ? 'ascii' : 'utf8',
      minify: node || (external && format === 'cjs'),
      format,
      entryFileNames: '[name]' + ext,
      chunkFileNames: (node ? 'node-' : '') + '[name]' + ext,
      codeSplitting:
        name === 'browser' && split
          ? { groups: groups.map(([name, test], i) => ({ name, test, priority: groups.length - i })) }
          : split,
    });
    let engine = false;
    for (const item of output) {
      if (item.type !== 'chunk') continue;
      for (const [id, module] of Object.entries(item.modules)) {
        if (!module.renderedLength) continue;
        const path = relative(root, id).replaceAll('\\', '/');
        if (forbidden.test(path)) {
          const allowed = sharedTransactionExports.get(path.split('/').pop());
          if (!allowed || !module.renderedExports.length || module.renderedExports.some((key) => !allowed.has(key))) {
            throw new Error('Reference code entered the Blood package through ' + path);
          }
        }
        if (path === 'bindings/typescript/engine.mts') engine = true;
      }
    }
    if (name !== 'adapter' && !engine) throw new Error('Missing Blood engine');
  } finally {
    await bundle.close();
  }
}

// Keep the async boundary in the published wrapper, including for CJS.
// Both wrappers share the browser build's ESM payload and the matching
// external runtime, so adapters can use the welltaut-external condition.
async function emitLazy(format) {
  const ext = format === 'esm' ? '.mjs' : '.js';
  const bundle = await rolldown({
    cwd: root,
    input: 'bindings/typescript/lazy.ts',
    platform: 'neutral',
    plugins: [
      {
        name: 'lazy-entry',
        resolveId(id) {
          if (id === './external') return { id: './external' + ext, external: true };
          if (id === './wasm') return { id: './embedded.mjs', external: true };
        },
      },
    ],
  });
  try {
    await bundle.write({ file: join(dist, 'lazy' + ext), format });
  } finally {
    await bundle.close();
  }
}

await Promise.all([
  emitLazy('esm'),
  emitLazy('cjs'),
  emit('index', 'esm'),
  emit('index', 'cjs'),
  emit('browser', 'esm'),
  emit('browser', 'cjs'),
  emit('external', 'cjs'),
  emit('adapter', 'esm'),
  emit('adapter', 'cjs'),
  emit('worker', 'esm'),
]);
// Export the existing public declaration contract for source-compatible
// consumers. Only declarations are read from the TypeScript reference.
execFileSync(
  process.execPath,
  [
    join(core, 'node_modules/typescript/bin/tsc'),
    '--emitDeclarationOnly',
    '-p',
    join(core, 'tsconfig.build.json'),
    '--outDir',
    dist,
  ],
  { cwd: core, stdio: 'inherit' },
);
execFileSync(process.execPath, [join(root, 'scripts/emit-esm-types.mjs'), 'index', 'adapter', 'external', 'lazy'], {
  cwd: destination,
  stdio: 'inherit',
});
console.log('Built', pkg.name, version, 'in', destination);
