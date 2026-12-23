import type { Primitive, StructuredData, StructuredValue } from '@welltaut/core';

import { child, fail, root, type Site } from './issue';
import { Limit, extension as extensionKey } from './limits';

export function object(value: unknown): value is StructuredData {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    if (unit >= 0xdc00 || ++i === text.length) return false;
    const low = text.charCodeAt(i);
    if (low < 0xdc00 || low > 0xdfff) return false;
  }
  return true;
}

export interface Visit {
  site: Site;
  keyword: string;
  instance?: string;
  extension?: boolean;
  data?: boolean;
  map?: boolean;
}

const mapKeywords = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const dataKeywords = new Set(['default', 'const', 'enum', 'examples']);

interface Container {
  readonly input: object;
  readonly size: number;
  readonly keys?: string[];
}

function malformed({ site, keyword, instance, extension }: Visit): never {
  fail(instance !== undefined ? 'type' : extension ? 'extension' : 'schema', keyword, site, instance);
}

export function own(input: object, key: string | number, visit: Visit): unknown {
  const value = Object.getOwnPropertyDescriptor(input, key);
  if (!value?.enumerable || !Object.hasOwn(value, 'value')) malformed(visit);
  return value.value;
}

// Charge children before allocating a copy. The same guard lets the instance checker
// walk the original data once without ever reading an accessor or cloning the instance.
export class JsonReader {
  private readonly seen = new WeakSet<object>();
  private nodes = 1;
  private units = 0;
  constructor(private readonly source: boolean) {}

  // Authored schemas often share a literal fragment. It costs its full size
  // each time, just like decoding its JSON. Instances follow Core import rules.
  leave(value: object) {
    if (this.source) this.seen.delete(value);
  }

  private text(value: string, visit: Visit) {
    this.units += value.length;
    if (this.units > (this.source ? Limit.sourceUnits : Limit.instanceUnits))
      fail('limit', visit.keyword, visit.site, visit.instance);
    if (!wellFormed(value)) fail('type', visit.keyword, visit.site, visit.instance);
  }

  read(value: unknown, depth: number, visit: Visit): Primitive | Container {
    const { keyword, site, instance } = visit;
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      this.text(value, visit);
      return value;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
        fail('precision', keyword, site, instance);
      return value === 0 ? 0 : value;
    }
    if (typeof value !== 'object' || this.seen.has(value)) malformed(visit);
    this.seen.add(value);
    const proto: unknown = Object.getPrototypeOf(value);
    const array = Array.isArray(value);
    if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) malformed(visit);
    const names = array ? undefined : Reflect.ownKeys(value);
    const size: unknown = names ? names.length : Object.getOwnPropertyDescriptor(value, 'length')?.value;
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) malformed(visit);
    this.nodes += size;
    if (
      this.nodes > (this.source ? Limit.sourceNodes : Limit.instanceNodes) ||
      (size && depth >= Limit.jsonDepth) ||
      (array && !this.source && size > Limit.array)
    )
      fail('limit', keyword, site, instance);
    if (!names) {
      if (Reflect.ownKeys(value).length !== size + 1) malformed(visit);
      return { input: value, size };
    }
    // Bound key processing before sorting or extending a pointer with untrusted text.
    for (const key of names) {
      if (typeof key !== 'string') malformed(visit);
      if (key.length > Limit.key) fail('limit', keyword, site, instance);
      this.text(key, visit);
    }
    return { input: value, size, keys: (names as string[]).sort(compare) };
  }
}

export function snapshot(schema: unknown): StructuredValue {
  const reader = new JsonReader(true);
  function copy(value: unknown, visit: Visit, depth: number): StructuredValue {
    const node = reader.read(value, depth, visit);
    if (node === null || typeof node !== 'object') return node;
    try {
      const { input, keys, size } = node;
      const { site, keyword, extension, data, map } = visit;
      if (!keys) {
        const array: StructuredValue[] = [];
        for (let i = 0; i < size; i++) {
          const at = {
            site: child(site, i),
            keyword,
            extension: !!extension,
            data: !!data,
            ...(map ? { map: true } : {}),
          };
          array.push(copy(own(input, i, at), at, depth + 1));
        }
        return Object.freeze(array);
      }
      const output: Record<string, StructuredValue> = Object.create(null);
      for (const key of keys) {
        const isData = !!data || (!map && !extension && dataKeywords.has(key));
        const isMap = !isData && !extension && !map && mapKeywords.has(key);
        const at = {
          site: child(site, key),
          keyword: key,
          extension: extension || (!isData && !map && key === extensionKey),
          data: isData,
          ...(isMap ? { map: true } : {}),
        };
        if (key === 'constructor' || key === 'prototype' || key === '__proto__') fail('path', key, at.site);
        output[key] = copy(own(input, key, at), at, depth + 1);
      }
      return Object.freeze(output);
    } finally {
      reader.leave(node.input);
    }
  }
  return copy(schema, { site: root, keyword: '' }, 0);
}
