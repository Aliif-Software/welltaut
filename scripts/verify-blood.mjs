import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, 'build/blood');
const pkg = join(out, 'packages');
const { version, tarballs } = JSON.parse(await readFile(join(pkg, 'manifest.json'), 'utf8'));
const wasm = await readFile(join(out, 'welltaut.wasm'));
const gzip = gzipSync(wasm, { level: 9 }).length;
console.log('WebAssembly', wasm.length, 'bytes raw,', gzip, 'bytes gzipped');
assert.ok(gzip < 384 * 1024, 'Standalone WASM exceeds 384 KiB gzip');
assert.equal(new Set(tarballs).size, 5);
const run = (bin, args) => execFileSync(bin, args, { cwd: root, stdio: 'inherit' });
const paths = [];
for (const file of tarballs) {
  assert.equal(basename(file), file);
  assert.ok(file.endsWith('-' + version + '.tgz'));
  const archive = join(pkg, file);
  run(join(root, 'node_modules/.bin/publint'), [archive, '--strict', '--level', 'warning']);
  run(join(root, 'node_modules/.bin/attw'), [archive, '--profile', 'strict']);
  paths.push(archive);
}
run(process.execPath, ['scripts/verify-pack.mjs', '--blood-consumer', ...paths]);
