import { PrecisionMode, type Primitive, type StructuredData, type WtField } from '@welltaut/core';

import { annotationUnits, extension, extensions, interactions } from './extensions';
import { use, type Node } from './graph';
import { child, fail, invalid, root, type Site } from './issue';
import { object } from './json';
import { Limit } from './limits';
import { addBound, bounds, exact, literal } from './numbers';
import { pattern } from './pattern';

const common = ['type', 'title', 'description', 'default', 'readOnly'];
const objects = ['properties', 'required', 'additionalProperties'];
const arrays = ['items', 'minItems', 'maxItems', 'uniqueItems'];
const strings = ['minLength', 'maxLength', 'pattern', 'format'];
const scalars = ['enum', 'const', extension];
const keywords = new Set<string>([
  '$schema',
  '$defs',
  ...common,
  ...objects,
  ...arrays,
  ...strings,
  ...scalars,
  ...bounds,
]);

function classify(node: Node) {
  const { data, site } = node;
  let type = data.type;
  if (type === undefined) fail('type', 'type', site);
  if (Array.isArray(type)) {
    if (type.length !== 2 || !type.includes('null')) invalid('type', 'type', site);
    type = type[0] === 'null' ? type[1] : type[0];
    node.nullable = true;
  }
  if (type === 'object' || type === 'array') {
    if (node.nullable) invalid('type', 'type', site);
  } else if (type !== 'number' && type !== 'integer' && type !== 'string' && type !== 'boolean')
    invalid('type', 'type', site);
  if (site === root && type !== 'object') invalid('type', 'type', site);
  node.kind = type;
}

function placement(node: Node) {
  const { data, site, kind } = node;
  const allowed: readonly string[] =
    kind === 'object'
      ? objects
      : kind === 'array'
        ? arrays
        : kind === 'string'
          ? strings
          : kind === 'boolean'
            ? []
            : bounds;
  for (const key of node.keys) {
    if (!keywords.has(key)) invalid('keyword', key, site);
    if (key === '$defs' || key === '$schema') {
      if (site !== root) invalid('placement', key, site);
    } else if (
      !common.includes(key) &&
      !allowed.includes(key) &&
      !(kind !== 'object' && kind !== 'array' && scalars.includes(key))
    )
      invalid('placement', key, site);
  }
  if (kind === 'object') {
    if (!Object.hasOwn(data, 'properties')) fail('schema', 'properties', site);
    if (!Object.hasOwn(data, 'additionalProperties'))
      fail('openObject', 'additionalProperties', site);
    if (data.additionalProperties !== false)
      invalid(
        data.additionalProperties === true
          ? 'openObject'
          : object(data.additionalProperties)
            ? 'placement'
            : 'schema',
        'additionalProperties',
        site,
      );
  }
  if (kind === 'array') {
    if (!node.item) fail('schema', 'items', site);
    const item = use(node.item);
    if (!item.node.kind) classify(item.node);
    if (item.node.kind === 'array') fail('type', 'items', item.site);
    if (item.node.kind === 'object' && data.uniqueItems === true)
      invalid('placement', 'uniqueItems', site);
    if (item.node.data[extension] !== undefined) invalid('placement', extension, item.site);
  }
}

export function compatible(node: Node, value: Primitive): boolean {
  if (value === null) return node.nullable;
  return node.kind === 'integer'
    ? typeof value === 'number' && Number.isInteger(value)
    : typeof value === node.kind;
}

function scalar(value: unknown, key: string, at: Site): Primitive {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value !== 'number') fail('schema', key, at);
  exact(value, at, key);
  return value;
}

function assertions(node: Node) {
  const { site, data, kind } = node;
  const field: WtField = { precision: PrecisionMode.Standard };
  if (kind === 'integer' || kind === 'number')
    node.numbers = { decimal: false, integer: false, tests: new Map() };
  const metadata: Record<string, StructuredData[string]> = {};
  for (const key of node.keys) {
    const value = data[key];
    const at = child(site, key);
    switch (key) {
      case 'minimum':
      case 'maximum':
      case 'exclusiveMinimum':
      case 'exclusiveMaximum':
      case 'multipleOf':
        if (node.numbers) addBound(node.numbers, data, site, key);
        break;
      case '$schema':
        if (value !== 'https://json-schema.org/draft/2020-12/schema') fail('dialect', key, at);
        break;
      case 'required': {
        if (!Array.isArray(value)) fail('schema', key, at);
        const names = new Set<string>();
        for (const [index, name] of value.entries()) {
          if (typeof name !== 'string' || !node.properties.has(name) || names.has(name))
            fail('schema', key, child(at, index));
          names.add(name);
        }
        node.required = names;
        break;
      }
      case 'minLength':
      case 'maxLength':
      case 'minItems':
      case 'maxItems':
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
          fail('schema', key, at);
        break;
      case 'uniqueItems':
        if (typeof value !== 'boolean') fail('schema', key, at);
        break;
      case 'enum': {
        if (!Array.isArray(value) || !value.length) fail('schema', key, at);
        if (value.length > Limit.enumeration) fail('limit', key, at);
        const entries = new Set<string>();
        for (const [index, entry] of value.entries()) {
          const location = child(at, index);
          const id = literal(scalar(entry, key, location));
          if (entries.has(id)) fail('schema', key, location);
          entries.add(id);
        }
        node.enumeration = entries;
        break;
      }
      case 'const':
        scalar(value, key, at);
        break;
      case 'pattern':
        pattern(value, site);
        break;
      case 'format':
        if (typeof value !== 'string') fail('schema', key, at);
        if (value !== 'email') fail('keyword', key, at);
        metadata[key] = value;
        break;
      case 'title':
      case 'description':
      case 'readOnly':
      case 'default':
        if (
          value === undefined ||
          (key !== 'default' && typeof value !== (key === 'readOnly' ? 'boolean' : 'string'))
        )
          fail('schema', key, at);
        metadata[key] = value;
        break;
      case extension: {
        const ui = extensions(node, field);
        if (ui) metadata.ui = { ...ui };
        break;
      }
    }
  }
  if (kind !== 'object' && kind !== 'array') node.field = Object.freeze(field);
  if (Object.keys(metadata).length) {
    if (metadata.ui) Object.freeze(metadata.ui);
    node.outputUnits += annotationUnits(metadata);
    node.annotations = Object.freeze(metadata);
  }
}

function conflicts(node: Node) {
  const { data, site } = node;
  if (data.const !== undefined && !compatible(node, data.const as Primitive))
    invalid('conflict', 'const', site);
  if (Array.isArray(data.enum)) {
    for (const [index, entry] of data.enum.entries()) {
      if (!compatible(node, entry)) fail('conflict', 'enum', child(child(site, 'enum'), index));
    }
  }
  interactions({ node, site }, false);
  for (const key of node.required ?? []) {
    const entry = node.properties.get(key);
    if (entry) interactions(use(entry), true);
  }
}

export function prepare(nodes: readonly Node[]) {
  const typed = nodes.filter((node) => !node.target);
  for (const node of typed) {
    if (!node.kind) classify(node);
    placement(node);
  }
  for (const node of typed) assertions(node);
  for (const node of typed) conflicts(node);
}
