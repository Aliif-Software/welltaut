import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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

await rm(sdk, { force: true, recursive: true });
await mkdir(sdk, { recursive: true });
for (const name of ['welltaut.wasm', 'welltaut.native', 'welltaut.h']) await copy(out, name);
for (const name of tarballs) await copy(out, 'packages/' + name, 'npm/' + name);
await copy(root, 'LICENSE');
await copy(root, 'bindings/SDK.md', 'README.md');
await copy(root, 'docs/BLOOD-ABI.md');
await copy(root, 'examples/blood/commands');
await copy(root, 'examples/blood/invoice.json');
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

run('dotnet', [
  'pack',
  'bindings/dotnet/WellTaut.Blood.csproj',
  '-c',
  'Release',
  '--disable-build-servers',
  '--artifacts-path',
  join(out, 'managed'),
  '-o',
  join(sdk, 'nuget'),
  '-p:NuGetAudit=false',
  '-p:PackageVersion=' + version,
  '-v:q',
]);

const metadata = { version, abi: 1, snapshot: 2, platform: process.platform, architecture: process.arch };
await writeFile(join(sdk, 'manifest.json'), JSON.stringify(metadata, null, 2) + '\n');
const checksums = [];
for (const entry of await readdir(sdk, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const name = join(entry.parentPath, entry.name).slice(sdk.length + 1);
  const digest = createHash('sha256')
    .update(await readFile(join(sdk, name)))
    .digest('hex');
  checksums.push(digest + '  ' + name);
}
await writeFile(join(sdk, 'SHA256SUMS'), checksums.sort().join('\n') + '\n');
const archive = 'welltaut-blood-' + version + '-' + process.platform + '-' + process.arch + '.tar.gz';
execFileSync('tar', ['-czf', archive, 'sdk'], { cwd: out, env: { ...process.env, COPYFILE_DISABLE: '1' } });
console.log('Packed', checksums.length, 'SDK files into', join(out, archive));
