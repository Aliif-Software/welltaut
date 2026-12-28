import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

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
delete pkg.publishConfig;
pkg.version = version;
pkg.exports['.'] = { workerd: { types: './dist/index.d.mts', default: './dist/worker.mjs' }, ...pkg.exports['.'] };
pkg.exports['./welltaut.wasm'] = './dist/welltaut.wasm';
await mkdir(dist, { recursive: true });
await Promise.all([
  copyFile(modulePath, join(dist, 'welltaut.wasm')),
  copyFile(join(root, 'LICENSE'), join(destination, 'LICENSE')),
  copyFile(join(root, 'bindings/typescript/README.md'), join(destination, 'README.md')),
  copyFile(join(root, 'bindings/typescript/CHANGELOG.md'), join(destination, 'CHANGELOG.md')),
  writeFile(join(destination, 'package.json'), JSON.stringify(pkg, null, 2) + '\n'),
]);

const workerModule = {
  name: 'static-wasm',
  setup(builder) {
    builder.onResolve({ filter: /^\.\/wasm$/ }, () => ({ path: 'welltaut', namespace: 'module' }));
    builder.onLoad({ filter: /.*/, namespace: 'module' }, () => ({
      contents: "import wasm from './welltaut.wasm'; export function loadModule(){return wasm}",
      resolveDir: dist,
    }));
    builder.onResolve({ filter: /^\.\/welltaut\.wasm$/ }, () => ({ path: './welltaut.wasm', external: true }));
  },
};
const forbidden =
  /^packages\/core\/src\/(?:graph\/|parser\/|evaluator\/|core\/(?:engine|builtins|compiler|pattern-engine)\.ts)/;
async function emit(name, format, worker = false) {
  const entry = name === 'adapter' ? 'packages/core/src/adapter.ts' : 'bindings/typescript/public.ts';
  const outfile = join(dist, name + (format === 'esm' ? '.mjs' : '.js'));
  const { metafile } = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true,
    format,
    platform: 'neutral',
    target: 'es2022',
    outfile,
    metafile: true,
    ...(worker
      ? { plugins: [workerModule] }
      : { define: { WELLTAUT_WASM_BASE64: JSON.stringify(bytes.toString('base64')) } }),
  });
  const [output] = Object.values(metafile.outputs);
  for (const [path, { bytesInOutput }] of Object.entries(output.inputs)) {
    if (forbidden.test(path) && bytesInOutput)
      throw new Error('Reference code entered the Blood package through ' + path);
  }
  if (name !== 'adapter' && !output.inputs['bindings/typescript/engine.mts']?.bytesInOutput)
    throw new Error('Missing Blood engine');
}

await Promise.all([
  emit('index', 'esm'),
  emit('index', 'cjs'),
  emit('adapter', 'esm'),
  emit('adapter', 'cjs'),
  emit('worker', 'esm', true),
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
