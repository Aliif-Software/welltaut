import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const angular = join(root, 'apps/angular/invoice-demo');
const binary = join(angular, 'node_modules/.bin/cypress');
const types = {
  '.js': 'text/javascript',
  '.html': 'text/html',
  '.css': 'text/css',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.md': 'text/markdown',
};
async function run(app, folder, project) {
  const base = join(root, 'build/blood/demos', folder);
  const assets = new Set(await readdir(base, { recursive: true }));
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname.slice(1);
    const page = path.replace(/\/$/, '') + '/index.html';
    const asset = assets.has(page) ? page : assets.has(path) ? path : 'index.html';
    try {
      const contents = await readFile(join(base, asset));
      res.setHeader('Content-Type', types[extname(asset)] ?? 'application/octet-stream');
      res.end(contents);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    console.log('Testing', app, 'at', url);
    const cypress = spawn(binary, ['run', '--headless', '--config', 'baseUrl=' + url], {
      cwd: project,
      stdio: 'inherit',
      env: { ...process.env, CYPRESS_CRASH_REPORTS: '0' },
    });
    const [code] = await once(cypress, 'exit');
    if (code !== 0) process.exitCode = 1;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
const selected = process.argv.slice(2);
if (!selected.length || selected.includes('angular')) await run('Angular', 'angular/browser', angular);
if (!selected.length || selected.includes('site') || selected.includes('react'))
  await run('Site', 'site', join(root, 'conformance/browser'));
