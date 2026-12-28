import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = resolve(root, 'build/blood');
const destination = join(out, 'core');
const dist = join(destination, 'dist');
const core = join(root, 'packages/core');
const modulePath = join(out, 'welltaut.wasm');
const bytes = await readFile(modulePath);
const wasm = await WebAssembly.compile(bytes);
if (WebAssembly.Module.imports(wasm).length) throw new Error('The core must load without host imports');
const source = await readFile(join(root, 'core/package.blood'), 'utf8');
const version = source.match(/^\s*version: "([^"]+)"/m)?.[1];
if (!version) throw new Error('Missing version in core/package.blood');
const pkg = JSON.parse(await readFile(join(core, 'package.json'), 'utf8'));
delete pkg.scripts;
delete pkg.devDependencies;
pkg.publishConfig = { ...pkg.publishConfig, tag: 'blood' };
pkg.version = version;
pkg.exports['.'] = { workerd: { types: './dist/index.d.mts', default: './dist/worker.mjs' }, ...pkg.exports['.'] };
pkg.exports['./welltaut.wasm'] = { types: './dist/wasm-exports.d.ts', default: './dist/welltaut.wasm' };
pkg.typesVersions['*']['welltaut.wasm'] = ['dist/wasm-exports.d.ts'];
await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });
await Promise.all([
  copyFile(modulePath, join(dist, 'welltaut.wasm')),
  copyFile(join(root, 'bindings/typescript/wasm-exports.d.mts'), join(dist, 'wasm-exports.d.ts')),
  copyFile(join(root, 'LICENSE'), join(destination, 'LICENSE')),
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
  ['helpers', /[/\\]bindings[/\\]typescript[/\\](errors|immutable|request)\.mts$/],
  ['structured', /[/\\]bindings[/\\]typescript[/\\]structured\.ts$/],
  ['history', /[/\\]core[/\\]history\.ts$/],
  ['extras', /[/\\]src[/\\](core|validation|schema|precision|parser|graph)[/\\]/],
  ['engine', /[/\\]bindings[/\\]typescript[/\\]engine\.mts$/],
  ['validation', /[/\\]bindings[/\\]typescript[/\\](validation-client\.ts|validation\.mts)$/],
  ['async-validation', /[/\\]async-validation\.mts$/],
  ['wasm', /[/\\]bindings[/\\]typescript[/\\]runtime\.ts$/],
];

const workerModule = {
  name: 'static-wasm',
  resolveId(id) {
    if (id === './wasm') return '\0worker-wasm';
    if (id === './welltaut.wasm') return { id, external: true };
  },
  load(id) {
    if (id === '\0worker-wasm') return "import wasm from './welltaut.wasm'; export function loadModule(){return wasm}";
  },
};
const forbidden =
  /^packages\/core\/src\/(?:graph\/|parser\/|evaluator\/|core\/(?:engine|builtins|compiler|pattern-engine)\.ts)/;
async function emit(name, format) {
  const worker = name === 'worker';
  const entry = name === 'adapter' ? 'packages/core/src/adapter.ts' : 'bindings/typescript/public.ts';
  const bundle = await rolldown({
    cwd: root,
    input: { [name]: entry },
    // Match the published sideEffects flag. Otherwise a re-export in the
    // client barrel produces a spurious bare import of the validation chunk.
    treeshake: { moduleSideEffects: false },
    platform: 'neutral',
    plugins: worker ? [workerModule] : [],
    transform: {
      target: 'es2022',
      define: worker ? {} : { WELLTAUT_WASM_BASE64: JSON.stringify(bytes.toString('base64')) },
    },
  });
  try {
    const ext = format === 'esm' ? '.mjs' : '.js';
    const split = name === 'index' && format === 'esm';
    const { output } = await bundle.write({
      dir: dist,
      format,
      entryFileNames: '[name]' + ext,
      chunkFileNames: '[name]' + ext,
      codeSplitting: split
        ? { groups: groups.map(([name, test], i) => ({ name, test, priority: groups.length - i })) }
        : false,
    });
    let engine = false;
    for (const item of output) {
      if (item.type !== 'chunk') continue;
      for (const [id, module] of Object.entries(item.modules)) {
        if (!module.renderedLength) continue;
        const path = relative(root, id).replaceAll('\\', '/');
        if (forbidden.test(path)) throw new Error('Reference code entered the Blood package through ' + path);
        if (path === 'bindings/typescript/engine.mts') engine = true;
      }
    }
    if (name !== 'adapter' && !engine) throw new Error('Missing Blood engine');
  } finally {
    await bundle.close();
  }
}

await Promise.all([
  emit('index', 'esm'),
  emit('index', 'cjs'),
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
execFileSync(process.execPath, [join(root, 'scripts/emit-esm-types.mjs'), 'index', 'adapter'], {
  cwd: destination,
  stdio: 'inherit',
});
console.log('Built', pkg.name, version, 'in', destination);
