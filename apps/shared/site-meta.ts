export const GITHUB_URL = 'https://github.com/Aliif-Software/welltaut';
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
