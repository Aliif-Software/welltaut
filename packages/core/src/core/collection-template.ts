import type { WtField, WtSchema } from './model';
import { rowSegments, templateRows } from './path';

export function findWildcardTemplateField(
  schema: Readonly<WtSchema>,
  path: string,
  predicate: (templateField: WtField) => boolean,
  stopAtNearestAncestor = false,
  kind: 'expression' | 'snapshot' = 'expression',
): WtField | undefined {
  const rows = kind === 'snapshot' ? rowSegments(path) : templateRows(path);
  // A flat declaration may start below an inferred parent, e.g. orders[2].items.
  for (let i = rows.length - 1; i >= 0; i--) {
    const owner = rows[i];
    if (owner === undefined || Object.hasOwn(schema, owner.collectionPath) === false) continue;
    let fields: Readonly<WtSchema> | undefined =
      schema[owner.collectionPath]?.collection?.itemSchema;
    let offset = owner.end + 1;
    for (let j = i + 1; fields && j < rows.length; j++) {
      const child = rows[j];
      if (child === undefined) return undefined;
      const name = path.slice(offset, child.start);
      fields = Object.hasOwn(fields, name) ? fields[name]?.collection?.itemSchema : undefined;
      offset = child.end + 1;
    }
    const name = path.slice(offset);
    const field = fields && Object.hasOwn(fields, name) ? fields[name] : undefined;
    if (field && predicate(field)) return field;
    if (stopAtNearestAncestor) return undefined;
  }
  return undefined;
}

export function resolveSnapshotField(
  schema: Readonly<WtSchema>,
  path: string,
): WtField | undefined {
  return Object.hasOwn(schema, path)
    ? schema[path]
    : findWildcardTemplateField(schema, path, () => true, true, 'snapshot');
}
