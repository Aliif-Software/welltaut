import {
  GITHUB_URL,
  TAUTQUOTE_URL,
  SITE_URL,
  PLAYGROUND_DESCRIPTION,
  type FooterSection,
  type RouteMeta,
} from '../../shared/site-meta';
import { demos } from './demos/registry';

export { SITE_URL, demos };
export const galleryDescription =
  'Explore live WellTaut demos. Edit inputs, check validation and inspect the rules behind each calculation.';
function route(path: string, title: string, description: string): RouteMeta {
  return {
    path,
    title,
    description,
    canonicalUrl: SITE_URL + path,
    ogType: 'website',
    priority: path === '/' ? '1.0' : '0.9',
    changefreq: 'weekly',
  };
}

export const routes = [
  route(
    '/',
    'WellTaut: Exact Rules for Complex Forms and Pricing',
    'Deterministic rule and exact-decimal computation engine across TypeScript, Python, .NET, C, and WebAssembly with interactive demos, playground, and docs.',
  ),
  route('/demos', 'Interactive demos | WellTaut', galleryDescription),
  ...demos.flatMap((demo) => [
    route(demo.path, demo.label + ' | WellTaut', demo.description),
    ...demo.lessons.map(({ slug, title }) =>
      route(
        demo.path + '/' + slug,
        title + ' · ' + demo.label + ' | WellTaut',
        title + ' worksheet. ' + demo.description,
      ),
    ),
  ]),
  route('/playground', 'WellTaut Playground: Schema and Rule Sandbox', PLAYGROUND_DESCRIPTION),
];

export function resolveRouteMeta(pathname: string): RouteMeta {
  const clean = pathname.toLowerCase().replace(/\/+$/, '') || '/';
  return routes.find((route) => route.path === clean) ?? routes[0]!;
}

const npm = (pkg: string) => `https://www.npmjs.com/package/@welltaut/${pkg}`;
const repo = (path: string) => `${GITHUB_URL}/blob/main/${path}`;
export const FOOTER_SECTIONS: readonly FooterSection[] = [
  {
    heading: 'Explore',
    links: [
      { label: 'Home', href: '/' },
      { label: 'Demos', href: '/demos' },
      ...demos.map(({ label, path }) => ({ label, href: path })),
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
