import type { DocsPageData, DocsSearchRecord, IndexedDocsSearchRecord } from './types';

const DOCS_DATA_SCRIPT_ID = 'wt-docs-data';
const DEFAULT_INDEX_KEY = 'default';

const pageCache = new Map<string, Promise<DocsPageData>>();
const syncPageCache = new Map<string, DocsPageData>();
const searchCache = new Map<string, Promise<readonly IndexedDocsSearchRecord[]>>();
const indexUrlByEdition = new Map<string, string>();

let activeSearchBase = '/docs';
let embeddedConsumed = false;

export function resolveDocsDataUrl(pathname: string): string {
  const clean = pathname.replace(/\/+$/, '') || '/docs';
  if (clean === '/docs' || clean === '/docs/overview') {
    return '/docs/data/overview.json';
  }
  const rest = clean.slice('/docs/'.length);
  const segments = rest.split('/').filter(Boolean);
  if (segments.length === 1) {
    const segment = segments[0] ?? 'overview';
    if (/^\d+\.\d+\.\d+$/.test(segment)) {
      return `/docs/data/${segment}/overview.json`;
    }
    return `/docs/data/${segment}.json`;
  }
  const edition = segments[0] ?? '';
  const slug = segments[1] ?? 'overview';
  return `/docs/data/${edition}/${slug}.json`;
}

function hydrateEmbeddedPayload(): void {
  if (embeddedConsumed || typeof document === 'undefined') return;
  embeddedConsumed = true;
  const script = document.getElementById(DOCS_DATA_SCRIPT_ID);
  const raw = script?.textContent;
  if (!raw) return;
  try {
    const parsed = JSON.parse(raw) as { readonly route?: string; readonly payload?: DocsPageData };
    if (parsed.route && parsed.payload) {
      const url = resolveDocsDataUrl(parsed.route);
      syncPageCache.set(url, parsed.payload);
      pageCache.set(url, Promise.resolve(parsed.payload));
      indexUrlByEdition.set(parsed.payload.base, parsed.payload.indexUrl);
      activeSearchBase = parsed.payload.base;
    }
  } catch {
    /* Fall back to fetching the JSON payload. */
  }
}

export function getDocsPagePromise(pathname: string): Promise<DocsPageData> {
  hydrateEmbeddedPayload();
  const url = resolveDocsDataUrl(pathname);
  const existing = pageCache.get(url);
  if (existing) return existing;
  const request = fetch(url).then(async (response) => {
    if (!response.ok) {
      throw new Error(`Documentation page unavailable (${response.status})`);
    }
    const payload = (await response.json()) as DocsPageData;
    syncPageCache.set(url, payload);
    indexUrlByEdition.set(payload.base, payload.indexUrl);
    activeSearchBase = payload.base;
    return payload;
  });
  request.catch(() => {
    pageCache.delete(url);
  });
  pageCache.set(url, request);
  return request;
}

export function getDocsPageSync(pathname: string): DocsPageData | undefined {
  hydrateEmbeddedPayload();
  return syncPageCache.get(resolveDocsDataUrl(pathname));
}

export function rememberDocsSearchSource(base: string, indexUrl: string): void {
  indexUrlByEdition.set(base, indexUrl);
  activeSearchBase = base;
}

export function getActiveSearchTarget(): { readonly base: string; readonly indexUrl: string | undefined } {
  hydrateEmbeddedPayload();
  return {
    base: activeSearchBase,
    indexUrl: indexUrlByEdition.get(activeSearchBase) ?? indexUrlByEdition.get(DEFAULT_INDEX_KEY),
  };
}

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}#]+/gu, ' ')
    .trim();
}

export function indexSearchRecords(records: readonly DocsSearchRecord[]): readonly IndexedDocsSearchRecord[] {
  return records.map((entry) => ({
    ...entry,
    name: normalize((entry.section || entry.title).split(/[<(]/)[0] ?? ''),
    heading: normalize(`${entry.title} ${entry.section}`),
    page: normalize(entry.slug),
    content: normalize(entry.text),
    literal: entry.text.toLowerCase(),
  }));
}

function scoreRecord(record: IndexedDocsSearchRecord, phrase: string, terms: readonly string[], input: string): number {
  const literal = input.toLowerCase();
  let weight = 0;
  for (const term of terms) {
    if (record.heading.includes(term)) weight += 12;
    else if (!record.content.includes(term)) return 0;
    else weight += 1;
  }
  // Punctuation distinguishes set_value from SetValue and WT_INVALID_COMMAND from ordinary prose.
  if (record.literal.includes(literal)) weight += 35;
  if (!record.anchor && (record.page === phrase || (phrase === 'net' && record.slug === 'dotnet'))) weight += 80;
  if (phrase === 'install' && record.slug === 'getting-started' && record.anchor === 'install') weight += 45;
  if (record.name === phrase) weight += record.section.startsWith(input) ? 100 : 90;
  else if (record.name.startsWith(phrase)) weight += 40;
  else if (record.name.includes(phrase)) weight += 25;
  else if (record.content.includes(phrase)) weight += 5;
  if (!record.anchor) weight += 2;
  return weight;
}

const SEARCH_ALIASES: Readonly<Record<string, string>> = {
  'c#': '.net',
  dotnet: '.net',
  js: 'typescript',
  javascript: 'typescript',
  wasm: 'webassembly',
};

export function findSearchResults(
  index: readonly IndexedDocsSearchRecord[],
  rawInput: string,
): readonly IndexedDocsSearchRecord[] {
  const trimmed = rawInput.trim();
  const literal = trimmed.toLowerCase();
  const alias = Object.hasOwn(SEARCH_ALIASES, literal) ? SEARCH_ALIASES[literal] : undefined;
  const phrase = normalize(alias ?? literal);
  if (!phrase) return trimmed ? [] : index.filter((item) => !item.anchor).slice(0, 6);
  const terms = [...new Set(phrase.split(' '))];
  return index
    .map((item) => ({ item, score: scoreRecord(item, phrase, terms, trimmed) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 24)
    .map((entry) => entry.item);
}

export async function loadDocsSearchIndex(base: string): Promise<{
  readonly base: string;
  readonly records: readonly IndexedDocsSearchRecord[];
}> {
  let indexUrl = indexUrlByEdition.get(base);
  if (!indexUrl) {
    const overview = await getDocsPagePromise(base === '/docs' ? '/docs' : `${base}/overview`);
    indexUrl = overview.indexUrl;
    indexUrlByEdition.set(overview.base, indexUrl);
  }
  const existing = searchCache.get(indexUrl);
  if (existing) {
    return { base, records: await existing };
  }
  const request = fetch(indexUrl).then(async (response) => {
    if (!response.ok) throw new Error('Search unavailable');
    const data = (await response.json()) as readonly DocsSearchRecord[];
    return indexSearchRecords(data);
  });
  request.catch(() => {
    searchCache.delete(indexUrl);
  });
  searchCache.set(indexUrl, request);
  return { base, records: await request };
}
