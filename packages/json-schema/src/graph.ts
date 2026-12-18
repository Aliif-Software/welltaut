import type { StructuredData, WtField } from '@welltaut/core';

import { child, fail, invalid, pointer, root, type Site } from './issue';
import { compare, object, snapshot } from './json';
import { Limit } from './limits';
import type { NumericRules } from './numbers';
import type { JsonSchemaAnnotations } from './types';

// A node belongs to the source, including a reference site. Only references
// connect otherwise disjoint trees. Instance and declaration walks share this plan.
export class Node {
  readonly keys: string[];
  readonly properties = new Map<string, Node>();
  item?: Node;
  target?: Node;
  kind: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | undefined;
  nullable = false;
  required?: ReadonlySet<string>;
  enumeration?: ReadonlySet<string>;
  numbers?: NumericRules;
  annotations?: JsonSchemaAnnotations;
  field?: WtField;
  outputUnits = 0;
  constructor(
    readonly data: StructuredData,
    public site: Site,
  ) {
    this.keys = Object.keys(data).sort(compare);
  }
}

export interface Use {
  node: Node;
  site: Site;
}

export function use(node: Node, parent?: Site): Use {
  let trace = parent?.trace ?? node.site.trace;
  while (node.target) {
    trace = [...(trace ?? []), pointer(node.site.pointer, '$ref')];
    node = node.target;
  }
  return { node, site: trace ? { pointer: node.site.pointer, trace } : node.site };
}

function validName(name: string): boolean {
  return name.length <= Limit.name && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);
}

interface Size {
  height: number;
  depth: number;
  refs: number;
  nodes: number;
}

function measure(top: Node, definitions: ReadonlyMap<string, Node>) {
  const sizes = new Map<Node, Size>();
  const visiting = new Set<Node>();
  function visit(node: Node, site: Site, level: number, depth = 0): Size {
    const cached = sizes.get(node);
    if (cached) return cached;
    visiting.add(node);
    let size: Size = { height: 0, depth: 0, refs: 0, nodes: 1 };
    if (node.target) {
      if (visiting.has(node.target)) invalid('refCycle', '$ref', site);
      if (depth >= Limit.references) invalid('limit', '$ref', site);
      const next = node.target.site.trace
        ? node.target.site
        : {
            pointer: node.target.site.pointer,
            trace: [...(site.trace ?? []), pointer(site.pointer, '$ref')],
          };
      const target = visit(node.target, next, level, depth + 1);
      size = { ...target, depth: target.depth + 1, refs: target.refs + 1 };
      if (
        size.depth > Limit.references ||
        size.refs > Limit.expanded ||
        level + size.height > Limit.nesting
      )
        invalid('limit', '$ref', site);
    } else {
      const add = (entry: Node, key: string) => {
        const at = site.trace ? { ...entry.site, trace: site.trace } : entry.site;
        if (level >= Limit.nesting) fail('limit', key, at);
        const sub = visit(entry, at, level + 1, depth);
        size.height = Math.max(size.height, sub.height + 1);
        size.depth = Math.max(size.depth, sub.depth);
        // Stop at the first overflowing edge. Never multiply or materialize the remaining fan-out.
        size.nodes += sub.nodes;
        size.refs += sub.refs;
        if (
          level + size.height > Limit.nesting ||
          size.nodes > Limit.expanded ||
          size.refs > Limit.expanded
        ) {
          if (entry.target) invalid('limit', '$ref', at);
          fail('limit', key, at);
        }
      };
      if (node.item) add(node.item, 'items');
      for (const [key, entry] of node.properties) add(entry, key);
    }
    visiting.delete(node);
    sizes.set(node, size);
    return size;
  }
  for (const def of definitions.values()) visit(def, def.site, 0);
  visit(top, root, 0);
}

// Record the first reachable use even for a broken edge. Mark the target
// before following its children, since graph validation has yet to run.
// Diagnostics use this trace. Subtree sizing starts each definition at zero.
function locate(node: Node, level = 0, trace?: readonly string[]) {
  if (node.site.trace || level > Limit.nesting) return;
  if (trace) node.site = { pointer: node.site.pointer, trace };
  if (node.target) {
    if (trace?.length === Limit.references) return;
    locate(node.target, level, [...(trace ?? []), pointer(node.site.pointer, '$ref')]);
  } else {
    if (node.item) locate(node.item, level + 1, trace);
    for (const property of node.properties.values()) locate(property, level + 1, trace);
  }
}

export function graph(input: unknown) {
  const nodes: Node[] = [];
  const edges: Node[] = [];
  const definitions = new Map<string, Node>();
  function read(data: unknown, site: Site, key: string, level: number): Node {
    if (nodes.length >= Limit.schemas || level > Limit.nesting) fail('limit', key, site);
    if (!object(data)) fail(key === 'items' && Array.isArray(data) ? 'type' : 'schema', key, site);
    const node = new Node(data, site);
    nodes.push(node);
    if (Object.hasOwn(data, '$ref')) {
      edges.push(node);
      return node;
    }
    for (const name of node.keys) {
      const value = data[name];
      if (name === 'items') {
        node.item = read(value, child(site, name), name, level + 1);
      } else if (name === 'properties' || (name === '$defs' && site === root)) {
        if (!object(value)) invalid('schema', name, site);
        const members = Object.keys(value).sort(compare);
        const map = name === '$defs' ? definitions : node.properties;
        if (map === definitions && members.length > Limit.definitions) invalid('limit', name, site);
        for (const field of members) {
          const at = child(child(site, name), field);
          if (!validName(field)) fail('path', field, at);
          map.set(field, read(value[field], at, field, level + 1));
        }
      }
    }
    return node;
  }
  const top = read(snapshot(input), root, '', 0);
  const prefix = '#/$defs/';
  for (const node of edges) {
    const ref = node.data.$ref;
    if (typeof ref !== 'string' || !ref.startsWith(prefix)) continue;
    const target = definitions.get(ref.slice(prefix.length));
    if (target) node.target = target;
  }
  if (edges.length) locate(top);
  for (const node of edges) {
    const { site } = node;
    if (site === root) invalid('ref', '$ref', site);
    const sibling = node.keys.find((key) => key !== '$ref');
    if (sibling !== undefined) invalid('refSibling', sibling, site);
    if (!node.target) invalid('ref', '$ref', site);
  }
  measure(top, definitions);
  return { top, nodes, definitions };
}
