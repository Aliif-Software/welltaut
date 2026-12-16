import type { WtField, WtSchema } from './model';

// Paths matching one wildcard differ only in their indices. A rollback or row replacement
// can change insertion order, which must not reorder arrays or choose a different first error.
export function compareWildcardPaths(left: string, right: string): number {
  let leftOffset = 0;
  let rightOffset = 0;
  while (leftOffset < left.length && rightOffset < right.length) {
    const leftStart = left.indexOf('[', leftOffset);
    const rightStart = right.indexOf('[', rightOffset);
    if (leftStart < 0 || rightStart < 0) break;
    const leftEnd = left.indexOf(']', leftStart);
    const rightEnd = right.indexOf(']', rightStart);
    if (leftEnd < 0 || rightEnd < 0) break;
    const a = Number(left.slice(leftStart + 1, leftEnd));
    const b = Number(right.slice(rightStart + 1, rightEnd));
    if (Number.isFinite(a) && a !== b) return a - b;
    leftOffset = leftEnd + 1;
    rightOffset = rightEnd + 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

export const ROW_WILDCARD = '[*]';
export const INDEX_SEGMENT_SEPARATOR = /\[(?:\*|0|[1-9]\d*)\]\./g;
const ROW_SEPARATOR = /\[(?:0|[1-9]\d*)\]\./g;
export const ROW_INDEX_PATTERN = /\[(0|[1-9]\d*)\](?=\.)/g;
export const TEMPLATE_INDEX_PATTERN = /\[(?:\*|0|[1-9]\d*)\](?=\.)/g;

/** Match the innermost row that owns a field. A terminal index is part of the field name. */
export const ROW_FIELD_PATTERN = /^(.+)\[(0|[1-9]\d*)\]\./;

/** Subtrees contain dotted fields and canonical rows, never literal bracket suffixes. */
export function isDescendantPath(path: string, root: string): boolean {
  if (path.startsWith(root) === false) return false;
  const separator = path[root.length];
  return (
    separator === '.' ||
    (separator === '[' && /^\[(?:0|[1-9]\d*)\]\./.test(path.slice(root.length)))
  );
}

/** Only a complete row segment can change a field's scope or enter a wildcard column. */
export function normalizeWildcardPath(path: string): string {
  return path.includes('[') ? path.replace(ROW_INDEX_PATTERN, '[*]') : path;
}

export function rowIndices(path: string): RegExpMatchArray[] {
  return path.includes('[') ? Array.from(path.matchAll(ROW_INDEX_PATTERN)) : [];
}

export function itemPrefixForPath(
  path: string,
  indices: readonly RegExpMatchArray[],
): string | undefined {
  const row = indices.at(-1);
  return row?.index === undefined ? undefined : path.slice(0, row.index + row[0].length);
}

/** A non-index token can belong to a literal declaration such as rates[USD].items. */
export function hasLiteralFieldPrefix(
  schema: Readonly<WtSchema>,
  path: string,
  tokenEnd: number,
): boolean {
  if (Object.hasOwn(schema, path)) return true;
  for (let end = tokenEnd; end < path.length; end++) {
    if ((path[end] === '[' || path[end] === '.') && Object.hasOwn(schema, path.slice(0, end))) {
      return true;
    }
  }
  return false;
}

export function declaredItemSchema(
  schema: Readonly<WtSchema>,
  path: string,
): Readonly<WtSchema> | undefined {
  return Object.hasOwn(schema, path) ? schema[path]?.collection?.itemSchema : undefined;
}

function walkItemSchemaField(
  collectionField: WtField | undefined,
  path: string,
  separators: readonly RegExpMatchArray[],
  start: number,
): WtField | undefined {
  let fields: Readonly<WtSchema> | undefined = collectionField?.collection?.itemSchema;
  let offset = 0;
  for (let i = start; fields && i < separators.length; i += 1) {
    const row = separators[i];
    if (row?.index === undefined) return undefined;
    if (i > start) {
      const nested = declaredItemSchema(fields, path.slice(offset, row.index));
      if (nested === undefined) continue;
      fields = nested;
    }
    offset = row.index + row[0].length;
    const tail = path.slice(offset);
    if (Object.hasOwn(fields, tail)) return fields[tail];
  }
  return undefined;
}

export function findWildcardTemplateField(
  schema: Readonly<WtSchema>,
  path: string,
  predicate: (templateField: WtField) => boolean,
  stopAtNearestAncestor = false,
  kind: 'expression' | 'snapshot' = 'expression',
): WtField | undefined {
  if (!path.includes('[')) return undefined;
  const separator = kind === 'snapshot' ? ROW_SEPARATOR : INDEX_SEGMENT_SEPARATOR;
  const separatorMatches = Array.from(path.matchAll(separator));
  for (let i = separatorMatches.length - 1; i >= 0; i -= 1) {
    const match = separatorMatches[i];
    if (!match || match.index === undefined) continue;
    const collectionKey = path.slice(0, match.index);
    if (!collectionKey || (kind === 'expression' && collectionKey.includes('[*]'))) continue;
    if (!Object.hasOwn(schema, collectionKey)) continue;
    const templateField = walkItemSchemaField(schema[collectionKey], path, separatorMatches, i);
    if (templateField !== undefined && predicate(templateField)) {
      return templateField;
    }
    if (stopAtNearestAncestor) return undefined;
  }
  return undefined;
}

// A persisted path has only canonical row separators. Every other bracket token
// must be part of a literal field or collection name in the target schema.
export function resolveSnapshotField(
  schema: Readonly<WtSchema>,
  path: string,
): WtField | undefined {
  return Object.hasOwn(schema, path)
    ? schema[path]
    : findWildcardTemplateField(schema, path, () => true, true, 'snapshot');
}
