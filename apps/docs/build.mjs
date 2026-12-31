import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { basePath, sourceFiles, current, pagePath, pages, previous, root } from './src/catalog.mjs';
import { languages, readExample } from './src/examples.mjs';
import { buildPagePayload, dataPath, renderFallbackBody, renderPage } from './src/layout.mjs';
import { parsePage, renderDownload } from './src/markdown.mjs';
import { preparePlayground } from './src/playground.mjs';

const directory = fileURLToPath(new URL('./', import.meta.url));
const require = createRequire(import.meta.url);

function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function asset(out, file, data) {
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 12);
  const [name, extension] = file.split('.');
  const href = `/docs/assets/${name}-${hash}.${extension}`;
  write(join(out, href), data);
  return href;
}

async function assets(out) {
  const { outputFiles } = await build({
    absWorkingDir: directory,
    entryPoints: ['client/main.mjs', 'client/theme.mjs', 'styles/docs.css'],
    outdir: 'dist',
    bundle: true,
    minify: true,
    write: false,
    external: ['/docs/assets/*'],
    target: 'es2022',
  });
  const names = Object.fromEntries(
    outputFiles.map((file) => [basename(file.path), asset(out, basename(file.path), file.contents)]),
  );
  const target = join(out, 'docs/assets');
  for (const [key, family] of [
    ['sans', 'source-sans-3'],
    ['mono', 'source-code-pro'],
  ]) {
    const path = dirname(require.resolve('@fontsource-variable/' + family + '/LICENSE'));
    copyFileSync(join(path, 'files', family + '-latin-wght-normal.woff2'), join(target, key + '.woff2'));
    copyFileSync(join(path, 'LICENSE'), join(target, key + '-license.txt'));
  }
  copyFileSync(join(root, 'apps/angular/invoice-demo/src/favicon.svg'), join(target, 'mark.svg'));
  return { js: names['main.js'], theme: names['theme.js'], css: names['docs.css'] };
}

export async function buildDocs(out = join(directory, 'dist'), options = {}) {
  const { wrapPageHtml } = options;
  const destination = join(out, 'docs');
  // Only the documentation subtree belongs to this builder, even on a demo build.
  rmSync(destination, { recursive: true, force: true });
  const scripts = await assets(out);
  const examples = languages.map((language) => readExample(root, language));

  const preview = pages(current).map(parsePage);
  const archive = pages(previous).map(parsePage);
  const rows = await preparePlayground(preview);
  const routes = [];
  for (const edition of ['', current, previous]) {
    const base = basePath(edition);
    const archived = edition === previous;
    if (!archived) {
      for (const example of examples) write(join(out, base, 'examples', example.file), example.program);
      for (const file of sourceFiles) {
        const path = join(out, base, 'source', file);
        mkdirSync(dirname(path), { recursive: true });
        copyFileSync(join(root, file), path);
      }
    }
    const other = archived ? preview : archive;
    const list = archived ? archive : preview;
    const alternate = new Set(other.map((page) => page.slug));
    const index = asset(out, 'search.json', JSON.stringify(list.flatMap((page) => page.records)));
    for (const page of list) {
      const ctx = { page, pages: list, base, edition, scripts: { ...scripts, index }, examples, rows, alternate };
      for (const { file, program } of page.programs) write(join(out, base, 'examples', page.slug, file), program);
      const payload = buildPagePayload(ctx);
      write(join(out, dataPath(base, page.slug)), JSON.stringify(payload));
      const path = pagePath(base, page.slug);
      const html = wrapPageHtml ? wrapPageHtml(payload, renderFallbackBody(payload, ctx)) : renderPage(ctx, payload);
      const save = (route) => write(join(out, route, 'index.html'), html);
      save(path);
      write(join(out, base, 'markdown', page.slug + '.md'), renderDownload(ctx).trimEnd() + '\n');
      if (page.slug === 'overview') save(base + '/overview');
      if (edition !== current) routes.push(path);
    }
  }
  console.log('Generated ' + preview.length + ' SDK pages and ' + archive.length + ' archived pages in ' + destination);
  return routes;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDocs();
}
