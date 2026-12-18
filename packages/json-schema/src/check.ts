import { EngineLimit, type Primitive } from '@welltaut/core';

import { use, type Node, type Use } from './graph';
import { child, invalid, pointer, Refusal, type Site } from './issue';
import { JsonReader, own, type Visit } from './json';
import { compatible } from './keywords';
import { Limit } from './limits';
import { checkNumber, literal } from './numbers';
import { PatternBudget } from './pattern';
import type { JsonSchemaIssue } from './types';

const valid: readonly JsonSchemaIssue[] = Object.freeze([]);

function location(site: Site, instance: string): Visit {
  return { site: child(site, 'type'), keyword: 'type', instance };
}

function lengths({ node, site }: Use, value: string, instance: string) {
  const { minLength, maxLength } = node.data;
  if (minLength === undefined && maxLength === undefined) return;
  let count = 0;
  for (const _point of value) count++;
  if (typeof maxLength === 'number' && count > maxLength)
    invalid('length', 'maxLength', site, instance);
  if (typeof minLength === 'number' && count < minLength)
    invalid('length', 'minLength', site, instance);
}

class Checker {
  private readonly reader = new JsonReader(false);
  private readonly patterns = new PatternBudget();
  private rows = 0;

  walk(
    value: unknown,
    current: Use,
    instance: string,
    depth: number,
    pathLength: number,
  ): Primitive {
    const { node, site } = current;
    if (pathLength > Limit.path) invalid('limit', 'type', site, instance);
    const input = this.reader.read(value, depth, location(site, instance));
    if (input === null || typeof input !== 'object') {
      if (!compatible(node, input)) invalid('type', 'type', site, instance);
      if (typeof input === 'string') {
        lengths(current, input, instance);
        if (typeof node.data.pattern === 'string')
          this.patterns.match(node.data.pattern, input, site, instance);
      }
      if (node.numbers && (typeof input === 'number' || typeof input === 'string'))
        checkNumber(node.numbers, input, site, instance);
      if (node.data.const !== undefined && node.data.const !== input)
        invalid('const', 'const', site, instance);
      if (node.enumeration && !node.enumeration.has(literal(input)))
        invalid('enum', 'enum', site, instance);
      return input;
    }
    const { keys, size, input: container } = input;
    if (keys) {
      if (node.kind !== 'object') invalid('type', 'type', site, instance);
      for (const key of keys) {
        const path = pointer(instance, key);
        const property = node.properties.get(key);
        if (!property) invalid('additional', 'additionalProperties', site, path);
        const target = use(property, site);
        const entry = own(container, key, location(target.site, path));
        this.walk(entry, target, path, depth + 1, pathLength + key.length + (pathLength ? 1 : 0));
      }
      for (const key of node.required ?? []) {
        if (!Object.hasOwn(container, key))
          invalid('required', 'required', site, pointer(instance, key));
      }
    } else {
      if (node.kind !== 'array' || !node.item) invalid('type', 'type', site, instance);
      const { minItems, maxItems, uniqueItems } = node.data;
      if (typeof maxItems === 'number' && size > maxItems)
        invalid('items', 'maxItems', site, instance);
      if (typeof minItems === 'number' && size < minItems)
        invalid('items', 'minItems', site, instance);
      const target = use(node.item, site);
      const records = target.node.kind === 'object';
      if (
        records &&
        (size > EngineLimit.MaxCollectionRows ||
          (this.rows += size) > EngineLimit.MaxTotalCollectionRows)
      )
        invalid('limit', 'items', site, instance);
      const seen = uniqueItems ? new Set<string>() : undefined;
      for (let index = 0; index < size; index++) {
        const path = pointer(instance, index);
        const value = own(container, index, location(target.site, path));
        const item = this.walk(
          value,
          target,
          path,
          depth + 1,
          pathLength + (records ? String(index).length + 2 : 0),
        );
        if (seen) {
          const key = literal(item);
          if (seen.has(key)) invalid('unique', 'uniqueItems', site, path);
          seen.add(key);
        }
      }
    }
    return null;
  }
}

export function check(top: Node, data: unknown): readonly JsonSchemaIssue[] {
  try {
    new Checker().walk(data, use(top), '', 0, 0);
    return valid;
  } catch (error) {
    if (error instanceof Refusal) return error.issues;
    throw error;
  }
}
