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
for (const name of ['welltaut.wasm', 'welltaut.native', 'welltaut.h']) await copy(out, name);
for (const name of tarballs) await copy(out, 'packages/' + name, 'npm/' + name);
await copy(root, 'LICENSE');
await copy(root, 'bindings/SDK.md', 'README.md');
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
const moduleDir = 'src/welltaut_blood';
for (const name of ['pyproject.toml', 'README.md']) await copy(root, 'bindings/python/' + name);
for (const name of await readdir(join(root, 'bindings/python', moduleDir))) {
  if (name.endsWith('.py') || name === 'py.typed') await copy(root, 'bindings/python/' + moduleDir + '/' + name);
}
await cp(join(sdk, 'bindings/python'), python, { recursive: true });
await cp(join(sdk, 'welltaut.wasm'), join(python, moduleDir, 'welltaut.wasm'));
run('uv', ['build', '--wheel', '--offline', '--no-cache', python]);
const wheel = 'welltaut_blood-' + version + '-py3-none-any.whl';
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
run('python3', ['scripts/blood-native.py', out, '--collect', native]);
const { rid, cpu, source } = JSON.parse(await readFile(join(out, 'native.json'), 'utf8'));
const runtimes = (await readdir(native)).sort();
for (const target of runtimes) {
  if (target !== rid) await copy(native, target + '/welltaut.native', 'native/' + target + '/welltaut.native');
}
run('dotnet', [
  'pack',
  'bindings/dotnet/WellTaut.Blood.csproj',
  '-c',
  'Release',
  '--disable-build-servers',
  '-m:1',
  '--artifacts-path',
  managed,
  '-o',
  join(sdk, 'nuget'),
  '-p:NuGetAudit=false',
  // Use stable source paths and retain the commit recorded by the SDK. A
  // local build may have a filesystem remote or an unpublished branch.
  '-p:ContinuousIntegrationBuild=true',
  '-p:EnableSourceLink=false',
  '-p:PackageVersion=' + version,
  '-p:BloodNativeAssets=' + native,
  '-v:q',
]);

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
const archive = 'welltaut-blood-' + version + '-' + process.platform + '-' + process.arch + '.tar.gz';
run('python3', ['scripts/archive-blood-sdk.py', sdk, join(out, archive)]);
