import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, 'build/blood');
const sdk = join(out, 'sdk');
const { version, tarballs } = JSON.parse(await readFile(join(out, 'packages/manifest.json'), 'utf8'));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: root, stdio: 'inherit' });
async function copy(from, file, destination = file) {
  await cp(join(from, file), join(sdk, destination), { recursive: true });
}

// A cached MSBuild output can retain an earlier commit or absolute PDB
// path even after the pack flags change. Only clear the SDK's build outputs.
const managed = join(out, 'managed');
const python = join(out, 'python');
await Promise.all([sdk, managed, python].map((path) => rm(path, { force: true, recursive: true })));
await mkdir(sdk, { recursive: true });
await copy(out, 'welltaut.wasm');
for (const name of tarballs) await copy(out, 'packages/' + name, 'npm/' + name);
await copy(root, 'LICENSE');
// The guide moves from bindings/ to the root of the archive.
const guide = await readFile(join(root, 'bindings/SDK.md'), 'utf8');
await writeFile(join(sdk, 'README.md'), guide.replaceAll('](../', ']('));
await copy(root, 'bindings/typescript/README.md');
await copy(root, 'docs/BLOOD-ABI.md');
await copy(root, 'examples/blood/commands');
await copy(root, 'examples/blood/invoice.json');
await copy(root, 'examples/blood/extensions.json');
await copy(root, 'examples/blood/extensions.py');
await copy(root, 'LICENSE', 'bindings/python/LICENSE');
for (const name of await readdir(join(root, 'bindings/c'))) {
  if (/\.(?:c|h|md)$/.test(name)) await copy(root, 'bindings/c/' + name);
}

// Keep the source example importable with just Wasmtime. The wheel additionally
// embeds the same module, so an installed application needs no filesystem path.
const moduleDir = 'src/welltaut';
for (const name of ['pyproject.toml', 'README.md']) await copy(root, 'bindings/python/' + name);
for (const name of await readdir(join(root, 'bindings/python', moduleDir))) {
  if (name.endsWith('.py') || name === 'py.typed') await copy(root, 'bindings/python/' + moduleDir + '/' + name);
}
await cp(join(sdk, 'bindings/python'), python, { recursive: true });
await cp(join(sdk, 'welltaut.wasm'), join(python, moduleDir, 'welltaut.wasm'));
run('uv', ['build', '--wheel', '--offline', '--no-cache', python]);
const wheel = 'welltaut-' + version + '-py3-none-any.whl';
await copy(python, 'dist/' + wheel, 'python/' + wheel);
await copy(root, 'examples/blood/wasmtime_host.py');
await copy(root, 'examples/blood/requirements.txt');
for (const folder of ['bindings/dotnet', 'examples/blood']) {
  for (const name of await readdir(join(root, folder))) {
    if (/\.(?:csproj|cs|c|md)$/.test(name)) await copy(root, folder + '/' + name);
  }
}

// Keep the standalone transport independent of the npm distribution. Emit
// its declaration closure from the same entry that produces the JS module.
await build({
  absWorkingDir: root,
  entryPoints: ['bindings/typescript/calculate.mts', 'examples/blood/invoice.mjs', 'examples/blood/session.mjs'],
  bundle: true,
  splitting: true,
  chunkNames: 'bindings/typescript/chunk-[hash]',
  platform: 'node',
  target: 'es2022',
  format: 'esm',
  outExtension: { '.js': '.mjs' },
  outbase: root,
  outdir: sdk,
});
run('packages/core/node_modules/.bin/tsc', [
  '--ignoreConfig',
  '--strict',
  '--target',
  'es2022',
  '--module',
  'nodenext',
  '--allowImportingTsExtensions',
  '--rootDir',
  '.',
  '--declaration',
  '--emitDeclarationOnly',
  '--outDir',
  sdk,
  'bindings/typescript/calculate.mts',
]);

const native = join(managed, 'native');
// On CI, use the exact six inspected builds in both the SDK and NuGet.
// In particular the Linux host must come from the glibc baseline builder.
const matrix = process.env.WT_NATIVE_MATRIX;
const inputs = matrix ? [matrix, '--matrix'] : [out];
run('python3', ['-B', 'scripts/blood-native.py', ...inputs, '--collect', native, '--nuget', join(sdk, 'nuget')]);
const { rid } = JSON.parse(await readFile(join(out, 'native.json'), 'utf8'));
const { cpu, source } = JSON.parse(await readFile(join(matrix ? join(matrix, rid) : out, 'native.json'), 'utf8'));
await copy(matrix ? join(matrix, rid) : out, 'welltaut.h');
const runtimes = (await readdir(native)).sort();
for (const target of runtimes) {
  const file = target + '/welltaut.native';
  await copy(native, file, target === rid ? 'welltaut.native' : 'native/' + file);
}
const metadata = {
  version,
  abi: 1,
  snapshot: 2,
  rid,
  runtimes,
  cpu,
  source,
  platform: process.platform,
  architecture: process.arch,
};
await writeFile(join(sdk, 'manifest.json'), JSON.stringify(metadata, null, 2) + '\n');
const archive = 'welltaut-sdk-' + version + '-' + process.platform + '-' + process.arch + '.tar.gz';
run('python3', ['-B', 'scripts/archive-blood-sdk.py', sdk, join(out, archive)]);
