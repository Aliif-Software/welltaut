import {
  canonicalDecimal,
  EngineLimit,
  FieldMetadataKey,
  type Primitive,
  type StructuredData,
} from '@welltaut/core';

import { child, fail, invalid, type Site } from './issue';
import { extension } from './limits';

export const bounds = [
  'exclusiveMaximum',
  'exclusiveMinimum',
  'maximum',
  'minimum',
  'multipleOf',
] as const;
type Bound = (typeof bounds)[number];
interface Exact {
  coefficient: bigint;
  scale: number;
}

export interface NumericRules {
  decimal: boolean;
  integer: boolean;
  tests: Map<Bound, Exact>;
}

// This is a data key, never expression source. The type tag keeps null, booleans,
// strings and canonical numbers disjoint, including strings that start with a tag.
export function literal(value: Primitive): string {
  if (value === null) return 'z';
  if (typeof value === 'string') return 's' + value;
  if (typeof value === 'boolean') return value ? 't' : 'f';
  return 'n' + canonicalDecimal(String(value));
}

export function exact(value: number | string, site: Site, key: string, instance?: string): Exact {
  let text: string;
  try {
    text = canonicalDecimal(String(value));
  } catch {
    fail('precision', key, site, instance);
  }
  if (typeof value === 'string' && text !== value) fail('precision', key, site, instance);
  const dot = text.indexOf('.');
  return {
    coefficient: BigInt(text.replace('.', '')),
    scale: dot === -1 ? 0 : text.length - dot - 1,
  };
}

export function addBound(rules: NumericRules, data: StructuredData, parent: Site, key: Bound) {
  const { tests, decimal } = rules;
  const value = data[key];
  if (value === undefined) return;
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    decimal !== (typeof value === 'string')
  )
    invalid(decimal ? 'extension' : 'schema', key, parent);
  const number = exact(value, child(parent, key), key);
  if (key === 'multipleOf' && number.coefficient <= 0n)
    invalid(decimal ? 'precision' : 'schema', key, parent);
  tests.set(key, number);
}

export function checkNumber(
  rules: NumericRules,
  input: number | string,
  site: Site,
  instance: string,
) {
  const key = rules.decimal ? FieldMetadataKey.Precision : 'type';
  const at = rules.decimal ? child(site, extension) : site;
  const value = exact(input, child(at, key), key, instance);
  const parent = rules.decimal ? child(at, key) : at;
  if (rules.integer && value.scale !== 0) invalid('precision', 'integer', parent, instance);
  for (const [name, bound] of rules.tests) {
    const scale = Math.max(value.scale, bound.scale);
    // Alignment adds at most 36 digits to the 64-digit input coefficient.
    if (scale + EngineLimit.MaxDecimalInputDigits > EngineLimit.MaxDecimalIntermediateDigits)
      invalid('precision', name, parent, instance);
    const a = value.coefficient * 10n ** BigInt(scale - value.scale);
    const b = bound.coefficient * 10n ** BigInt(scale - bound.scale);
    if (name === 'multipleOf') {
      if (a % b !== 0n) invalid('multiple', name, parent, instance);
    } else if (
      name === 'minimum'
        ? a < b
        : name === 'maximum'
          ? a > b
          : name === 'exclusiveMinimum'
            ? a <= b
            : a >= b
    )
      invalid('bound', name, parent, instance);
  }
}
