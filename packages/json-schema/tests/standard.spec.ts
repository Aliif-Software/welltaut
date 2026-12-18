import Ajv2020 from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';

import vectors from './corpus/vectors.json';
import { compile, dialect, field, list, record, ref } from './fixtures';

const reference = new Ajv2020({
  strict: true,
  validateFormats: false,
  useDefaults: false,
  removeAdditional: false,
  coerceTypes: false,
});

function profile(keyword: string, group: number, schema: object, data: unknown) {
  const wrap = (node: object) => ({ schema: field({ ...node, ...schema }), input: { x: data } });
  switch (keyword) {
    case 'type':
      return wrap({});
    case 'required':
      return {
        schema: record({ foo: { type: 'number' }, bar: { type: 'number' } }, ['foo']),
        input: data,
      };
    case 'default':
      return { schema: { ...record({}), ...schema }, input: data };
    case 'enum':
      return wrap({ type: group === 2 ? ['number', 'null'] : 'number' });
    case 'minLength':
    case 'maxLength':
    case 'pattern':
      return wrap({ type: 'string' });
    case 'minItems':
    case 'maxItems':
    case 'uniqueItems':
      return wrap(
        list({ type: Array.isArray(data) && typeof data[0] === 'string' ? 'string' : 'number' }),
      );
    case 'items':
      return wrap({ type: 'array' });
    default:
      return wrap({ type: 'number' });
  }
}

describe('independent Draft 2020-12 oracles', () => {
  it('retains all pinned cases', () => {
    expect(vectors).toHaveLength(22);
    expect(vectors.flatMap((row) => row.cases)).toHaveLength(86);
  });
  for (const { keyword, group, schema, cases } of vectors) {
    it(`${keyword} group ${group}`, () => {
      for (const { data, valid } of cases) {
        const test = profile(keyword, group, schema, data);
        const copy = structuredClone(test.input);
        expect(reference.validate(test.schema, test.input)).toBe(valid);
        const issues = compile(test.schema).check(test.input);
        expect(issues, JSON.stringify(data)).toHaveLength(valid ? 0 : 1);
        expect(test.input).toEqual(copy);
      }
    });
  }

  it('compares combined assertions on complete inputs, including refs and nested optional parents', () => {
    const schema = {
      ...record(
        {
          contact: ref('Customer'),
          tags: {
            ...list({ type: ['null', 'string'], enum: ['a', 'b', null] }),
            uniqueItems: true,
            maxItems: 3,
          },
          orders: {
            ...list(
              record(
                {
                  qty: { type: 'integer', exclusiveMinimum: 0, maximum: 5 },
                  flag: { type: ['boolean', 'null'], const: null },
                },
                ['qty'],
              ),
            ),
            minItems: 1,
          },
          id: {
            type: 'string',
            readOnly: true,
            default: 'A',
            pattern: '^[A-Z]+$',
            minLength: 1,
            maxLength: 2,
          },
          ratio: { type: 'number', minimum: -2, exclusiveMaximum: 2, multipleOf: 0.5 },
        },
        ['id'],
      ),
      $schema: dialect,
      $defs: {
        Customer: record(
          { zip: { type: 'string', format: 'email', title: 'Contact', description: '' } },
          ['zip'],
        ),
      },
    };
    const validate = reference.compile(schema);
    const { check } = compile(schema);
    const cases: unknown[] = [
      {},
      null,
      [],
      { id: 'A' },
      { id: 'ZZZ' },
      { id: 'z' },
      { id: 'A', contact: {} },
      { id: 'A', contact: { zip: '' } },
      { id: 'A', contact: { zip: 'invalid', extra: 0 } },
      { id: 'A', orders: [] },
      { id: 'A', orders: [{ qty: 1.1 }] },
      { id: 'A', orders: [{ qty: 5, flag: null }] },
      { id: 'A', orders: [{ qty: 1 }, { qty: 2, flag: true }] },
      { id: 'A', tags: [null, 'b', 'a'] },
      { id: 'A', tags: ['a', 'a'] },
      { id: 'A', tags: ['a', 'b', null, 'b'] },
      ...[-2, -1.5, 1.1, 2].map((ratio) => ({ id: 'X', ratio })),
    ];
    for (const input of cases) {
      const prior = structuredClone(input);
      expect(check(input).length === 0, JSON.stringify(input)).toBe(validate(input));
      expect(input).toEqual(prior);
    }
  });

  it('records the binary remainder disagreement, without an epsilon', () => {
    const schema = field({ type: 'number', multipleOf: 0.1 });
    const input = { x: 0.3 };
    expect(reference.validate(schema, input)).toBe(false);
    expect(reference.errors?.[0]?.keyword).toBe('multipleOf');
    expect(compile(schema).check(input)).toEqual([]);
  });
});
