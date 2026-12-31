export interface DocsHeading {
  readonly id: string;
  readonly text: string;
}

export interface DocsNavItem {
  readonly slug: string;
  readonly label: string;
  readonly href: string;
}

export interface DocsGroup {
  readonly name: string;
  readonly items: readonly DocsNavItem[];
}

export interface DocsVersion {
  readonly version: string;
  readonly label: string;
  readonly href: string;
  readonly active: boolean;
}

export interface DocsAdjacentLink {
  readonly label: string;
  readonly href: string;
}

export interface DocsPageData {
  readonly slug: string;
  readonly edition: string;
  readonly activeEdition: string;
  readonly previousEdition: string;
  readonly base: string;
  readonly archive: boolean;
  readonly title: string;
  readonly pageTitle: string;
  readonly description: string;
  readonly canonical: string;
  readonly label: string;
  readonly headings: readonly DocsHeading[];
  readonly groups: readonly DocsGroup[];
  readonly versions: readonly DocsVersion[];
  readonly prev: DocsAdjacentLink | null;
  readonly next: DocsAdjacentLink | null;
  readonly markdownHref: string;
  readonly permalink: string;
  readonly indexUrl: string;
  readonly articleHtml: string;
}

export interface DocsSearchRecord {
  readonly slug: string;
  readonly anchor: string;
  readonly title: string;
  readonly section: string;
  readonly text: string;
  readonly language?: string;
}

export interface IndexedDocsSearchRecord extends DocsSearchRecord {
  readonly name: string;
  readonly heading: string;
  readonly page: string;
  readonly content: string;
  readonly literal: string;
}
