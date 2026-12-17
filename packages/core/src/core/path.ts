import { RowSet } from './row-index';
/** Field declarations, expression templates and snapshot paths share a single grammar. */
export type PathSegment =
  | { readonly kind: 'field'; readonly name: string }
  | { readonly kind: 'index'; readonly index: number }
  | { readonly kind: 'wildcard' };

export interface TemplateRow {
  readonly collectionPath: string;
  /** Offsets delimit the bracket token, excluding the following dot. */
  readonly start: number;
  readonly end: number;
  readonly index: number | '*';
}

export interface RowSegment extends TemplateRow {
  readonly index: number;
}

export const ROW_WILDCARD = '[*]';
const PART = /^([^[\]]+)((?:\[[^[\]]+\])*)$/;
const INDEX = /^(?:0|[1-9][0-9]*)$/;

export function parseRowIndex(token: string): number | undefined {
  if (INDEX.test(token) === false) return undefined;
  const index = Number(token);
  return Number.isSafeInteger(index) ? index : undefined;
}

/** Terminal indices are valid for expression templates but cannot declare a field. */
function parse(path: string, template: boolean): PathSegment[] | undefined {
  const result: PathSegment[] = [];
  const parts = path.split('.');
  for (const [position, part] of parts.entries()) {
    const match = PART.exec(part);
    const name = match?.[1];
    if (name === undefined || name.trim() === '') return undefined;
    result.push({ kind: 'field', name });
    const suffix = match?.[2];
    if (suffix === undefined || suffix === '') continue;
    if (suffix === ROW_WILDCARD) {
      if (template === false) return undefined;
      result.push({ kind: 'wildcard' });
      continue;
    }
    // Only a terminal array expression can have multiple numeric subscripts.
    let start = 0;
    while (start < suffix.length) {
      if (start > 0 && (template === false || position !== parts.length - 1)) return undefined;
      const end = suffix.indexOf(']', start);
      const index = parseRowIndex(suffix.slice(start + 1, end));
      if (index === undefined) return undefined;
      result.push({ kind: 'index', index });
      start = end + 1;
    }
  }
  return template || result.at(-1)?.kind === 'field' ? result : undefined;
}

export function parseFieldPath(path: string): PathSegment[] | undefined {
  return parse(path, false);
}

export function parseTemplatePath(path: string): PathSegment[] | undefined {
  return parse(path, true);
}

export function isValidDeclarationPath(path: string, inItemSchema = false): boolean {
  if (path.includes('[') && inItemSchema) return false;
  if (path.includes('[') === false && path.includes(']') === false && path.includes('.') === false)
    return path.trim() !== '';
  return parseFieldPath(path) !== undefined;
}

export function hasForbiddenProtoSegment(path: string): boolean {
  return (
    path.includes('__proto__') &&
    path.split('.').some((part) => part === '__proto__' || part.startsWith('__proto__['))
  );
}

function collectRows(path: string, segments: readonly PathSegment[]): TemplateRow[] {
  const rows: TemplateRow[] = [];
  let offset = 0;
  for (const segment of segments) {
    if (segment.kind === 'field') {
      offset += segment.name.length + (offset === 0 ? 0 : 1);
      continue;
    }
    const index = segment.kind === 'index' ? segment.index : '*';
    const start = offset;
    offset += String(index).length + 2;
    if (path[offset] === '.') {
      rows.push({ start, end: offset, index, collectionPath: path.slice(0, start) });
    }
  }
  return rows;
}

/** Invalid suffixes must never let a valid prefix create a row during import. */
export function rowSegments(path: string): RowSegment[] {
  if (path.includes('[') === false) return [];
  return parseSnapshotRows(path) ?? [];
}

export function parseSnapshotRows(path: string): RowSegment[] | undefined {
  const parsed = parseFieldPath(path);
  if (parsed === undefined) return undefined;
  return collectRows(path, parsed).filter((row): row is RowSegment => row.index !== '*');
}

export function templateRows(path: string): TemplateRow[] {
  if (path.includes('[') === false) return [];
  const parsed = parseTemplatePath(path);
  return parsed ? collectRows(path, parsed) : [];
}

export function innermostRowOwner(path: string): RowSegment | undefined {
  return rowSegments(path).at(-1);
}

export function itemPrefixForPath(path: string, rows: readonly TemplateRow[]): string | undefined {
  const row = rows.at(-1);
  return row && path.slice(0, row.end);
}

export interface RowScope {
  readonly indices: readonly RowSegment[];
  readonly itemPrefix: string | undefined;
}

const rootScope: RowScope = { indices: [], itemPrefix: undefined };

export function rowScopeForPath(path: string): RowScope {
  if (!path.includes('[')) return rootScope;
  const indices = rowSegments(path);
  return { indices, itemPrefix: itemPrefixForPath(path, indices) };
}

export function nestingDepth(path: string): number {
  return templateRows(path).length;
}

export function splitCollectionRow(path: string): string[] {
  const parts: string[] = [];
  let offset = 0;
  for (const row of templateRows(path)) {
    parts.push(path.slice(offset, row.start));
    offset = row.end + 1;
  }
  parts.push(path.slice(offset));
  return parts;
}

export function normalizeToWildcard(path: string): string {
  if (path.includes('[') === false) return path;
  let result = '';
  let offset = 0;
  for (const row of templateRows(path)) {
    if (row.index === '*') continue;
    result += path.slice(offset, row.start) + ROW_WILDCARD;
    offset = row.end;
  }
  return offset === 0 ? path : result + path.slice(offset);
}

export function trailingCollection(path: string): string | undefined {
  if (path.endsWith(']') === false || parseTemplatePath(path)?.at(-2)?.kind !== 'field')
    return undefined;
  return path.slice(0, path.lastIndexOf('['));
}

/** Expression array access may chain several subscripts after the last field. */
export function indexedArrayBase(path: string): string | undefined {
  if (path.endsWith(']') === false) return undefined;
  let end = path.length;
  while (path[end - 1] === ']') {
    const start = path.lastIndexOf('[', end - 1);
    if (start <= 0 || parseRowIndex(path.slice(start + 1, end - 1)) === undefined) return undefined;
    end = start;
  }
  return path.slice(0, end);
}

export function isDescendantPath(path: string, root: string): boolean {
  if (path.startsWith(root) === false) return false;
  if (path[root.length] === '.') return true;
  if (path[root.length] !== '[') return false;
  // A legacy rename can move a collection before renaming literal keys inside its rows.
  const end = path.indexOf(']', root.length + 1);
  return (
    end > 0 &&
    end + 2 < path.length &&
    path[end + 1] === '.' &&
    parseRowIndex(path.slice(root.length + 1, end)) !== undefined
  );
}

// An engine scope containing a single wildcard already selects these concrete
// paths while reading their values. Never attach this hint to caller scopes.
export const selectedWildcard = new WeakMap<object, { name: string; paths: string[] }>();

/** Compare literal path segments and canonical row indices without compiling property names. */
export function wildcardMatcher(path: string): (candidate: string) => boolean {
  const parts = path.split(ROW_WILDCARD);
  if (parts.length === 1) return (candidate) => candidate === path;
  // This predicate runs for each row of an aggregate. Read the index in place
  // to avoid allocating a substring and iterator pairs per row.
  return (candidate) => {
    let offset = 0;
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        if (candidate[offset++] !== '[') return false;
        const first = candidate.charCodeAt(offset++);
        if (!(first >= 48 && first <= 57)) return false;
        if (first !== 48) {
          while (candidate.charCodeAt(offset) >= 48 && candidate.charCodeAt(offset) <= 57) offset++;
        }
        if (candidate[offset++] !== ']') return false;
      }
      const literal = parts[i] as string;
      if (!candidate.startsWith(literal, offset)) return false;
      offset += literal.length;
    }
    return offset === candidate.length;
  };
}

/** Restore numeric row order even after rollback changes map insertion order. */
export function compareWildcardPaths(left: string, right: string): number {
  // Both paths already matched the same canonical pattern. Compare decimal digit
  // counts before lexical order to avoid allocating segment arrays for every sort comparison.
  let offset = 0;
  while (offset < left.length) {
    const start = left.indexOf('[', offset);
    if (start < 0) break;
    const a = left.indexOf(']', start);
    const b = right.indexOf(']', start);
    if (a < 0 || b < 0) break;
    if (a !== b) return a - b;
    for (let i = start + 1; i < a; i++) {
      const diff = left.charCodeAt(i) - right.charCodeAt(i);
      if (diff !== 0) return diff;
    }
    offset = a + 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

// Each concrete prefix followed by a fully wildcarded suffix is a distinct
// column. For a.b[1].c[2].x this yields a.b[*].c[*].x and a.b[1].c[*].x.
export function columnKeys(
  path: string,
  rows: readonly TemplateRow[] = templateRows(path),
): string[] {
  const keys: string[] = [];
  let suffix = path;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!row) break;
    suffix = path.slice(0, row.start) + ROW_WILDCARD + suffix.slice(row.end);
    keys.push(suffix);
  }
  return keys;
}

export function addColumnPath(
  columns: Map<string, Set<string>> | WildcardColumns,
  key: string,
  path: string,
): void {
  let bucket = columns.get(key);
  if (!bucket) {
    if (columns instanceof WildcardColumns) columns.set(key, (bucket = new RowSet()));
    else columns.set(key, (bucket = new Set()));
  }
  bucket.add(path);
}

export function deleteColumnPath(
  columns: Map<string, Set<string>> | WildcardColumns,
  key: string,
  path: string,
): void {
  const bucket = columns.get(key);
  if (bucket?.delete(path) && !bucket.size) columns.delete(key);
}

// An index after a wildcard (e.g. orders[*].items[3].p) requires filtering.
export function wildcardColumn(path: string): string {
  const start = path.indexOf(ROW_WILDCARD);
  return start >= 0 && /\[\d/.test(path.slice(start)) ? normalizeToWildcard(path) : path;
}

// Runtime columns include concrete prefixes. DependencyGraph also accepts
// ordinary caller-supplied maps containing only fully normalized keys.
export class WildcardColumns extends Map<string, RowSet> {}

// Group partial patterns by which indices are fixed. For a given spelling
// of the wildcards a concrete leaf matches at most one registered pattern.
export class PartialWildcards {
  private readonly groups = new Map<string, Map<string, Set<string>>>();

  clear(): void {
    this.groups.clear();
  }

  update(pattern: string, add: boolean): void {
    const normalized = normalizeToWildcard(pattern);
    if (normalized === pattern) return;
    const mask = templateRows(pattern)
      .map((row) => (row.index === '*' ? '*' : '#'))
      .join('');
    let group = this.groups.get(normalized);
    if (add) {
      if (!group) this.groups.set(normalized, (group = new Map()));
      addColumnPath(group, mask, pattern);
    } else if (group) {
      deleteColumnPath(group, mask, pattern);
      if (!group.size) this.groups.delete(normalized);
    }
  }

  *patterns(normalized?: string): Iterable<string> {
    const groups = normalized === undefined ? this.groups.values() : [this.groups.get(normalized)];
    for (const group of groups) if (group) for (const patterns of group.values()) yield* patterns;
  }

  *matches(normalized: string, path: string): Iterable<string> {
    const group = this.groups.get(normalized);
    if (!group) return;
    const rows = templateRows(path);
    for (const [mask, patterns] of group) {
      let candidate = '';
      let offset = 0;
      for (const [i, row] of rows.entries()) {
        candidate +=
          path.slice(offset, row.start) +
          (mask[i] === '*' ? ROW_WILDCARD : path.slice(row.start, row.end));
        offset = row.end;
      }
      candidate += path.slice(offset);
      if (patterns.has(candidate)) yield candidate;
    }
  }
}
