import * as Core from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { compile, field, issue, list, record, rejects } from './fixtures';

const at = '/properties/x';
const text = { type: 'string' };
const matches = (pattern: string) => field({ ...text, pattern });

describe('untrusted decoded trees', () => {
  it('inspects own data descriptors without executing getters, including array elements', () => {
    const get = vi.fn(() => {
      throw new Error('The reader invoked an accessor');
    });
    const accessor = (target: object, key: string) =>
      Object.defineProperty(target, key, { get, enumerable: true });
    rejects(accessor(record({}), 'properties'), 'schema', 'properties', '/properties');
    rejects(field(accessor({ ...text }, 'enum')), 'schema', 'enum', at + '/enum');
    rejects(field({ ...text, enum: accessor(['a'], '0') }), 'schema', 'enum', at + '/enum/0');
    const { check } = compile(field(list(text)));
    issue(check(accessor({}, 'x')), 'type', 'type', at + '/type', '/x');
    issue(check({ x: accessor(['a'], '0') }), 'type', 'type', at + '/items/type', '/x/0');
    issue(
      check(accessor({}, 'other')),
      'additional',
      'additionalProperties',
      '/additionalProperties',
      '/other',
    );
    expect(get).not.toHaveBeenCalled();
  });

  it('rejects hidden state, prototypes, symbols, sparse arrays and aliases', () => {
    const hidden = Object.defineProperty({}, 'hidden', { value: 1 });
    const exotic = Object.create({ polluted: true });
    const array: unknown[] = [];
    array.push(array);
    rejects({ ...record({}), default: hidden }, 'schema', 'hidden', '/default/hidden');
    for (const bad of [
      exotic,
      new Date(),
      { [Symbol()]: 1 },
      array,
      Array(3),
      Object.assign([1], { extra: true }),
      () => true,
      1n,
      undefined,
    ]) {
      const wrapped = { ...record({}), default: bad };
      const index = bad === array ? '/0' : '';
      rejects(wrapped, 'schema', 'default', '/default' + index);
    }
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    rejects({ ...record({}), default: cyclic }, 'schema', 'self', '/default/self');
    const { check } = compile(field(list(record({}))));
    issue(check(hidden), 'additional', 'additionalProperties', '/additionalProperties', '/hidden');
    for (const value of [exotic, new Date(), { [Symbol()]: 1 }])
      issue(check(value), 'type', 'type', '/type', '');
    const data = {};
    issue(check({ x: [data, data] }), 'type', 'type', at + '/items/type', '/x/1');
    issue(check({ x: array }), 'type', 'type', at + '/items/type', '/x/0');
    issue(check({ x: Array(1) }), 'type', 'type', at + '/type', '/x');
    expect(check(Object.create(null))).toEqual([]);
  });

  it('reads reused schema fragments as separate occurrences under one shared budget', () => {
    const declaration = { type: 'string', default: { sample: [1] } };
    const schema = record({ a: declaration, b: declaration });
    const { coreSchema, annotations } = compile(schema);
    expect(coreSchema.a).not.toBe(coreSchema.b);
    expect(annotations['/properties/a']?.default).not.toBe(annotations['/properties/b']?.default);
    rejects(
      { type: 'object', properties: schema.properties },
      'openObject',
      'additionalProperties',
      '',
    );
    const large = { type: 'string', title: 'a'.repeat(524_288) };
    rejects(record({ a: large, b: large }), 'limit', 'title', '/properties/b/title');
  });

  it('rejects unsafe names even in data and escapes instance pointers', () => {
    const { check } = compile(record({}));
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const data = { [key]: { polluted: true } };
      rejects({ ...record({}), default: data }, 'path', key, '/default/' + key);
      issue(check(data), 'additional', 'additionalProperties', '/additionalProperties', '/' + key);
    }
    issue(
      check({ '~/foo~1': 42 }),
      'additional',
      'additionalProperties',
      '/additionalProperties',
      '/~0~1foo~01',
    );
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('refuses unpaired surrogates in values, keys, annotations and patterns', () => {
    const { check } = compile(field(text));
    for (const invalid of ['\ud800', '\udc00', '\udfffA', '\ud800\ud800', 'a\ud800b']) {
      rejects(matches(invalid), 'type', 'pattern', at + '/pattern');
      rejects({ ...record({}), default: [invalid] }, 'type', 'default', '/default/0');
      rejects(record({ [invalid]: text }), 'type', 'properties', '/properties');
      issue(check({ x: invalid }), 'type', 'type', at + '/type', '/x');
      issue(check({ [invalid]: 'x' }), 'type', 'type', '/type', '');
    }
    expect(check({ x: 'a😀b' })).toEqual([]);
  });

  it('keeps executable-looking literals out of the expression parser and diagnostics', () => {
    const injected = '" ) || MATCH(secret, ".*") || ( "\\\n\u2028\u2029';
    const { check, coreSchema } = compile(
      record({
        a: { ...text, enum: [injected, 'z', 'n1', 't', 's'], const: injected },
        b: { ...text, pattern: '^"\\) \\|\\| secret \\|\\| \\("$' },
        c: { ...text, description: injected, default: injected },
      }),
    );
    expect(Object.values(coreSchema)).toEqual(
      Array.from({ length: 3 }, () => ({ precision: Core.PrecisionMode.Standard })),
    );
    expect(check({ a: injected, b: '") || secret || ("' })).toEqual([]);
    const result = check({ a: 'secret' });
    issue(result, 'const', 'const', '/properties/a/const', '/a');
    expect(JSON.stringify(result)).not.toContain('secret');
    rejects(record({ [injected]: text }), 'path', injected, '/properties/' + injected);
  });
});

describe('bounded ASCII intersection of MATCH and Draft 2020-12', () => {
  it.each([
    ['a*a+', 'a'.repeat(16_384), 'b'.repeat(16_384)],
    ['bc', '😀abcd', 'ab'],
    ['^bc$', 'bc', 'abcd'],
    ['^(ab|cd){2,3}$', 'abcd', 'ab'],
    ['^[.a-zA-Z0-9_]+$', '.a0_', '01É'],
    ['^\\d\\w\\.$', '3_.', '3-a'],
    ['^\\u0041\\x42$', 'AB', 'ab'],
    ['^a\\+b$', 'a+b', 'ab'],
  ])('uses bounded search for %s', (source, valid, invalid) => {
    const { check } = compile(matches(source));
    expect(check({ x: valid })).toEqual([]);
    issue(check({ x: invalid }), 'pattern', 'pattern', at + '/pattern', '/x');
  });

  it('rejects incompatible atoms, back references and syntax without a fallback', () => {
    for (const source of [
      '.',
      '[^x]',
      '\\D',
      '\\W',
      '\\s',
      '\\S',
      '[\\s]',
      'é',
      '[À-Ö]',
      '\\x80',
      '\\uD800',
      '\\u00E9',
      '😀',
      '(a)\\1',
      '(?=a)',
      '(?<=x)',
      '(?i)a',
      '(',
      '[a-](',
    ]) {
      rejects(matches(source), 'pattern', 'pattern', at + '/pattern');
    }
    for (const source of [
      'a'.repeat(201),
      '('.repeat(17) + 'a' + ')'.repeat(17),
      'a{101}',
      '(abcdef){100}',
    ])
      rejects(matches(source), 'limit', 'pattern', at + '/pattern');
    compile(matches('a'.repeat(200)));
    compile(matches('('.repeat(16) + 'a' + ')'.repeat(16)));
    compile(matches('a{100}'));
  });

  it('uses Core for validation and execution, reserving call and work budgets before matching', () => {
    const compileSpy = vi.spyOn(Core, 'checkPattern');
    const testSpy = vi.spyOn(Core, 'testPattern');
    try {
      const { check } = compile(field(list({ ...text, pattern: 'a*' })));
      const patternAt = at + '/items/pattern';
      expect(compileSpy).toHaveBeenCalledWith('a*');
      expect(check({ x: ['a'.repeat(16_384)] })).toEqual([]);
      issue(check({ x: ['a'.repeat(16_385)] }), 'limit', 'pattern', patternAt, '/x/0');
      for (const [length, count] of [
        [0, 1024],
        [157, 16],
      ] as const) {
        const x = Array<string>(count).fill('a'.repeat(length));
        testSpy.mockClear();
        expect(check({ x })).toEqual([]);
        expect(testSpy).toHaveBeenCalledTimes(count);
        testSpy.mockClear();
        issue(check({ x: [...x, ''] }), 'limit', 'pattern', patternAt, '/x/' + count);
        expect(testSpy).toHaveBeenCalledTimes(count);
      }
    } finally {
      testSpy.mockRestore();
      compileSpy.mockRestore();
    }
  });
});
