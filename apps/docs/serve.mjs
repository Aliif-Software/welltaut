import { existsSync, watch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDocs } from './build.mjs';
import { pages, previous, root, sourceFiles } from './src/catalog.mjs';

const types = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.md': 'text/markdown',
};

const DOCS_ASSET_PATTERN = /\/(assets|source|examples|markdown|data)\//;

function staticFiles(directory, demo, options = {}) {
  const { assetsOnly = false } = options;
  return async (req, res, next) => {
    const url = URL.parse(req.url, 'http://localhost');
    if (!url) {
      res.writeHead(400);
      res.end('Invalid address');
      return;
    }
    const path = url.pathname.replace(/\/+$/, '');
    const docs = path === '/docs' || path.startsWith('/docs/');
    const isDocsAsset = docs && DOCS_ASSET_PATTERN.test(path);
    if (assetsOnly) {
      if (!isDocsAsset) return next();
    } else if (!docs && !demo) {
      return next();
    }
    const folder = docs ? directory : demo;
    const file =
      docs && !isDocsAsset
        ? path + '/index.html'
        : !path || path === '/playground'
          ? '/index.html'
          : /^\/(?:demo|ai-by-hand|demos(?:\/[a-z0-9-]+)*)$/i.test(path)
            ? path.toLowerCase() + '/index.html'
            : path;
    try {
      const bytes = await readFile(join(folder, file));
      const type = types[extname(file)] ?? 'text/plain';
      res.writeHead(200, {
        'Content-Type': type + (type.startsWith('text/') ? '; charset=utf-8' : ''),
        'Cache-Control': 'no-store',
      });
      res.end(bytes);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Page unavailable. Return to /docs.');
    }
  };
}

export function preview(directory, demo = directory) {
  return createServer(staticFiles(directory, demo));
}

export async function docsMiddleware() {
  const out = join(root, 'apps/docs/dist/react-dev');
  await buildDocs(out);
  return staticFiles(out, undefined, { assetsOnly: true });
}

// Re-read content on save. Serialize changes so overlapping saves cannot
// clear an asset directory while the previous build is writing to it.
function watchGuides(out, buildOptions) {
  const sources = new Set([...pages(), ...pages(previous)].map((page) => page.path));
  for (const file of sourceFiles) sources.add(file);
  let timer;
  let building = Promise.resolve();
  function changed() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      building = building.then(() => buildDocs(out, buildOptions)).catch((error) => console.error(error));
    }, 100);
  }
  const dirs = new Map();
  for (const file of sources) {
    const path = join(root, file);
    const dir = dirname(path);
    if (!dirs.has(dir)) dirs.set(dir, new Set());
    dirs.get(dir).add(basename(path));
  }
  for (const [dir, files] of dirs)
    watch(dir, (_, file) => {
      if (!file || files.has(file)) changed();
    });
  for (const dir of ['client', 'styles']) watch(join(root, 'apps/docs', dir), changed);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const siteDist = join(root, 'apps/site/dist');
  const out = join(root, 'apps/docs/dist');
  let buildOptions = {};
  if (existsSync(join(siteDist, 'index.html'))) {
    const { renderDocsRouteHtml } = await import('../../scripts/generate-demo-seo.mjs');
    const templateHtml = await readFile(join(siteDist, 'index.html'), 'utf8');
    buildOptions = {
      wrapPageHtml: (payload, fallbackHtml) => renderDocsRouteHtml(templateHtml, payload, fallbackHtml),
    };
  }
  await buildDocs(out, buildOptions);
  watchGuides(out, buildOptions);
  const port = Number(process.env.PORT || 4300);
  preview(out, siteDist).listen(port, '127.0.0.1', () => {
    console.log(`Reading guide at http://127.0.0.1:${port}/docs`);
  });
}
