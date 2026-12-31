import { existsSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import MarkdownIt from 'markdown-it';

import { plainMarkdown, renderBlock } from './blocks.mjs';
import { sourceFiles, pagePath, previous, repository, root, site } from './catalog.mjs';
import { languages } from './examples.mjs';
import { escape, icon } from './html.mjs';

const md = new MarkdownIt({ html: false });
const slugify = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
const label = (token) =>
  token.children
    .map((child) => (child.type === 'softbreak' || child.type === 'hardbreak' ? ' ' : child.content))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();

const REFERENCE_DESCRIPTIONS = {
  engine:
    'WtEngine API reference for schema compilation, dependency tracking, transactions, batch edits, explain(), snapshots, and history.',
  functions:
    'Reference for WellTaut built-in functions including math, exact decimals, text, dates, arrays, wildcards, and pattern matching.',
  'react-api':
    'React adapter API reference for WtForm, WtField, WtCollection, useWtEngine, useWtField, useWtHistory, and validation hooks.',
  types:
    'TypeScript type reference for WtField, WtSchema, ActionCommand, ChangeSet, EvaluationError, PrecisionMode, and engine options.',
  'json-schema':
    'Compile JSON Schema Draft 2020-12 documents into WellTaut rules, validation checks, and standalone instance checkers.',
  typescript:
    'Run the WellTaut rule engine in Node.js, browsers, and edge workers via WebAssembly using the @welltaut/core TypeScript API.',
  python:
    'Run the WellTaut WebAssembly engine in Python 3.11+ via Wasmtime with exact decimals, validation, visibility, and rollback.',
  dotnet:
    'Embed the native WellTaut library in .NET apps with trimming and NativeAOT support via the WellTaut NuGet package.',
  c: 'Embed the native WellTaut library in C11 and FFI hosts with welltaut.h and welltaut_extensions.h for rules and plugins.',
  'angular-api':
    'Angular 22 Signal Forms adapter API reference for provideWtForm, WtEngineService, WtFormService, WtHistoryService, and components.',
  compiler:
    'Reference for @welltaut/json-schema compiler exports, JsonSchemaCode, JsonSchemaIssue, CompiledJsonSchema, and annotations.',
  adapter:
    'Entry point reference for @welltaut/core/adapter helpers connecting framework adapters to WtValidation and EngineHistory.',
};

// Old links from the invoice demos used the section names of the npm guide.
const aliases = {
  overview: {
    'your-first-calculation': ['what-welltaut-is'],
    'run-the-invoice': ['packages'],
    'what-the-rule-reads': ['how-a-form-is-built'],
  },
  'getting-started': {
    'get-the-sdk': ['requirements'],
    install: ['install-the-core'],
    'check-the-result': ['define-a-schema', 'compile-and-mutate'],
  },
};

export function parsePage(page) {
  const tokens = md.parse(page.source, {});
  const headings = [];
  const ids = new Set();
  let description = '';
  let title;
  const records = [];
  const programs = [];
  let record;
  function begin(anchor, section) {
    record = { slug: page.slug, title, section, anchor, text: '' };
    records.push(record);
  }
  function addId(token, id) {
    if (!id || ids.has(id)) throw new Error(`${page.slug} has an empty or duplicate anchor "#${id}"`);
    ids.add(id);
    token.attrSet('id', id);
  }

  const methods = ['python-api', 'dotnet-api', 'c-api'].includes(page.slug);
  const indexRows = methods || ['errors', 'functions'].includes(page.slug);
  const tables = new Map();
  let section = '';
  let row;
  for (const [i, token] of tokens.entries()) {
    if (token.type === 'heading_open') {
      const text = label(tokens[i + 1]);
      section = text;
      token.meta = { aliases: aliases[page.slug]?.[slugify(text)] ?? [] };
      for (const id of token.meta.aliases) ids.add(id);
      if (token.tag === 'h1') {
        if (title) throw new Error('Multiple page titles in ' + page.path);
        title = text;
        begin('', '');
      } else {
        const id = slugify(text);
        addId(token, id);
        headings.push({ id, text, level: Number(token.tag.slice(1)) });
        tokens[i + 2].meta = { id, text };
        begin(id, text);
      }
    }
    if (token.type === 'table_open') {
      const index = (tables.get(section) ?? 0) + 1;
      tables.set(section, index);
      token.meta = { label: section + (index > 1 ? ' (' + index + ')' : ''), methods };
    }
    if (token.type === 'paragraph_open' && !description && i === 3) {
      token.attrSet('class', 'lead');
      description = label(tokens[i + 1]);
    }
    if (token.type === 'tr_open' && indexRows && tokens[i + 1].type === 'td_open') {
      const name = label(tokens[i + 2]);
      const symbol = methods ? name.split(/[<(]/)[0] : name;
      let id = slugify(symbol);
      if (methods && ids.has(id)) id = slugify(section + '-' + name);
      if (!ids.has(id)) {
        addId(token, id);
        row = record;
        begin(id, name);
        if (methods) record.text = section + ' ·';
      }
    }
    if (token.type === 'tr_close' && row) {
      record = row;
      row = undefined;
    }
    if (token.type === 'inline' && tokens[i - 1]?.type !== 'heading_open') {
      record.text += ' ' + label(token);
    }
    if (page.slug === 'engine' && token.type === 'fence' && token.content.includes('class WtEngine ')) {
      // The class is published as one code block in API.md. Index individual methods
      // so a link points at the signature instead of the top of a long listing.
      const lines = token.content.split('\n');
      const start = lines.findIndex((line) => line.startsWith('class WtEngine '));
      const end = lines.indexOf('}', start);
      const signatures = new Map();
      for (let n = start + 1; n < end; n++) {
        const method = lines[n].match(/^  (\w+)(?:<[^>]+>)?\(/)?.[1];
        if (!method) continue;
        const anchor = slugify(method);
        if (!ids.has(anchor)) {
          ids.add(anchor);
          signatures.set(n, anchor);
          records.push({
            slug: page.slug,
            title: 'WtEngine · TypeScript',
            section: method,
            anchor,
            text: lines[n].trim(),
          });
        }
      }
      token.meta = { signatures };
    }
    if (token.type === 'fence' && token.info.endsWith(' example')) {
      const language = languages[programs.length];
      if (language?.syntax !== token.info.split(' ')[0]) throw new Error('Unexpected language in ' + page.slug);
      programs.push({ ...language, program: token.content });
      // Search a language separately so the result opens the example that matched.
      records.push({
        ...record,
        language: language.id,
        section: section + ' · ' + language.title,
        text: token.content.replace(/\s+/g, ' ').trim(),
      });
    } else if (token.type === 'fence') record.text += ' ' + token.content.replace(/\s+/g, ' ').trim();
  }
  if (!title) throw new Error('Expected an H1 in ' + page.path);
  for (const entry of records) entry.text = entry.text.trim();
  if (REFERENCE_DESCRIPTIONS[page.slug]) description = REFERENCE_DESCRIPTIONS[page.slug];
  if (!description) description = records.find((entry) => entry.text)?.text ?? title;
  if (description.length > 160) description = description.slice(0, 156).replace(/\s+\S*$/, '') + '…';
  if (programs.length && programs.length !== languages.length)
    throw new Error('Incomplete language set for ' + page.slug);
  return { ...page, title, description, headings, ids, records, tokens, programs };
}

export function resolveLink(href, { page, pages, base, edition }) {
  if (/^(?:https?:|mailto:|\/)/.test(href)) return href;
  const [file, anchor] = href.split('#');
  if (!file && page.ids.has(anchor)) return href;
  const path = file ? posix.normalize(posix.join(posix.dirname(page.path), file)) : page.path;
  const target = pages.find((item) => item.path === path && (!anchor || item.ids.has(anchor)));
  if (path === 'API.md') {
    if (!anchor) return pagePath(base, 'api');
    const chapter = pages.find((item) => item.sourceId === anchor);
    if (chapter) return pagePath(base, chapter.slug);
  }
  if (target) return pagePath(base, target.slug) + (anchor ? '#' + anchor : '');
  if (!existsSync(join(root, path)) || pages.some((item) => item.path === path) || path.startsWith('..')) {
    throw new Error(`Unresolved link from ${page.slug}: ${href}`);
  }
  if (sourceFiles.has(path)) return base + '/source/' + path;
  const ref =
    edition === previous ||
    page.path === 'API.md' ||
    path.startsWith('docs/changelog/') ||
    path === 'docs/MIGRATION-0.3.md' ||
    path === 'packages/json-schema/README.md' ||
    path === 'SECURITY.md'
      ? 'v' + previous
      : 'blood';
  const kind = statSync(join(root, path)).isDirectory() ? 'tree' : 'blob';
  return repository + '/' + kind + '/' + ref + '/' + path + (anchor ? '#' + anchor : '');
}

md.renderer.rules.fence = (tokens, i, options, env) => renderBlock(tokens[i], env);
md.renderer.rules.heading_open = (tokens, i, options, env, renderer) => {
  const anchors = tokens[i].meta.aliases.map((id) => `<span id="${id}"></span>`).join('');
  return anchors + renderer.renderToken(tokens, i, options);
};
md.renderer.rules.heading_close = (tokens, i, options, env, renderer) => {
  const meta = tokens[i].meta;
  const link = meta
    ? `<a class="anchor" aria-label="Link to ${escape(meta.text)}" href="#${meta.id}">${icon('anchor')}</a>`
    : '';
  return link + renderer.renderToken(tokens, i, options);
};

md.renderer.rules.table_open = (tokens, i) =>
  `<div class="table-scroll${tokens[i].meta.methods ? ' methods' : ''}" tabindex="0" role="region" aria-label="${escape(tokens[i].meta.label)}"><table>`;
md.renderer.rules.table_close = () => '</table></div>';
md.renderer.rules.link_open = (tokens, i, options, env, renderer) => {
  const link = tokens[i];
  const href = resolveLink(link.attrGet('href'), env);
  // Render a copy to keep the original href for the Markdown download.
  const output = Object.create(link);
  output.attrs = link.attrs.map((pair) => [...pair]);
  output.attrSet('href', href);
  if (href.startsWith('https://')) {
    output.attrSet('rel', 'noopener noreferrer');
    output.attrSet('target', '_blank');
  }
  return '<a' + renderer.renderAttrs(output) + '>';
};

export function renderDownload(context) {
  const { page, base, examples } = context;
  const lines = page.source.split('\n');
  const targets = new Map();
  const code = new Set();
  // Only rewrite Markdown links recognized by the parser. Fenced code is copied verbatim.
  for (const { type, children, map } of page.tokens) {
    if (type === 'fence' || type === 'code_block') {
      for (let n = map[0]; n < map[1]; n++) code.add(n);
    }
    if (type !== 'inline') continue;
    for (const token of children) {
      if (token.type !== 'link_open') continue;
      const original = token.attrGet('href');
      const href = resolveLink(original, context);
      targets.set(original, new URL(href, site + pagePath(base, page.slug)).href);
    }
  }
  const source = lines.map((line, n) =>
    code.has(n)
      ? line
      : line.replace(/\]\(([^)\s]+)\)/g, (link, href) => (targets.has(href) ? '](' + targets.get(href) + ')' : link)),
  );
  return plainMarkdown(source.join('\n'), examples);
}

export function renderMarkdown(context) {
  return md.renderer.render(context.page.tokens, md.options, context);
}
