import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = join(root, 'build/blood');
const destination = join(out, 'packages');
const core = join(out, 'core');
const { version } = JSON.parse(await readFile(join(core, 'package.json'), 'utf8'));
const names = ['core', 'json-schema', 'angular', 'react', 'welltaut'];
const tarballs = [];
await mkdir(destination, { recursive: true });

// Reuse each adapter's distribution unchanged. Only the staged manifests
// target the new version, leaving the reference workspace self-contained.
async function stageAdapter(name) {
  const src = join(root, 'packages', name);
  const dir = join(out, name);
  const manifest = JSON.parse(await readFile(join(src, 'package.json'), 'utf8'));
  if (manifest.dependencies?.['@welltaut/core'] !== 'workspace:^')
    throw new Error('Unexpected Core dependency in ' + name);
  const referenceVersion = manifest.version;
  manifest.version = version;
  manifest.dependencies['@welltaut/core'] = '^' + version;
  delete manifest.scripts;
  delete manifest.devDependencies;
  manifest.publishConfig = { ...manifest.publishConfig, tag: 'blood' };
  await rm(dir, { force: true, recursive: true });
  await mkdir(dir);
  for (const file of manifest.files) {
    const source = file === 'CHANGELOG.md' ? core : src;
    if (file === 'README.md') {
      const readme = await readFile(join(source, file), 'utf8');
      // Keep links to the reference API while describing the staged dependency.
      await writeFile(join(dir, file), readme.replaceAll('^' + referenceVersion, '^' + version));
    } else {
      await cp(join(source, file), join(dir, file), { recursive: true });
    }
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
}

for (const name of names) {
  if (name !== 'core') await stageAdapter(name);
  const packed = execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', destination], {
    cwd: join(out, name),
    encoding: 'utf8',
  });
  const [archive] = JSON.parse(packed);
  if (archive.version !== version || !archive.files.every(({ path }) => !path.startsWith('src/')))
    throw new Error('Invalid package ' + name);
  tarballs.push(archive.filename);
  console.log(archive.filename, archive.size, 'bytes');
}
await writeFile(join(destination, 'manifest.json'), JSON.stringify({ version, tarballs }, null, 2) + '\n');
