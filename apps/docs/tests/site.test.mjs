import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { JSDOM } from 'jsdom';

import { buildDocs } from '../build.mjs';
import { findResults, searchIndex } from '../client/search.mjs';
import { basePath, current, pagePath, pages, previous, root, site } from '../src/catalog.mjs';
import { languages, readExample } from '../src/examples.mjs';
import { parsePage } from '../src/markdown.mjs';

const out = mkdtempSync(join(tmpdir(), 'welltaut site '));
const read = (path) => readFileSync(join(out, path), 'utf8');
const documentAt = (path) => new JSDOM(read(path + '/index.html'), { url: site + path }).window.document;
let routes;
before(async () => {
  routes = await buildDocs(out);
});
after(() => rmSync(out, { recursive: true, force: true }));

test('every edition is readable without scripts, has working links and declares one canonical address', () => {
  const anchors = new Map();
  const links = [];
  for (const edition of ['', current, previous]) {
    const catalog = pages(edition);
    const base = basePath(edition);
    assert.equal(new Set(catalog.map((page) => page.slug)).size, catalog.length);
    for (const { slug, label } of catalog) {
      const route = pagePath(base, slug);
      const document = documentAt(route);
      assert.equal(document.querySelectorAll('h1').length, 1, route);
      assert.equal(document.querySelector('#chapters [aria-current="page"]').textContent.trim(), label);
      assert.equal(
        document.querySelector('link[rel="canonical"]').href,
        site + pagePath(edition === previous ? base : '/docs', slug),
      );
      const markdown = read(base + '/markdown/' + slug + '.md');
      assert.ok(markdown.startsWith('# '));
      assert.doesNotMatch(markdown, /^\x60{3}(invoice|programs|setup)\b/m, route);
      // Downloaded guides are readable outside the site. Links retain the selected edition.
      for (const [, href] of markdown.matchAll(/\]\(([^)\s]+)\)/g)) {
        const link = new URL(href);
        if (link.origin === site) links.push([route + '.md', link.pathname, link.hash.slice(1)]);
      }
      const ids = [...document.querySelectorAll('[id]')].map((el) => el.id);
      assert.equal(ids.length, new Set(ids).size, route + ' duplicate ID');
      anchors.set(route, new Set(ids));
      for (const el of document.querySelectorAll('[href],[src]')) {
        const link = new URL(el.getAttribute('href') ?? el.getAttribute('src'), site + route);
        if (link.origin === site) links.push([route, link.pathname, link.hash.slice(1)]);
      }
      for (const record of JSON.parse(read(document.documentElement.dataset.index))) {
        if (record.slug === slug && record.anchor)
          assert.ok(ids.includes(record.anchor), route + ' search anchor ' + record.anchor);
      }
      document.defaultView.close();
    }
    assert.equal(read(base + '/overview/index.html'), read(base + '/index.html'));
  }
  for (const archived of pages(previous)) {
    const route = pagePath('/docs', archived.slug);
    for (const { id } of parsePage(archived).headings) {
      assert.ok(anchors.get(route).has(id), route + ' lost the old bookmark #' + id);
    }
  }
  assert.equal(routes.length, pages().length + pages(previous).length);
  for (const [from, to, hash] of links) {
    if (['/', '/demo', '/playground', '/llms.txt', '/llms-full.txt'].includes(to)) continue;
    if (anchors.has(to)) {
      if (hash) assert.ok(anchors.get(to).has(hash), `${from} links to unknown ${to}#${hash}`);
    } else assert.ok(existsSync(join(out, to)), `${from} links to missing ${to}`);
  }
});

test('the landing page, download and raw Markdown use the published invoice programs', () => {
  const document = documentAt('/docs');
  const markdown = read('/docs/markdown/overview.md');
  for (const language of languages) {
    const { file, id, program } = readExample(root, language);
    assert.equal(document.querySelector(`[data-panel="${id}"] pre code`).textContent, program.trimEnd());
    assert.equal(read('/docs/examples/' + file), program);
    assert.ok(markdown.includes(program));
  }
  const rows = JSON.parse(document.querySelector('.invoice').dataset.rows);
  assert.deepEqual(
    rows.map((row) => row.total),
    Array.from({ length: 12 }, (_, i) => (((i + 1) * 1249) / 100).toFixed(2)),
  );
  for (const { href } of rows) assert.match(href, /^\/playground#pg=/);
  document.defaultView.close();
});

test('task guides publish the exact programs shown in the tabs', () => {
  const tasks = [];
  for (const { programs, slug } of pages().map(parsePage)) {
    if (!programs.length) continue;
    tasks.push(slug);
    const document = documentAt('/docs/' + slug);
    const markdown = read('/docs/markdown/' + slug + '.md');
    for (const { file, program, id } of programs) {
      const panel = document.querySelector('[data-panel="' + id + '"]');
      const href = panel.querySelector('a[download]').getAttribute('href');
      assert.equal(href, '/docs/examples/' + slug + '/' + file);
      assert.equal(read(href), program);
      assert.ok(markdown.includes(program));
      assert.equal(panel.querySelector('code').textContent, program.trimEnd());
    }
    document.defaultView.close();
  }
  assert.deepEqual(tasks, ['transactions', 'validation', 'collections', 'state', 'extensions']);
});

test('search respects API punctuation, exact errors, version boundaries and empty queries', () => {
  const document = documentAt('/docs');
  const index = searchIndex(JSON.parse(read(document.documentElement.dataset.index)));
  for (const [input, slug, anchor] of [
    ['set_value', 'python-api', 'set-value'],
    ['wt_engine_set', 'c-api', 'wt-engine-set'],
    ['.NET', 'dotnet', ''],
    ['c#', 'dotnet', ''],
    ['Python', 'python', ''],
    ['SUM', 'functions', 'sum-count-avg'],
    ['ROUND', 'functions', 'round'],
    ['WT_READONLY_COMPUTED_FIELD', 'errors', 'wt-readonly-computed-field'],
    ['validate_async', 'python-api', 'validate-async'],
    ['EVAL_TYPE_MISMATCH', 'errors', 'eval-type-mismatch'],
    ['GetCell', 'dotnet-api', 'getcell'],
    ['with_preview', 'python-api', 'with-preview'],
    ['install', 'getting-started', 'install'],
    ['dotnet', 'dotnet', ''],
    ['withPreview', 'engine', 'withpreview'],
    ['WithPreview', 'dotnet-api', 'withpreview'],
    ['moveItemByKey', 'engine', 'moveitembykey'],
  ]) {
    const best = findResults(index, input)[0];
    assert.equal(best.slug, slug, input);
    assert.equal(best.anchor, anchor, input);
  }
  const rowCommand = findResults(index, 'wt_command_remove_key').find((item) => item.slug === 'collections');
  assert.equal(rowCommand.language, 'c');
  assert.deepEqual(findResults(index, 'nonsensicalQueryNeverMatches'), []);
  assert.equal(findResults(index, '')[0].slug, 'overview');
  assert.equal(findResults(index, '[.*?]')[0], undefined);
  const archive = documentAt('/docs/' + previous);
  const old = searchIndex(JSON.parse(read(archive.documentElement.dataset.index)));
  assert.equal(findResults(old, 'WtRuntime').length, 0);
  document.defaultView.close();
  archive.defaultView.close();
});

test('duplicate section titles cannot silently steal a deep link', () => {
  assert.throws(() => parsePage({ slug: 'fields', source: '# Fields\n\n## Read\n\n## Read\n' }), /duplicate anchor/);
});
