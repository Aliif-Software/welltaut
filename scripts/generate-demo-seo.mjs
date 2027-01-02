import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { buildDocs } from '../apps/docs/build.mjs';
import { current, pagePath, pages, previous } from '../apps/docs/src/catalog.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE_ORIGIN = 'https://welltaut.aliif.dev';
const REPO_URL = 'https://github.com/Aliif-Software/welltaut';
const OG_IMAGE = `${SITE_ORIGIN}/og-image.png`;
const LOGO_URL = `${SITE_ORIGIN}/apple-touch-icon.png`;

export const ARD_MANIFEST = {
  specVersion: '0.9',
  host: {
    displayName: 'WellTaut',
    identifier: `${SITE_ORIGIN}/`,
    documentationUrl: `${SITE_ORIGIN}/docs`,
    logoUrl: LOGO_URL,
  },
  entries: [],
};

const SITE_META = {
  title: 'WellTaut: Exact Rules for Complex Forms and Pricing',
  description:
    'Deterministic rule and exact-decimal computation engine across TypeScript, Python, .NET, C, and WebAssembly with interactive quote graph, invoice demo, playground, and docs.',
  demo: {
    title: 'WellTaut Invoice Demo: Exact-Decimal Form Engine',
    description:
      'Interactive React demo of the WellTaut rule engine with nested collections, exact-decimal computed fields, validation, and undo and redo.',
  },
};

const ROUTE_FALLBACKS = {
  '/': {
    heading: 'Exact rules for complex forms and pricing.',
    summary:
      'Define formulas once, edit any input, and recompute only the fields that depend on it. Exact decimal math runs identically across TypeScript, Python, .NET, C, and WebAssembly.',
    sourcePaths: ['apps/site/src/landing/LandingPage.tsx', 'apps/site/src/landing/QuoteGraph.tsx'],
  },
  '/demo': {
    heading: 'WellTaut Invoice Demo',
    summary:
      'Interactive invoice form with nested collections, exact-decimal line totals, discounts, tax rules, live validation, and undo and redo powered by WellTaut.',
    sourcePaths: ['apps/react/invoice-demo/src/InvoiceWorkspace.tsx'],
  },
  '/ai-by-hand': {
    heading: 'AI by Hand',
    summary:
      'Explore interactive AI worksheets, trace attention scores and gradients, and solve matrix calculations by hand with WellTaut.',
    sourcePaths: ['apps/react/ai-by-hand/src/App.tsx', 'apps/react/ai-by-hand/src/engine/lessons.ts'],
  },
  '/playground': {
    heading: 'WellTaut Playground',
    summary:
      'Browser sandbox for testing JSON Schema Draft 2020-12 and WellTaut authoring schemas with live validation, exact decimals, previews, explanations, and shareable links.',
    sourcePaths: ['apps/site/src/playground/PlaygroundWorkspace.tsx', 'apps/shared/playground/presets.ts'],
  },
};

export function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function escapeXml(value) {
  return escapeHtml(value).replaceAll("'", '&apos;');
}

function replaceTag(html, regex, replacement) {
  return regex.test(html) ? html.replace(regex, replacement) : html;
}

function serializeJsonLd(data) {
  return JSON.stringify(data).replaceAll('<', '\\u003c');
}

function buildBreadcrumbList(items) {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, index) => ({
      '@type': 'ListItem',
      position: index + 1,
      name: item.name,
      item: item.url,
    })),
  };
}

export function buildStructuredData(route) {
  const organization = {
    '@type': 'Organization',
    '@id': `${SITE_ORIGIN}/#organization`,
    name: 'WellTaut',
    url: `${SITE_ORIGIN}/`,
    logo: LOGO_URL,
    sameAs: [REPO_URL, 'https://tautquote.aliif.dev'],
  };
  const website = {
    '@type': 'WebSite',
    '@id': `${SITE_ORIGIN}/#website`,
    name: 'WellTaut',
    url: `${SITE_ORIGIN}/`,
    description: SITE_META.description,
    inLanguage: 'en',
    publisher: { '@id': organization['@id'] },
  };
  if (route.path === '/') {
    return {
      '@context': 'https://schema.org',
      '@graph': [
        organization,
        website,
        {
          '@type': 'SoftwareApplication',
          '@id': `${SITE_ORIGIN}/#software`,
          name: 'WellTaut',
          applicationCategory: 'DeveloperApplication',
          operatingSystem: 'Cross-platform',
          url: `${SITE_ORIGIN}/`,
          image: OG_IMAGE,
          license: 'https://opensource.org/licenses/MIT',
          codeRepository: REPO_URL,
          programmingLanguage: ['TypeScript', 'JavaScript', 'Python', 'C#', 'C', 'WebAssembly'],
          sameAs: [REPO_URL, 'https://tautquote.aliif.dev'],
          description: SITE_META.description,
          publisher: { '@id': organization['@id'] },
          offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        },
      ],
    };
  }
  if (route.ogType === 'article') {
    const breadcrumbs = [
      { name: 'Home', url: `${SITE_ORIGIN}/` },
      { name: 'Docs', url: `${SITE_ORIGIN}/docs` },
    ];
    if (route.edition === previous) {
      breadcrumbs.push({ name: previous, url: `${SITE_ORIGIN}/docs/${previous}` });
    }
    if (
      route.label &&
      route.canonicalUrl !== `${SITE_ORIGIN}/docs` &&
      route.canonicalUrl !== `${SITE_ORIGIN}/docs/${previous}`
    ) {
      breadcrumbs.push({ name: route.label, url: route.canonicalUrl });
    }
    return {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'TechArticle',
          headline: route.headline ?? route.title,
          description: route.description,
          url: route.canonicalUrl,
          mainEntityOfPage: route.canonicalUrl,
          inLanguage: 'en',
          image: OG_IMAGE,
          isPartOf: { '@id': website['@id'] },
          publisher: organization,
        },
        buildBreadcrumbList(breadcrumbs),
      ],
    };
  }
  return {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebApplication',
        name: route.title,
        description: route.description,
        url: route.canonicalUrl,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Web',
        image: OG_IMAGE,
        isPartOf: { '@id': website['@id'] },
        publisher: organization,
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
      },
      buildBreadcrumbList([
        { name: 'Home', url: `${SITE_ORIGIN}/` },
        { name: route.breadcrumbName ?? route.title, url: route.canonicalUrl },
      ]),
    ],
  };
}

export function renderFallbackShell(heading, summary, styled = false) {
  if (!styled) {
    return [
      '<main>',
      `<h1>${escapeHtml(heading)}</h1>`,
      `<p>${escapeHtml(summary)}</p>`,
      '<nav aria-label="Primary navigation">',
      '<a href="/">Home</a> ',
      '<details><summary>Demos</summary><a href="/demo">Invoice</a> <a href="/ai-by-hand">AI by Hand</a></details>',
      '<a href="/playground">Playground</a> ',
      '<a href="/docs">Docs</a>',
      '</nav>',
      '</main>',
    ].join('');
  }
  return [
    '<div class="min-h-screen flex flex-col bg-page">',
    '<header class="masthead sticky top-0 z-50 bg-surface/95 backdrop-blur border-b border-line">',
    '<div class="mx-auto px-4 sm:px-6 lg:px-10 xl:px-16 2xl:px-24 min-h-14 py-2 sm:py-0 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">',
    '<div class="flex flex-wrap items-center gap-x-3 gap-y-1.5 min-w-0">',
    '<a href="/" class="inline-flex items-center gap-2.5 min-w-0 text-foreground">',
    '<span class="w-8 h-8 shrink-0 rounded-lg bg-logo text-on-brand inline-flex items-center justify-center" aria-hidden="true"></span>',
    '<span class="text-sm font-semibold text-foreground whitespace-nowrap">WellTaut</span>',
    '</a>',
    '<nav aria-label="Primary navigation" class="flex items-center gap-1 sm:ml-2">',
    '<a href="/" class="inline-flex h-7 items-center border-b-2 border-transparent px-2 text-xs font-medium text-muted">Home</a>',
    '<details class="relative"><summary class="h-7 px-2 text-xs font-medium text-muted">Demos</summary>',
    '<div class="absolute left-0 top-full z-10 mt-1 w-40 rounded-lg border border-line bg-surface p-1 shadow-lg">',
    '<a href="/demo" class="block px-3 py-2.5 text-sm text-foreground">Invoice</a>',
    '<a href="/ai-by-hand" class="block px-3 py-2.5 text-sm text-foreground">AI by Hand</a>',
    '</div></details>',
    '<a href="/playground" class="inline-flex h-7 items-center border-b-2 border-transparent px-2 text-xs font-medium text-muted">Playground</a>',
    '<a href="/docs" class="inline-flex h-7 items-center border-b-2 border-transparent px-2 text-xs font-medium text-muted">Docs</a>',
    '</nav>',
    '</div>',
    '</div>',
    '</header>',
    '<main class="flex-1 min-h-[100dvh] mx-auto w-full px-4 sm:px-6 lg:px-10 xl:px-16 2xl:px-24 py-8">',
    '<section class="max-w-4xl space-y-3.5 pt-1">',
    `<h1 class="text-[clamp(1.9rem,3.6vw,2.75rem)] font-bold leading-[1.08] tracking-[-0.025em] text-foreground">${escapeHtml(heading)}</h1>`,
    `<p class="max-w-[66ch] text-base leading-relaxed text-dim">${escapeHtml(summary)}</p>`,
    '</section>',
    '</main>',
    '</div>',
  ].join('');
}

export function renderRouteHtml(templateHtml, route, fallbackHtml = '') {
  const title = escapeHtml(route.title);
  const description = escapeHtml(route.description);
  const canonicalUrl = escapeHtml(route.canonicalUrl);
  const ogType = escapeHtml(route.ogType);
  const imageAlt = escapeHtml(route.imageAlt ?? `${route.title}: WellTaut`);

  let html = templateHtml;
  html = replaceTag(html, /<title>[\s\S]*?<\/title>/i, () => `<title>${title}</title>`);
  html = replaceTag(
    html,
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta name="description" content="${description}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta property="og:title" content="${title}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta property="og:description" content="${description}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:type"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta property="og:type" content="${ogType}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta property="og:url" content="${canonicalUrl}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:image:alt"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta property="og:image:alt" content="${imageAlt}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta name="twitter:title" content="${title}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta name="twitter:description" content="${description}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+name="twitter:image:alt"\s+content="[^"]*"\s*\/?>/i,
    () => `<meta name="twitter:image:alt" content="${imageAlt}" />`,
  );
  html = replaceTag(
    html,
    /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
    () => `<link rel="canonical" href="${canonicalUrl}" />`,
  );
  const jsonLd = serializeJsonLd(buildStructuredData(route));
  html = replaceTag(
    html,
    /<script\s+type="application\/ld\+json">[\s\S]*?<\/script>/i,
    () => `<script type="application/ld+json">${jsonLd}</script>`,
  );
  if (fallbackHtml) {
    html = replaceTag(html, /<div id="root"><\/div>/i, () => `<div id="root">${fallbackHtml}</div>`);
  }
  return html;
}

export function renderDocsRouteHtml(templateHtml, payload, fallbackHtml) {
  const withMeta = renderRouteHtml(
    templateHtml,
    {
      path: pagePath(payload.base, payload.slug),
      title: payload.pageTitle,
      headline: payload.title,
      label: payload.label,
      edition: payload.activeEdition,
      description: payload.description,
      canonicalUrl: payload.canonical,
      ogType: 'article',
      imageAlt: `${payload.title} documentation for WellTaut`,
    },
    fallbackHtml,
  );
  const embedded = JSON.stringify({
    route: pagePath(payload.base, payload.slug),
    payload,
  }).replaceAll('<', '\\u003c');
  const scriptTag = `<script type="application/json" id="wt-docs-data">${embedded}</script>\n  </head>`;
  return replaceTag(withMeta, /<\/head>/i, () => scriptTag);
}

export function renderSitemapXml(routes, defaultLastmod) {
  const entries = routes.map(
    (route) => `  <url>
    <loc>${escapeXml(route.canonicalUrl)}</loc>
    <lastmod>${escapeXml(route.lastmod ?? defaultLastmod)}</lastmod>
    <changefreq>${escapeXml(route.changefreq)}</changefreq>
    <priority>${escapeXml(route.priority)}</priority>
  </url>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>\n`;
}

export function renderRobotsTxt(siteUrl) {
  return `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
}

function getGitLastmod(sourcePaths, fallback) {
  const valid = sourcePaths.filter((relPath) => fs.existsSync(path.join(root, relPath)));
  if (valid.length === 0) return fallback;
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%cs', '--', ...valid], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(out) ? out : fallback;
  } catch {
    return fallback;
  }
}

async function loadSiteMeta() {
  const entry = path.join(root, 'apps/shared/site-meta.ts');
  const bundled = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const code = bundled.outputFiles[0].text;
  const encoded = Buffer.from(code, 'utf8').toString('base64');
  return import(`data:text/javascript;base64,${encoded}`);
}

function parseArgs(argv) {
  let outDir = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      outDir = argv[i + 1];
      i += 1;
    }
  }
  return { outDir };
}

function inlineStylesheet(html, resolvedOut) {
  return html.replace(
    /<link\s+rel="stylesheet"\s+crossorigin\s+href="(\/assets\/[^"]+\.css)"\s*\/?>/i,
    (match, href) => {
      const filePath = path.join(resolvedOut, href.slice(1));
      if (!fs.existsSync(filePath)) return match;
      const css = fs.readFileSync(filePath, 'utf8').replace(/<\/style/gi, '<\\/style');
      return `<style>${css}</style>`;
    },
  );
}

function collectRoutePreloads(resolvedOut) {
  const assetsDir = path.join(resolvedOut, 'assets');
  if (!fs.existsSync(assetsDir)) return { byPrefix: new Map(), docsCss: '' };
  const files = fs.readdirSync(assetsDir);
  const importsByFile = new Map();
  for (const file of files) {
    if (!file.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(assetsDir, file), 'utf8');
    const deps = [];
    for (const m of text.matchAll(/(?:from|import)\s*["']\.\/([^"']+\.js)["']/g)) {
      if (!deps.includes(m[1])) deps.push(m[1]);
    }
    importsByFile.set(file, deps);
  }
  const byPrefix = new Map();
  for (const prefix of [
    'QuoteGraph-',
    'InvoiceWorkspace-',
    'AiByHandWorkspace-',
    'PlaygroundWorkspace-',
    'DocsPage-',
  ]) {
    const entry = files.find((f) => f.startsWith(prefix) && f.endsWith('.js'));
    if (!entry) continue;
    const seen = new Set();
    const visit = (file) => {
      if (seen.has(file) || file.startsWith('index-')) return;
      seen.add(file);
      for (const dep of importsByFile.get(file) ?? []) visit(dep);
    };
    visit(entry);
    byPrefix.set(prefix, [...seen]);
  }
  const docsCssFile = files.find((f) => f.startsWith('DocsPage-') && f.endsWith('.css'));
  const docsCss = docsCssFile
    ? fs.readFileSync(path.join(assetsDir, docsCssFile), 'utf8').replace(/<\/style/gi, '<\\/style')
    : '';
  return { byPrefix, docsCss };
}

function injectHeadExtras(html, preloads, inlineCss = '') {
  const tags = preloads.map((file) => `<link rel="modulepreload" crossorigin href="/assets/${file}" />`);
  if (inlineCss) tags.push(`<style>${inlineCss}</style>`);
  if (tags.length === 0) return html;
  return replaceTag(html, /<\/head>/i, () => `${tags.join('\n    ')}\n  </head>`);
}

async function main() {
  const { outDir } = parseArgs(process.argv.slice(2));
  if (!outDir) {
    throw new Error('Usage: node scripts/generate-demo-seo.mjs --out <distDir>');
  }

  const resolvedOut = path.resolve(process.cwd(), outDir);
  const indexPath = path.join(resolvedOut, 'index.html');
  if (!fs.existsSync(indexPath)) {
    throw new Error(`[generate-demo-seo] Missing built index.html at ${indexPath}`);
  }

  const { SITE_URL, buildAllRouteMeta } = await loadSiteMeta();
  const routes = buildAllRouteMeta(SITE_META.title, SITE_META.description, SITE_META.demo);
  const templateHtml = inlineStylesheet(fs.readFileSync(indexPath, 'utf8'), resolvedOut);
  const { byPrefix, docsCss } = collectRoutePreloads(resolvedOut);
  const routePrefix = {
    '/': 'QuoteGraph-',
    '/demo': 'InvoiceWorkspace-',
    '/ai-by-hand': 'AiByHandWorkspace-',
    '/playground': 'PlaygroundWorkspace-',
  };
  const today = new Date().toISOString().slice(0, 10);

  const sitemapRoutes = [];
  for (const route of routes) {
    const fallback = ROUTE_FALLBACKS[route.path];
    const htmlWithMeta = renderRouteHtml(
      templateHtml,
      {
        ...route,
        breadcrumbName: fallback.heading.replace(/^WellTaut /, ''),
        imageAlt: fallback ? `${fallback.heading} WellTaut` : undefined,
      },
      fallback ? renderFallbackShell(fallback.heading, fallback.summary, true) : '',
    );
    const html = injectHeadExtras(htmlWithMeta, byPrefix.get(routePrefix[route.path]) ?? []);
    if (route.path === '/') {
      fs.writeFileSync(indexPath, html, 'utf8');
    } else {
      const relativeDir = route.path.replace(/^\/+/, '');
      const targetDir = path.join(resolvedOut, relativeDir);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'index.html'), html, 'utf8');
    }
    sitemapRoutes.push({
      ...route,
      lastmod: fallback ? getGitLastmod(fallback.sourcePaths, today) : today,
    });
  }

  const docSources = new Map();
  for (const item of pages(current)) docSources.set(pagePath('/docs', item.slug), item.path);
  for (const item of pages(previous)) docSources.set(pagePath(`/docs/${previous}`, item.slug), item.path);

  const docsTemplate = injectHeadExtras(templateHtml, byPrefix.get('DocsPage-') ?? [], docsCss);
  const guides = (
    await buildDocs(resolvedOut, {
      wrapPageHtml: (payload, fallbackHtml) => renderDocsRouteHtml(docsTemplate, payload, fallbackHtml),
    })
  ).map((route) => {
    const sourcePath = docSources.get(route);
    return {
      canonicalUrl: SITE_URL + route,
      priority: route === '/docs' ? '0.9' : '0.7',
      changefreq: 'monthly',
      lastmod: sourcePath ? getGitLastmod([sourcePath], today) : today,
    };
  });
  fs.writeFileSync(
    path.join(resolvedOut, 'sitemap.xml'),
    renderSitemapXml([...sitemapRoutes, ...guides], today),
    'utf8',
  );
  fs.writeFileSync(path.join(resolvedOut, 'robots.txt'), renderRobotsTxt(SITE_URL), 'utf8');

  const wellKnownDir = path.join(resolvedOut, '.well-known');
  fs.mkdirSync(wellKnownDir, { recursive: true });
  const ardJson = `${JSON.stringify(ARD_MANIFEST, null, 2)}\n`;
  fs.writeFileSync(path.join(wellKnownDir, 'ard.json'), ardJson, 'utf8');
  fs.writeFileSync(path.join(wellKnownDir, 'ai-catalog.json'), ardJson, 'utf8');

  for (const fileName of ['llms.txt', 'llms-full.txt']) {
    const src = path.join(root, fileName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(resolvedOut, fileName));
    }
  }

  console.log(
    `[generate-demo-seo] Wrote ${routes.length} route HTML shells, ${guides.length} unified docs shells, sitemap, robots.txt, and llms files to ${outDir}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
