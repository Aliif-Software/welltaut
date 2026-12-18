import { importStructuredData, toStructuredData, WtEngine } from '@welltaut/core';
import Ajv2020 from 'ajv/dist/2020';
import fc from 'fast-check';
import { describe, it } from 'vitest';

import { compile, list, record, ref } from './fixtures';

const seeds = [23017, 78131, 12041, 20261217, 20261218];
const profile = fc.record({
  optional: fc.boolean(),
  unique: fc.boolean(),
  nullable: fc.boolean(),
  limit: fc.integer({ min: 1, max: 5 }),
  bounded: fc.boolean(),
  pattern: fc.boolean(),
});
type Profile = typeof profile extends fc.Arbitrary<infer P> ? P : never;
type Data = Record<string, unknown>;

// Null-prototype and ordinary maps represent the same JSON record.
// Compare actual own keys and values, including presence and array order.
function sameJson(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  if (Array.isArray(a) && Array.isArray(b) && a.length !== b.length) return false;
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.entries(a).every(
      ([key, value]) => Object.hasOwn(b, key) && sameJson(value, (b as Data)[key]),
    )
  );
}

function schema(p: Profile) {
  const name = {
    type: p.nullable ? ['string', 'null'] : 'string',
    minLength: 1,
    maxLength: p.limit,
    ...(p.pattern ? { pattern: '^[a-z]+$' } : {}),
    default: 'ignored',
    readOnly: true,
  };
  const amount = { type: 'number', minimum: -p.limit, exclusiveMaximum: p.limit, multipleOf: 0.5 };
  const row = record(
    { name: ref('Name'), qty: { type: 'integer', exclusiveMinimum: 0, maximum: p.limit } },
    ['name', 'qty'],
  );
  return {
    ...record(
      {
        items: { ...list(ref('Row')), maxItems: p.limit },
        address: record({ name: ref('Name') }, ['name']),
        amount,
        tags: {
          ...list({ type: ['string', 'null'], enum: [null, 'a', 'b'] }),
          uniqueItems: p.unique,
          ...(p.bounded ? { minItems: 1, maxItems: 3 } : {}),
        },
        active: { type: 'boolean', const: true },
      },
      p.optional ? [] : ['amount'],
    ),
    $defs: { Row: row, Name: name },
  };
}

// Direct semantics for the generator's combinations. No production traversal,
// reference resolver, matcher, Set key encoder or Ajv-generated code is reused.
function accepts(p: Profile, input: Data): boolean {
  const object = (value: unknown): value is Data =>
    !!value && typeof value === 'object' && !Array.isArray(value);
  const name = (value: unknown) =>
    value === null
      ? p.nullable
      : typeof value === 'string' &&
        [...value].length >= 1 &&
        [...value].length <= p.limit &&
        (!p.pattern || [...value].every((c) => c >= 'a' && c <= 'z'));
  if (!p.optional && !Object.hasOwn(input, 'amount')) return false;
  return Object.entries(input).every(([key, value]) => {
    switch (key) {
      case 'amount':
        return (
          typeof value === 'number' &&
          value >= -p.limit &&
          value < p.limit &&
          Number.isInteger(value * 2)
        );
      case 'active':
        return value === true;
      case 'address':
        return object(value) && Object.keys(value).length === 1 && name(value.name);
      case 'items':
        return (
          Array.isArray(value) &&
          value.length <= p.limit &&
          value.every(
            (row) =>
              object(row) &&
              Object.keys(row).length === 2 &&
              name(row.name) &&
              typeof row.qty === 'number' &&
              Number.isInteger(row.qty) &&
              row.qty > 0 &&
              row.qty <= p.limit,
          )
        );
      case 'tags':
        return (
          Array.isArray(value) &&
          (!p.bounded || (value.length >= 1 && value.length <= 3)) &&
          value.every(
            (item: unknown, i) =>
              (item === null || item === 'a' || item === 'b') &&
              (!p.unique || value.indexOf(item) === i),
          )
        );
      default:
        return false;
    }
  });
}

const names = fc.constantFrom(null, '', 'a', 'xyz', 'é', 'e\u0301', '😀', 'A', 0);
const row = fc.record({ name: names, qty: fc.constantFrom(0, 1, 2, 1.5, 4, '2') });
const changes = fc.oneof(
  fc.constant({}),
  fc.constant({ amount: 0, items: [{ qty: 1, name: 'a' }], active: true }),
  fc.constant({ address: {} }),
  fc.constant({ address: { name: 'a', extra: true } }),
  fc.constant({ other: 0 }),
  fc.record({ amount: fc.integer({ min: -25, max: 25 }).map((n) => n / 4) }),
  fc.record({ address: fc.record({ name: names }) }),
  fc.record({ active: fc.boolean() }),
  fc.record({ items: fc.array(row, { maxLength: 4 }) }),
  fc.record({ tags: fc.array(fc.constantFrom(null, 'a', 'b', 'c'), { maxLength: 5 }) }),
);

describe('generated complete-input differential and structured round trips', () => {
  it.each(seeds)(
    'agrees with the independent model and Ajv at seed %i',
    { timeout: 30_000 },
    (seed) => {
      const ajv = new Ajv2020({
        strict: true,
        validateFormats: false,
        useDefaults: false,
        removeAdditional: false,
        coerceTypes: false,
      });
      fc.assert(
        fc.property(profile, fc.array(changes, { minLength: 40, maxLength: 40 }), (p, steps) => {
          const source = schema(p);
          const validate = ajv.compile(source);
          const { check, coreSchema } = compile(source);
          let id = 0;
          const engine = new WtEngine({ clock: () => 0, idGenerator: () => String(++id) });
          try {
            engine.compile(coreSchema);
            let state: Data = { amount: 0 };
            for (const [index, step] of steps.entries()) {
              const input: Data = Object.keys(step).length ? { ...state, ...step } : {};
              const expected = accepts(p, input);
              const actual = check(input);
              const reference = validate(input);
              if (expected !== reference || expected !== (actual.length === 0))
                throw new Error(
                  JSON.stringify({
                    source,
                    index,
                    input,
                    expected,
                    actual,
                    errors: validate.errors,
                  }),
                );
              if (!expected) continue;
              importStructuredData(engine, input, { mode: 'replace', applyDefaults: true });
              const output = toStructuredData(engine);
              if (!sameJson(input, output) || check(output).length || !accepts(p, output))
                throw new Error(JSON.stringify({ source, index, input, output }));
              state = input;
            }
          } finally {
            engine.destroy();
          }
        }),
        { seed, numRuns: 100 },
      );
    },
  );
});
