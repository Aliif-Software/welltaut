export const GITHUB_URL = 'https://github.com/Aliif-Software/welltaut';
const npm = (pkg: string) => `https://www.npmjs.com/package/@welltaut/${pkg}`;
const repo = (path: string) => `${GITHUB_URL}/blob/main/${path}`;
export const SITE_URL = 'https://welltaut.aliif.dev';
export const TAUTQUOTE_URL = 'https://tautquote.aliif.dev';
export const OG_IMAGE_URL = `${SITE_URL}/og-image.png`;
export const SITE_NAME = 'WellTaut';
export const PLAYGROUND_DESCRIPTION =
  'Interactive WellTaut Playground for testing JSON Schema and WellTaut authoring schemas, live validation, exact decimals, and shareable links.';

export interface RouteMeta {
  readonly path: string;
  readonly title: string;
  readonly description: string;
  readonly canonicalUrl: string;
  readonly ogType: 'website' | 'article';
  readonly priority: string;
  readonly changefreq: 'weekly' | 'monthly';
}

export interface FooterLink {
  readonly label: string;
  readonly href: string;
  readonly external?: boolean;
}

export interface FooterSection {
  readonly heading: string;
  readonly links: readonly FooterLink[];
}

export const FOOTER_SECTIONS: readonly FooterSection[] = [
  {
    heading: 'Explore',
    links: [
      { label: 'Home', href: '/' },
      { label: 'Invoice Demo', href: '/demo' },
      { label: 'AI by Hand', href: '/ai-by-hand' },
      { label: 'Playground', href: '/playground' },
      { label: 'Docs', href: '/docs' },
      { label: 'TautQuote CPQ', href: TAUTQUOTE_URL, external: true },
    ],
  },
  {
    heading: 'Packages',
    links: [
      { label: '@welltaut/core', href: npm('core'), external: true },
      { label: '@welltaut/angular', href: npm('angular'), external: true },
      { label: '@welltaut/react', href: npm('react'), external: true },
      { label: '@welltaut/json-schema', href: npm('json-schema'), external: true },
    ],
  },
  {
    heading: 'Resources',
    links: [
      { label: 'GitHub', href: GITHUB_URL, external: true },
      { label: 'API Reference', href: '/docs/api' },
      { label: 'Changelog', href: repo('CHANGELOG.md'), external: true },
      { label: 'Limitations', href: '/docs/limits' },
      { label: 'Security', href: repo('SECURITY.md'), external: true },
      { label: 'llms.txt', href: '/llms.txt', external: true },
    ],
  },
];

export interface RouteInput {
  readonly title: string;
  readonly description: string;
}

export function buildAllRouteMeta(homeTitle: string, homeDescription: string, demo?: RouteInput): readonly RouteMeta[] {
  const routes: RouteMeta[] = [
    {
      path: '/',
      title: homeTitle,
      description: homeDescription,
      canonicalUrl: `${SITE_URL}/`,
      ogType: 'website',
      priority: '1.0',
      changefreq: 'weekly',
    },
  ];
  if (demo) {
    routes.push({
      path: '/demo',
      title: demo.title,
      description: demo.description,
      canonicalUrl: `${SITE_URL}/demo`,
      ogType: 'website',
      priority: '0.9',
      changefreq: 'weekly',
    });
  }
  routes.push({
    path: '/ai-by-hand',
    title: 'AI by Hand | WellTaut',
    description:
      'Explore attention, backpropagation and token generation in interactive WellTaut worksheets. Edit weights, trace formulas and check your answers.',
    canonicalUrl: `${SITE_URL}/ai-by-hand`,
    ogType: 'website',
    priority: '0.9',
    changefreq: 'weekly',
  });
  routes.push({
    path: '/playground',
    title: 'WellTaut Playground: Schema and Rule Sandbox',
    description: PLAYGROUND_DESCRIPTION,
    canonicalUrl: `${SITE_URL}/playground`,
    ogType: 'website',
    priority: '0.9',
    changefreq: 'weekly',
  });
  return routes;
}

export function resolveRouteMeta(
  pathname: string,
  homeTitle: string,
  homeDescription: string,
  demo?: RouteInput,
): RouteMeta {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : '/';
  const routes = buildAllRouteMeta(homeTitle, homeDescription, demo);
  const exact = routes.find((route) => route.path === clean);
  if (exact) {
    return exact;
  }
  return routes[0] as RouteMeta;
}

function upsertMeta(selector: string, attrs: Record<string, string>, content: string): void {
  let el = document.head.querySelector<HTMLMetaElement>(selector);
  if (!el) {
    el = document.createElement('meta');
    for (const [key, value] of Object.entries(attrs)) {
      el.setAttribute(key, value);
    }
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

export function applyDocumentMeta(meta: RouteMeta): void {
  if (typeof document === 'undefined') {
    return;
  }
  document.title = meta.title;
  upsertMeta('meta[name="description"]', { name: 'description' }, meta.description);
  upsertMeta('meta[property="og:title"]', { property: 'og:title' }, meta.title);
  upsertMeta('meta[property="og:description"]', { property: 'og:description' }, meta.description);
  upsertMeta('meta[property="og:url"]', { property: 'og:url' }, meta.canonicalUrl);
  upsertMeta('meta[property="og:type"]', { property: 'og:type' }, meta.ogType);
  upsertMeta('meta[name="twitter:title"]', { name: 'twitter:title' }, meta.title);
  upsertMeta('meta[name="twitter:description"]', { name: 'twitter:description' }, meta.description);

  let canonical = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!canonical) {
    canonical = document.createElement('link');
    canonical.setAttribute('rel', 'canonical');
    document.head.appendChild(canonical);
  }
  canonical.setAttribute('href', meta.canonicalUrl);
}

export function syncThemeColorMeta(): void {
  if (typeof document === 'undefined' || typeof getComputedStyle === 'undefined') {
    return;
  }
  const pageColor = getComputedStyle(document.documentElement).getPropertyValue('--color-page').trim();
  if (pageColor) {
    upsertMeta('meta[name="theme-color"]', { name: 'theme-color' }, pageColor);
  }
}
