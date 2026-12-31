import { basePath, current, pagePath, previous, repository, site } from './catalog.mjs';
import { escape, icon } from './html.mjs';
import { renderMarkdown } from './markdown.mjs';

export function dataPath(base, slug) {
  return base.replace(/^\/docs/, '/docs/data') + '/' + slug + '.json';
}

function buildVersions({ edition, page, alternate }) {
  const active = edition || current;
  const otherSlug = alternate.has(page.slug) ? page.slug : 'overview';
  return [
    [current, 'SDK preview'],
    [previous, 'npm release'],
  ].map(([version, label]) => {
    const same = active === version;
    return {
      version,
      label,
      href: pagePath(basePath(version), same ? page.slug : otherSlug),
      active: same,
    };
  });
}

function buildGroups({ pages, base }) {
  const grouped = Object.groupBy(pages, (item) => item.group);
  return Object.entries(grouped).map(([name, items]) => ({
    name,
    items: items.map((item) => ({
      slug: item.slug,
      label: item.label,
      href: pagePath(base, item.slug),
    })),
  }));
}

export function buildPagePayload(ctx) {
  const { base, page, pages, edition, scripts } = ctx;
  const activeEdition = edition || current;
  const archive = edition === previous;
  const index = pages.indexOf(page);
  const prevPage = pages[index - 1];
  const nextPage = pages[index + 1];
  return {
    slug: page.slug,
    edition,
    activeEdition,
    previousEdition: previous,
    base,
    archive,
    title: page.title,
    pageTitle: page.title + ' | WellTaut ' + activeEdition,
    description: page.description,
    canonical: site + pagePath(archive ? base : '/docs', page.slug),
    label: page.label,
    headings: page.headings.filter((item) => item.level === 2).map(({ id, text }) => ({ id, text })),
    groups: buildGroups(ctx),
    versions: buildVersions(ctx),
    prev: prevPage ? { label: prevPage.label, href: pagePath(base, prevPage.slug) } : null,
    next: nextPage ? { label: nextPage.label, href: pagePath(base, nextPage.slug) } : null,
    markdownHref: `${base}/markdown/${page.slug}.md`,
    permalink: pagePath(basePath(activeEdition), page.slug),
    indexUrl: scripts.index,
    articleHtml: renderMarkdown(ctx),
  };
}

function editions(ctx) {
  const active = ctx.edition || current;
  const entries = buildVersions(ctx).map(
    (item) => `<a href="${item.href}" ${item.active ? 'aria-current="true"' : ''}>
      <span>${item.version} <small>${item.label}</small></span>${item.active ? icon('check', 16) : ''}
    </a>`,
  );
  return `<details class="versions">
    <summary aria-label="Documentation version ${active}">${active}${icon('expand', 14)}</summary>
    <div>${entries.join('')}</div>
  </details>`;
}

function header(ctx) {
  return `<header class="masthead"><div class="bar">
    <div class="identity">
      <button type="button" class="tool menu" aria-controls="chapters" aria-label="Open navigation" aria-expanded="false" hidden>${icon('menu', 21)}</button>
      <a class="brand" href="${ctx.base}"><img src="/docs/assets/mark.svg" height="28" width="28" alt="">WellTaut</a>
      ${editions(ctx)}
    </div>
    <button type="button" class="search-trigger" aria-keyshortcuts="Control+k Meta+k /" hidden>
      ${icon('search')}<span>Search documentation</span> <kbd>Ctrl K</kbd>
    </button>
    <nav class="utilities" aria-label="WellTaut">
      <a href="/">Home</a>
      <a href="/demo" data-cy="view-demo">Demo</a>
      <a href="/playground">Playground</a>
      <a href="${repository}">GitHub ${icon('open', 14)}</a>
      <button type="button" class="tool theme" aria-label="Switch theme" hidden>${icon('dark', 19)}${icon('light', 19)}</button>
    </nav>
  </div></header>`;
}

function chapters({ pages, base, page }) {
  const groups = Object.groupBy(pages, (item) => item.group);
  const menus = Object.entries(groups)
    .map(
      ([name, items]) => `<div class="group">
    <strong>${escape(name)}</strong>
    ${items
      .map(
        (item) => `<a data-cy="docs-nav-${item.slug}" href="${pagePath(base, item.slug)}"
      ${item === page ? 'aria-current="page"' : ''}>${escape(item.label)}</a>`,
      )
      .join('')}
  </div>`,
    )
    .join('');
  return `<div class="scrim" hidden></div>
    <nav id="chapters" aria-label="Documentation" tabindex="-1">
      <div class="mobile-bar"><strong>Documentation</strong><button class="tool close-menu" hidden aria-label="Close navigation">${icon('close')}</button></div>
      ${menus}
      <div class="group more"><strong>More</strong>
        <a href="/">Home</a><a href="/demo">Demo</a><a href="/playground">Playground</a><a href="${repository}">GitHub</a>
      </div>
    </nav>`;
}

function outline({ page, edition, base }) {
  const links = page.headings
    .filter((item) => item.level === 2)
    .map(({ id, text }) => `<a href="#${id}">${escape(text)}</a>`)
    .join('');
  const permalink = pagePath(basePath(edition || current), page.slug);
  return `<aside class="outline" aria-label="In this article">
    ${links ? `<nav aria-label="On this page"><strong>On this page</strong><div>${links}</div></nav>` : ''}
    <div class="page-actions">
      <a href="${base}/markdown/${page.slug}.md">${icon('file', 16)} View Markdown</a>
      <a href="${permalink}" data-permalink>${icon('anchor', 16)} Versioned link</a>
    </div>
  </aside>`;
}

function adjacent({ pages, page, base }) {
  const index = pages.indexOf(page);
  const link = (target, back) => {
    if (!target) return '';
    return `<a href="${pagePath(base, target.slug)}" rel="${back ? 'prev' : 'next'}">
      ${back ? icon('previous') : ''}
      <span><small>${back ? 'Previous' : 'Next'}</small>${escape(target.label)}</span>
      ${back ? '' : icon('next')}
    </a>`;
  };
  return `<nav class="adjacent" aria-label="Continue reading">${link(pages[index - 1], true)}${link(pages[index + 1], false)}</nav>`;
}

function search(edition) {
  return `<dialog id="search-dialog" aria-label="Search documentation">
    <div class="query">${icon('search', 21)}
      <input type="search" autocapitalize="off" autocomplete="off" spellcheck="false" autofocus
        aria-label="Search documentation" aria-controls="results" role="combobox" aria-expanded="true"
        aria-autocomplete="list" placeholder="Search guides, methods and errors">
      <button type="button" class="tool" aria-label="Close search">${icon('close', 20)}</button>
    </div>
    <p role="status" class="search-status"></p>
    <div id="results" role="listbox" aria-label="Results"></div>
    <div class="search-hints"><span>WellTaut ${edition || current}</span><span>↑ ↓ Select</span><span>Enter Open</span><span>Esc Close</span></div>
  </dialog>`;
}

export function renderFallbackBody(payload, ctx) {
  return `<div class="wt-docs">
    <div class="layout">
      ${chapters(ctx)}
      <main id="content" tabindex="-1">
        ${payload.archive ? `<p class="archive">You’re reading the ${previous} npm guide. <a href="/docs">Open the SDK preview</a></p>` : ''}
        <article>${payload.articleHtml}</article>
        ${adjacent(ctx)}
      </main>
      ${outline(ctx)}
    </div>
  </div>`;
}

export function renderPage(ctx, payload = buildPagePayload(ctx)) {
  const { base, page, edition, scripts } = ctx;
  const title = escape(payload.pageTitle);
  const description = escape(payload.description);
  const canonical = escape(payload.canonical);
  const archive = payload.archive;
  return `<!doctype html>
<html lang="en" data-base="${base}" data-index="${scripts.index}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <meta name="description" content="${description}">
  <link rel="canonical" href="${canonical}">
  <link rel="icon" href="/docs/assets/mark.svg" type="image/svg+xml">
  <meta property="og:title" content="${title}">
  <meta property="og:description" content="${description}">
  <meta property="og:url" content="${canonical}">
  <meta property="og:type" content="article">
  <meta name="twitter:card" content="summary">
  <meta name="color-scheme" content="light dark">
  <link rel="preload" href="/docs/assets/sans.woff2" as="font" type="font/woff2" crossorigin>
  <script src="${scripts.theme}"></script>
  <link rel="stylesheet" href="${scripts.css}">
  <script defer src="${scripts.js}"></script>
</head>
<body>
  <a class="skip" href="#content">Skip to content</a>
  ${header(ctx)}
  <div class="layout">
    ${chapters(ctx)}
    <main id="content" tabindex="-1">
      ${
        page.headings.length > 1
          ? `<details class="local-nav"><summary>On this page ${icon('expand', 16)}</summary>
        ${page.headings
          .filter((item) => item.level === 2)
          .map(({ id, text }) => `<a href="#${id}">${escape(text)}</a>`)
          .join('')}
      </details>`
          : ''
      }
      ${archive ? `<p class="archive">You’re reading the ${previous} npm guide. <a href="/docs">Open the SDK preview</a></p>` : ''}
      <article>${payload.articleHtml}</article>
      ${adjacent(ctx)}
      <footer><span>WellTaut ${edition || current}${archive ? '' : ' SDK preview'}</span>
        <a href="${base}/markdown/${page.slug}.md">Markdown</a>
        <a href="#content">Back to top</a>
      </footer>
    </main>
    ${outline(ctx)}
  </div>
  ${search(edition)}
  <div class="message" role="status"></div>
</body>
</html>`;
}
