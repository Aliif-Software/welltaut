import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

import { buildDocs } from '../apps/docs/build.mjs';
import { pagePath } from '../apps/docs/src/catalog.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SITE_META = {
  title: 'WellTaut: Exact Rules for Complex Forms and Pricing',
  description:
    'Deterministic rule and exact-decimal computation engine across TypeScript, Python, .NET, C, and WebAssembly with interactive quote graph, invoice demo, playground, and docs.',
  demo: {
    title: 'WellTaut Invoice Demo',
    description:
      'Interactive React demo of the WellTaut rule engine with nested collections, exact-decimal computed fields, validation, and undo and redo.',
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

export function renderRouteHtml(templateHtml, route) {
  const title = escapeHtml(route.title);
  const description = escapeHtml(route.description);
  const canonicalUrl = escapeHtml(route.canonicalUrl);
  const ogType = escapeHtml(route.ogType);

  let html = templateHtml;
  html = replaceTag(html, /<title>[\s\S]*?<\/title>/i, `<title>${title}</title>`);
  html = replaceTag(
    html,
    /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="description" content="${description}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:title" content="${title}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:description" content="${description}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:type"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:type" content="${ogType}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
    `<meta property="og:url" content="${canonicalUrl}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="twitter:title" content="${title}" />`,
  );
  html = replaceTag(
    html,
    /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
    `<meta name="twitter:description" content="${description}" />`,
  );
  html = replaceTag(
    html,
    /<link\s+rel="canonical"\s+href="[^"]*"\s*\/?>/i,
    `<link rel="canonical" href="${canonicalUrl}" />`,
  );
  return html;
}

export function renderDocsRouteHtml(templateHtml, payload, fallbackHtml) {
  const withMeta = renderRouteHtml(templateHtml, {
    title: payload.pageTitle,
    description: payload.description,
    canonicalUrl: payload.canonical,
    ogType: 'article',
  });
  const embedded = JSON.stringify({
    route: pagePath(payload.base, payload.slug),
    payload,
  }).replaceAll('<', '\\u003c');
  const scriptTag = `<script type="application/json" id="wt-docs-data">${embedded}</script>\n  </head>`;
  const withData = replaceTag(withMeta, /<\/head>/i, () => scriptTag);
  return replaceTag(withData, /<div id="root"><\/div>/i, () => `<div id="root">${fallbackHtml}</div>`);
}

export function renderSitemapXml(routes, lastmod) {
  const entries = routes.map(
    (route) => `  <url>
    <loc>${escapeXml(route.canonicalUrl)}</loc>
    <lastmod>${escapeXml(lastmod)}</lastmod>
    <changefreq>${escapeXml(route.changefreq)}</changefreq>
    <priority>${escapeXml(route.priority)}</priority>
  </url>`,
  );
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>\n`;
}

export function renderRobotsTxt(siteUrl) {
  return `User-agent: *\nAllow: /\n\nSitemap: ${siteUrl}/sitemap.xml\n`;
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
  const templateHtml = fs.readFileSync(indexPath, 'utf8');
  const lastmod = new Date().toISOString().slice(0, 10);

  for (const route of routes) {
    if (route.path === '/') continue;
    const relativeDir = route.path.replace(/^\/+/, '');
    const targetDir = path.join(resolvedOut, relativeDir);
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'index.html'), renderRouteHtml(templateHtml, route), 'utf8');
  }

  const guides = (
    await buildDocs(resolvedOut, {
      wrapPageHtml: (payload, fallbackHtml) => renderDocsRouteHtml(templateHtml, payload, fallbackHtml),
    })
  ).map((route) => ({
    canonicalUrl: SITE_URL + route,
    priority: route === '/docs' ? '0.9' : '0.7',
    changefreq: 'monthly',
  }));
  fs.writeFileSync(path.join(resolvedOut, 'sitemap.xml'), renderSitemapXml([...routes, ...guides], lastmod), 'utf8');
  fs.writeFileSync(path.join(resolvedOut, 'robots.txt'), renderRobotsTxt(SITE_URL), 'utf8');

  for (const fileName of ['llms.txt', 'llms-full.txt']) {
    const src = path.join(root, fileName);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(resolvedOut, fileName));
    }
  }

  console.log(
    `[generate-demo-seo] Wrote ${routes.length - 1} route HTML shells, ${guides.length} unified docs shells, sitemap, robots.txt, and llms files to ${outDir}`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
