import assert from 'node:assert/strict';
import { test } from 'node:test';

import { renderRobotsTxt, renderRouteHtml, renderSitemapXml } from './generate-demo-seo.mjs';

test('renderRouteHtml replaces title, description, canonical, and social tags', () => {
  const template = [
    '<!doctype html><html><head>',
    '<title>Home</title>',
    '<meta name="description" content="Old desc" />',
    '<meta property="og:title" content="Home" />',
    '<meta property="og:description" content="Old desc" />',
    '<meta property="og:type" content="website" />',
    '<meta property="og:url" content="https://welltaut.aliif.dev/" />',
    '<meta name="twitter:title" content="Home" />',
    '<meta name="twitter:description" content="Old desc" />',
    '<link rel="canonical" href="https://welltaut.aliif.dev/" />',
    '</head><body></body></html>',
  ].join('\n');

  const out = renderRouteHtml(template, {
    path: '/docs/core',
    title: 'Core & Engine: WellTaut Docs',
    description: 'Schema "format" <details>.',
    canonicalUrl: 'https://welltaut.aliif.dev/docs/core',
    ogType: 'article',
    priority: '0.7',
    changefreq: 'monthly',
  });

  assert.match(out, /<title>Core &amp; Engine: WellTaut Docs<\/title>/);
  assert.match(out, /<meta name="description" content="Schema &quot;format&quot; &lt;details&gt;\." \/>/);
  assert.match(out, /<meta property="og:type" content="article" \/>/);
  assert.match(out, /<meta property="og:url" content="https:\/\/welltaut\.aliif\.dev\/docs\/core" \/>/);
  assert.match(out, /<link rel="canonical" href="https:\/\/welltaut\.aliif\.dev\/docs\/core" \/>/);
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
        changefreq: 'weekly',
        priority: '0.9',
      },
    ],
    '2026-12-26',
  );
  assert.match(xml, /<loc>https:\/\/welltaut\.aliif\.dev\/<\/loc>/);
  assert.match(xml, /<loc>https:\/\/welltaut\.aliif\.dev\/playground<\/loc>/);
  assert.match(xml, /<lastmod>2026-12-26<\/lastmod>/);
  assert.equal(
    renderRobotsTxt('https://welltaut.aliif.dev'),
    'User-agent: *\nAllow: /\n\nSitemap: https://welltaut.aliif.dev/sitemap.xml\n',
  );
});
