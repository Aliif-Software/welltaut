export function sectionId(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export const GITHUB_URL = 'https://github.com/Aliif-Software/welltaut';
export const NPM_URL = 'https://www.npmjs.com/package';

export interface DocsLink {
  label: string;
  href: string;
  description?: string;
}

export interface DocsTable {
  columns: string[];
  rows: string[][];
}

export interface DocsSection {
  title: string;
  paragraphs?: string[];
  bullets?: string[];
  code?: string;
  table?: DocsTable;
  links?: DocsLink[];
}

export type DocsGroup = 'Guide' | 'Core' | 'Adapters' | 'Reference';

export interface DocsPage {
  slug: string;
  title: string;
  summary: string;
  group: DocsGroup;
  sections: DocsSection[];
}

export const docsGroups: DocsGroup[] = ['Guide', 'Core', 'Adapters', 'Reference'];

export const npm = (pkg: string) => (pkg === 'welltaut' ? `${NPM_URL}/welltaut` : `${NPM_URL}/@welltaut/${pkg}`);
export const repo = (path: string) => `${GITHUB_URL}/blob/main/${path}`;
