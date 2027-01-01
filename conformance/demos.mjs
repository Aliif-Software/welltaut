import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { alias } from './consumer.config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const destination = join(root, 'build/blood/demos');
const run = promisify(execFile);
await mkdir(destination, { recursive: true });

// Preserve the application's source aliases, replacing only Core and its adapter.
async function angular() {
  const cwd = join(root, 'apps/angular/invoice-demo');
  const config = join(cwd, 'tsconfig.app.json');
  const paths = JSON.parse(await readFile(config, 'utf8')).compilerOptions.paths;
  const core = join(root, 'build/blood/core');
  for (const [name, [entry]] of Object.entries(paths)) paths[name] = [join(cwd, entry)];
  paths['@welltaut/core'] = [core];
  paths['@welltaut/core/package.json'] = [join(core, 'package.json')];
  paths['@welltaut/core/adapter'] = [join(core, 'dist/adapter')];
  const file = join(destination, 'tsconfig.angular.json');
  await writeFile(file, JSON.stringify({ extends: config, compilerOptions: { paths } }, null, 2));
  const out = join(destination, 'angular');
  const { stdout, stderr } = await run(
    join(cwd, 'node_modules/.bin/ng'),
    [
      'build',
      '--configuration',
      'production',
      '--ts-config',
      relative(cwd, file),
      '--output-path',
      relative(cwd, out),
      '--no-progress',
    ],
    { cwd, env: { ...process.env, NG_CLI_ANALYTICS: 'false', NG_BUILD_MAX_WORKERS: '3' } },
  );
  console.log(stdout, stderr);
  return join(out, 'browser');
}
async function viteApp(appDir, outName) {
  const cwd = join(root, appDir);
  const require = createRequire(join(cwd, 'package.json'));
  const { build, loadConfigFromFile } = await import(pathToFileURL(require.resolve('vite')));
  const { config } = await loadConfigFromFile(
    { command: 'build', mode: 'production' },
    join(cwd, 'vite.config.ts'),
    cwd,
  );
  const out = join(destination, outName);
  // The explicit alias bypasses Vite's browser condition.
  const core = join(root, 'build/blood/core');
  const manifest = JSON.parse(await readFile(join(core, 'package.json'), 'utf8'));
  const browserAliases = alias.map((entry) =>
    entry.find.test?.('@welltaut/core') ? { ...entry, replacement: join(core, manifest.module) } : entry,
  );
  await build({
    ...config,
    configFile: false,
    root: cwd,
    resolve: { ...config.resolve, alias: browserAliases },
    build: { ...config.build, outDir: out, emptyOutDir: true },
  });
  return out;
}
async function verify(name, directory, withSeo = false) {
  const files = await readdir(directory, { recursive: true });
  let modules = 0;
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const text = await readFile(join(directory, file), 'utf8');
    // Only count the compressed full module. Scalar and pattern modules
    // have separate payloads and can be tree-shaken independently.
    modules += text.match(/KLUv\/[A-Za-z0-9+/]{32}/g)?.length ?? 0;
  }
  assert.equal(modules, 1, name + ' must ship exactly one embedded WebAssembly module');
  if (withSeo) {
    await run(process.execPath, [join(root, 'scripts/generate-demo-seo.mjs'), '--out', directory]);
    console.log(name, 'app uses the built Blood runtime and static guides.');
  } else {
    console.log(name, 'app uses the built Blood runtime.');
  }
}

const results = await Promise.allSettled([
  angular().then((out) => verify('Angular', out)),
  viteApp('apps/react/invoice-demo', 'react').then((out) => verify('React', out)),
  viteApp('apps/site', 'site').then((out) => verify('Site', out, true)),
]);
for (const result of results)
  if (result.status === 'rejected') {
    console.error(result.reason.stderr ?? result.reason);
    process.exitCode = 1;
  }
