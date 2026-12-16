import type { WtField, WtSchema } from './model';

export const INDEX_SEGMENT_SEPARATOR = /\[(?:\*|0|[1-9]\d*)\]\./g;
const ROW_SEPARATOR = /\[(?:0|[1-9]\d*)\]\./g;
export const ROW_INDEX_PATTERN = /\[(0|[1-9]\d*)\](?=\.)/g;
export const TEMPLATE_INDEX_PATTERN = /\[(?:\*|0|[1-9]\d*)\](?=\.)/g;

/** Match the innermost row that owns a field. A terminal index is part of the field name. */
export const ROW_FIELD_PATTERN = /^(.+)\[(0|[1-9]\d*)\]\./;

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

function walkItemSchemaField(
  collectionField: WtField | undefined,
  tailSegments: readonly string[],
): WtField | undefined {
  let current = collectionField;
  for (const segment of tailSegments) {
    const itemSchema: WtSchema | undefined = current?.collection?.itemSchema;
    if (!segment || !itemSchema || !Object.hasOwn(itemSchema, segment)) {
      return undefined;
    }
    current = itemSchema[segment];
  }
  return current;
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
    const tail = path.slice(match.index + match[0].length);
    const templateField = walkItemSchemaField(schema[collectionKey], tail.split(separator));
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
