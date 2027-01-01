import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ARD_MANIFEST,
  buildStructuredData,
  renderDocsRouteHtml,
  renderFallbackShell,
  renderRobotsTxt,
  renderRouteHtml,
  renderSitemapXml,
} from './generate-demo-seo.mjs';

const TEMPLATE = [
  '<!doctype html><html><head>',
  '<title>Home</title>',
  '<meta name="description" content="Old desc" />',
  '<meta property="og:title" content="Home" />',
  '<meta property="og:description" content="Old desc" />',
  '<meta property="og:type" content="website" />',
  '<meta property="og:url" content="https://welltaut.aliif.dev/" />',
  '<meta property="og:image:alt" content="Old alt" />',
  '<meta name="twitter:title" content="Home" />',
  '<meta name="twitter:description" content="Old desc" />',
  '<meta name="twitter:image:alt" content="Old alt" />',
  '<link rel="canonical" href="https://welltaut.aliif.dev/" />',
  '<script type="application/ld+json">{}</script>',
  '</head><body><div id="root"></div></body></html>',
].join('\n');

test('renderRouteHtml replaces metadata, JSON-LD, and static fallback HTML', () => {
  const out = renderRouteHtml(
    TEMPLATE,
    {
      path: '/playground',
      title: 'Core & Engine: WellTaut Docs',
      description: 'Schema "format" <details>.',
      canonicalUrl: 'https://welltaut.aliif.dev/docs/core',
      ogType: 'article',
      headline: 'Core engine',
      label: 'Core engine',
      edition: '0.0.1',
      imageAlt: 'Core engine docs',
      priority: '0.7',
      changefreq: 'monthly',
    },
    renderFallbackShell('Core engine', 'Exact rules and <validation>.'),
  );

  assert.match(out, /<title>Core &amp; Engine: WellTaut Docs<\/title>/);
  assert.match(out, /<meta name="description" content="Schema &quot;format&quot; &lt;details&gt;\." \/>/);
  assert.match(out, /<meta property="og:type" content="article" \/>/);
  assert.match(out, /<meta property="og:url" content="https:\/\/welltaut\.aliif\.dev\/docs\/core" \/>/);
  assert.match(out, /<meta property="og:image:alt" content="Core engine docs" \/>/);
  assert.match(out, /<meta name="twitter:image:alt" content="Core engine docs" \/>/);
  assert.match(out, /<link rel="canonical" href="https:\/\/welltaut\.aliif\.dev\/docs\/core" \/>/);
  assert.match(out, /<div id="root"><main><h1>Core engine<\/h1><p>Exact rules and &lt;validation&gt;\.<\/p>/);
  assert.match(out, /"@type":"TechArticle"/);
  assert.match(out, /"@type":"BreadcrumbList"/);
});

test('buildStructuredData emits route-specific graphs for home, apps, and docs', () => {
  const home = buildStructuredData({
    path: '/',
    title: 'WellTaut',
    description: 'Engine',
    canonicalUrl: 'https://welltaut.aliif.dev/',
    ogType: 'website',
  });
  assert.deepEqual(
    home['@graph'].map((entry) => entry['@type']),
    ['Organization', 'WebSite', 'SoftwareApplication'],
  );

  const demo = buildStructuredData({
    path: '/demo',
    title: 'Demo',
    description: 'Demo',
    breadcrumbName: 'Invoice Demo',
    canonicalUrl: 'https://welltaut.aliif.dev/demo',
    ogType: 'website',
  });
  assert.deepEqual(
    demo['@graph'].map((entry) => entry['@type']),
    ['WebApplication', 'BreadcrumbList'],
  );

  const docs = buildStructuredData({
    path: '/docs/0.3.1/core',
    title: 'Core | WellTaut 0.3.1',
    headline: 'Core engine',
    label: 'Core engine',
    edition: '0.3.1',
    description: 'Core guide',
    canonicalUrl: 'https://welltaut.aliif.dev/docs/0.3.1/core',
    ogType: 'article',
  });
  assert.equal(docs['@graph'][1].itemListElement.length, 4);
});

test('renderDocsRouteHtml embeds escaped payload and fallback HTML', () => {
  const html = renderDocsRouteHtml(
    TEMPLATE,
    {
      base: '/docs',
      slug: 'core',
      label: 'Core engine',
      title: 'Core engine',
      pageTitle: 'Core engine | WellTaut 0.0.1',
      activeEdition: '0.0.1',
      description: 'Guide for <rules>.',
      canonical: 'https://welltaut.aliif.dev/docs/core',
    },
    '<article><h1>Core engine</h1></article>',
  );
  assert.match(html, /id="wt-docs-data"/);
  assert.match(html, /\\u003crules>/);
  assert.match(html, /<div id="root"><article><h1>Core engine<\/h1><\/article><\/div>/);
});

test('renderSitemapXml and renderRobotsTxt emit welltaut.aliif.dev URLs', () => {
  const xml = renderSitemapXml(
    [
      {
        canonicalUrl: 'https://welltaut.aliif.dev/',
        changefreq: 'weekly',
        priority: '1.0',
      },
      {
        canonicalUrl: 'https://welltaut.aliif.dev/playground',
        lastmod: '2026-12-30',
        changefreq: 'weekly',
        priority: '0.9',
      },
    ],
    '2026-12-26',
  );
  assert.match(xml, /<loc>https:\/\/welltaut\.aliif\.dev\/<\/loc>/);
  assert.match(xml, /<loc>https:\/\/welltaut\.aliif\.dev\/playground<\/loc>/);
  assert.match(xml, /<lastmod>2026-12-26<\/lastmod>/);
  assert.match(xml, /<lastmod>2026-12-30<\/lastmod>/);
  assert.equal(
    renderRobotsTxt('https://welltaut.aliif.dev'),
    'User-agent: *\nAllow: /\n\nSitemap: https://welltaut.aliif.dev/sitemap.xml\n',
  );
});

test('ARD_MANIFEST has required top-level fields and empty entries array', () => {
  assert.equal(ARD_MANIFEST.specVersion, '0.9');
  assert.equal(ARD_MANIFEST.host.displayName, 'WellTaut');
  assert.deepEqual(ARD_MANIFEST.entries, []);
});
