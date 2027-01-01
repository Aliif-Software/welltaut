import { PrecisionMode, type WtField, type WtSchema } from '@welltaut/core';

import { Node, use, type Use } from './graph';
import { fail, invalid, root, type Site } from './issue';
import { Limit } from './limits';
import type { JsonSchemaAnnotations } from './types';

// Preflight uses lengths only. A reused definition cannot allocate
// its strings, field objects or template paths until the entire output fits.
function preflight(top: Node, detached?: Node) {
  let units = 0;
  let fields = 0;
  let occurrences = 0;
  let references = 0;
  function count(source: Node, length: number, key: string, parent?: Site) {
    const current = use(source, parent);
    const { node, site } = current;
    units += node.outputUnits;
    references += (site.trace?.length ?? 0) - (parent?.trace?.length ?? 0);
    if (++occurrences > Limit.expanded || references > Limit.expanded || units > Limit.output) {
      if (source.target) {
        const edge = parent?.trace ? { pointer: source.site.pointer, trace: parent.trace } : source.site;
        invalid('limit', '$ref', edge);
      }
      fail('limit', key, site);
    }
    for (const [name, property] of node.properties) {
      const path = length + name.length + (length ? 1 : 0);
      units += path;
      if (++fields > Limit.fields || path > Limit.path) fail('limit', name, use(property, site).site);
      count(property, path, name, site);
    }
    if (node.item) count(node.item, length + 3, 'items', site);
  }
  count(top, 0, '');
  // Synthetic names and row scopes exist only for dependency analysis.
  for (const [key, entry] of detached?.properties ?? []) {
    count(entry.kind === undefined && entry.item ? entry.item : entry, 0, key);
  }
}

// A disconnected definition with expressions still needs strict name and cycle
// checks. Give each disconnected root a private context. Object templates get
// a row scope for sibling reads. The prefix cannot collide with a legal key.
function detachedRules(definitions: ReadonlyMap<string, Node>, nodes: readonly Node[]) {
  if (!definitions.size) return;
  const targets = new Set<Node>();
  for (const node of nodes) if (node.target) targets.add(node.target);
  const checked = new Map<Node, boolean>();
  function needsAnalysis(node: Node): boolean {
    const prior = checked.get(node);
    if (prior !== undefined) return prior;
    const field = node.field;
    let needed = !!(field?.rule || field?.visibility || field?.validations?.length);
    if (node.target) needed ||= needsAnalysis(node.target);
    if (node.item) needed ||= needsAnalysis(node.item);
    for (const child of node.properties.values()) needed ||= needsAnalysis(child);
    checked.set(node, needed);
    return needed;
  }
  let detached: Node | undefined;
  for (const [name, source] of definitions) {
    if (source.site.trace || targets.has(source) || !needsAnalysis(source)) continue;
    detached ??= new Node({}, root);
    let entry = source;
    if (use(source).node.kind === 'object') {
      entry = new Node({}, source.site);
      entry.item = source;
    }
    detached.properties.set('#' + name, entry);
  }
  return detached;
}

export function emit(top: Node, definitions: ReadonlyMap<string, Node>, nodes: readonly Node[]) {
  const detached = detachedRules(definitions, nodes);
  preflight(top, detached);
  const annotations: Record<string, JsonSchemaAnnotations> = Object.create(null);
  const paths = new Map<string, Use>();
  const coreSchema: WtSchema = Object.create(null);
  function annotate(node: Node) {
    if (node.annotations) annotations[node.site.pointer] = node.annotations;
  }
  function declare(current: Use, schema: WtSchema, prefix: string, scope: string, publish: boolean) {
    const { node, site } = current;
    for (const [key, property] of node.properties) {
      const path = prefix + key;
      const full = scope + path;
      const field = use(property, site);
      const target = field.node;
      if (publish) annotate(target);
      paths.set(full, field);
      let declaration: WtField;
      if (target.kind === 'object') {
        schema[path] = Object.freeze({ group: true });
        declare(field, schema, path + '.', scope, publish);
        continue;
      } else if (target.item) {
        const item = use(target.item, field.site);
        if (publish) annotate(item.node);
        if (item.node.kind === 'object') {
          const itemSchema: WtSchema = Object.create(null);
          declare(item, itemSchema, '', full + '[*].', publish);
          declaration = { collection: Object.freeze({ itemSchema: Object.freeze(itemSchema) }) };
        } else declaration = { precision: PrecisionMode.Standard };
      } else declaration = { ...target.field };
      schema[path] = Object.freeze(declaration);
    }
  }
  annotate(top);
  declare(use(top), coreSchema, '', '', true);
  const analysis = detached ? { ...coreSchema } : coreSchema;
  if (detached) declare(use(detached), analysis, '', '', false);
  return {
    coreSchema: Object.freeze(coreSchema),
    annotations: Object.freeze(annotations),
    paths,
    analysis,
  };
}
