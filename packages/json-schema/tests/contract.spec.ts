import {
  CommandType,
  importStructuredData,
  PrecisionMode,
  toStructuredData,
  WtEngine,
} from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { compile, dialect, extended, field, issue, list, record, ref, rejects } from './fixtures';

describe('declarations and boundary checks', () => {
  it('emits independent frozen fields and keeps annotations on the source', () => {
    const item = {
      type: 'string',
      format: 'email',
      readOnly: true,
      title: '',
      description: 'Contact',
      default: { $ref: 'data', anyOf: [1, true] },
      'x-welltaut': { ui: { label: 'Email' } },
    };
    const schema = {
      ...record({
        z: ref('A'),
        a: ref('A'),
        nested: field(ref('A')),
        rows: list(field(ref('A'))),
        nums: list({ type: 'number' }),
      }),
      $defs: { Unused: { type: 'string' }, A: ref('B'), B: item },
      $schema: dialect,
      title: 'Root',
    };
    const compiled = compile(schema);
    const { coreSchema, annotations, check } = compiled;
    const standard = { precision: PrecisionMode.Standard };
    expect(coreSchema).toEqual({
      a: standard,
      nested: { group: true },
      'nested.x': standard,
      nums: standard,
      rows: { collection: { itemSchema: { x: standard } } },
      z: standard,
    });
    expect(Object.keys(coreSchema)).toEqual(['a', 'nested', 'nested.x', 'nums', 'rows', 'z']);
    expect(coreSchema.a).not.toBe(coreSchema.z);
    item.default.anyOf[0] = false;
    item.format = 'uri';
    expect(annotations).toEqual({
      '': { title: 'Root' },
      '/$defs/B': {
        format: 'email',
        readOnly: true,
        title: '',
        description: 'Contact',
        default: { $ref: 'data', anyOf: [1, true] },
        ui: { label: 'Email' },
      },
    });
    expect(check({ z: 'bad' })).toEqual([]);
    for (const object of [
      compiled,
      coreSchema,
      coreSchema.a,
      coreSchema.rows?.collection?.itemSchema,
      annotations,
      annotations['/$defs/B'],
      annotations['/$defs/B']?.default,
      annotations['/$defs/B']?.ui,
      check({}),
    ]) {
      expect(Object.isFrozen(object)).toBe(true);
    }
    issue(check({ rows: [{ x: 1 }] }), 'type', 'type', '/$defs/B/type', '/rows/0/x', [
      '/properties/rows/items/properties/x/$ref',
      '/$defs/A/$ref',
    ]);
  });

  it('preserves nullable presence, empty records and empty lists through Core', () => {
    const schema = record(
      {
        amount: extended({ precision: { mode: PrecisionMode.Decimal, minimum: '0' } }),
        address: record({ zip: { type: 'string', default: '000' } }, ['zip']),
        counts: { ...list({ type: ['null', 'integer'] }), uniqueItems: true },
        contact: { type: ['string', 'null'], minLength: 1 },
        active: { type: 'boolean' },
        optional: record({}),
      },
      ['amount', 'contact', 'active'],
    );
    const { coreSchema, check } = compile(schema);
    const minimal = { amount: '10.5', contact: null, active: false };
    const engine = new WtEngine();
    try {
      engine.compile(coreSchema);
      for (const input of [
        minimal,
        { ...minimal, optional: {}, counts: [] },
        { ...minimal, address: { zip: '' }, counts: [0, null] },
      ]) {
        expect(check(input)).toEqual([]);
        importStructuredData(engine, input, { mode: 'replace', applyDefaults: true });
        const out = toStructuredData(engine);
        expect(out).toEqual(input);
        expect(check(out)).toEqual([]);
      }
      issue(
        check({ ...minimal, address: {} }),
        'required',
        'required',
        '/properties/address/required',
        '/address/zip',
      );
      issue(
        check({ ...minimal, address: { zip: '', 'a~/b': 1 } }),
        'additional',
        'additionalProperties',
        '/properties/address/additionalProperties',
        '/address/a~0~1b',
      );
      issue(
        check({ ...minimal, address: null }),
        'type',
        'type',
        '/properties/address/type',
        '/address',
      );
      issue(
        check({ ...minimal, counts: [1, '2'] }),
        'type',
        'type',
        '/properties/counts/items/type',
        '/counts/1',
      );
      issue(
        check({ ...minimal, counts: [-0, 0] }),
        'unique',
        'uniqueItems',
        '/properties/counts/uniqueItems',
        '/counts/1',
      );
      issue(
        check({ ...minimal, counts: [null, null] }),
        'unique',
        'uniqueItems',
        '/properties/counts/uniqueItems',
        '/counts/1',
      );
    } finally {
      engine.destroy();
    }
  });

  it('checks presence, never auto-applies defaults, and permits writes to readOnly annotations', () => {
    const { coreSchema, check } = compile(
      record({ x: { type: 'string', default: 'filled', readOnly: true } }, ['x']),
    );
    issue(check({}), 'required', 'required', '/required', '/x');
    expect(check({ x: '' })).toEqual([]);
    const engine = new WtEngine();
    try {
      engine.compile(coreSchema);
      importStructuredData(engine, {}, { mode: 'replace', applyDefaults: true });
      expect(toStructuredData(engine)).toEqual({});
      engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: 'ok' });
      expect(toStructuredData(engine)).toEqual({ x: 'ok' });
    } finally {
      engine.destroy();
    }
  });

  it('checks scalar exactness, null intersections and code points', () => {
    const { check } = compile(
      field({
        type: ['string', 'null'],
        minLength: 1,
        maxLength: 1,
        enum: [null, '😀', 'e\u0301', 'a', ''],
        const: '😀',
      }),
    );
    expect(check({ x: '😀' })).toEqual([]);
    issue(check({ x: null }), 'const', 'const', '/properties/x/const', '/x');
    const lengths = compile(field({ type: ['null', 'string'], minLength: 1, maxLength: 1 })).check;
    expect(lengths({ x: null })).toEqual([]);
    issue(lengths({ x: 'e\u0301' }), 'length', 'maxLength', '/properties/x/maxLength', '/x');
    issue(lengths({ x: '' }), 'length', 'minLength', '/properties/x/minLength', '/x');
    const choices = compile(field({ type: ['string', 'null'], enum: ['USD', 'EUR'] })).check;
    for (const x of [null, 'usd'])
      issue(choices({ x }), 'enum', 'enum', '/properties/x/enum', '/x');
    const integer = compile(field({ type: 'integer' })).check;
    expect(integer({ x: 1.0 })).toEqual([]);
    for (const x of [false, 1.1, '1'])
      issue(integer({ x }), 'type', 'type', '/properties/x/type', '/x');
    const flag = compile(field({ type: 'boolean', const: false })).check;
    expect(flag({ x: false })).toEqual([]);
    issue(flag({ x: true }), 'const', 'const', '/properties/x/const', '/x');
    issue(flag({ x: 0 }), 'type', 'type', '/properties/x/type', '/x');
  });

  it('enforces dense arrays, length bounds and record multiplicity', () => {
    const { check } = compile(
      field({ ...list(record({})), minItems: 1, maxItems: 2, uniqueItems: false }),
    );
    expect(check({ x: [{}] })).toEqual([]);
    expect(check({ x: [{}, {}] })).toEqual([]);
    issue(check({ x: [] }), 'items', 'minItems', '/properties/x/minItems', '/x');
    issue(check({ x: [{}, {}, {}] }), 'items', 'maxItems', '/properties/x/maxItems', '/x');
    const sparse: unknown[] = [];
    sparse.length = 1;
    for (const x of [null, {}, sparse]) expect(check({ x })[0]?.code).toBe('type');
  });

  it('validates extension placement through references', () => {
    rejects(
      { ...field(list(ref('A'))), $defs: { A: extended({}) } },
      'placement',
      'x-welltaut',
      '/$defs/A/x-welltaut',
      ['/properties/x/items/$ref'],
    );
  });
});
