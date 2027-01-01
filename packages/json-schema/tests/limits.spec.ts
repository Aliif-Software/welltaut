import { EngineLimit, FieldMetadataKey, ValidationRuleName } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { compileJsonSchema } from '../src';
import { Limit } from '../src/limits';
import { compile, extended, field, issue, list, record, ref, rejects } from './fixtures';

const at = '/properties/x';
const scalar = () => ({ type: 'string' });
const named = (n: number, make: (i: number) => unknown, prefix = 'p') =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [prefix + String(i).padStart(4, '0'), make(i)]));
const nest = (n: number, inner: unknown, key = 'x') => {
  let node = inner;
  for (let i = 0; i < n; i++) node = record({ [key]: node });
  return node;
};
const chain = (n: number) => ({
  ...field(ref('d0')),
  $defs: Object.fromEntries(
    Array.from({ length: n }, (_, i) => ['d' + i, i + 1 === n ? scalar() : ref('d' + (i + 1))]),
  ),
});
const overflow = (schema: unknown) => {
  const result = compileJsonSchema(schema);
  if (result.ok) throw new Error('Expected a resource refusal');
  expect(result.issues).toHaveLength(1);
  expect(result.issues[0]?.code).toBe('limit');
  expect(Object.keys(result).sort()).toEqual(['issues', 'ok']);
  return result.issues[0];
};

describe('preflight and terminal resource diagnostics', () => {
  it('counts the root, maps, annotation keys, strings and astral pairs in the source', () => {
    const base = { ...record({}), default: [] };
    const nodes = Limit.sourceNodes - 1 - Object.keys(base).length;
    compile({ ...base, default: Array<null>(nodes).fill(null) });
    rejects({ ...base, default: Array<null>(nodes + 1).fill(null) }, 'limit', 'default', '/default');
    const key = 'k'.repeat(Limit.key);
    const size = Limit.sourceUnits - Object.keys(base).join('').length - base.type.length - key.length;
    const value = '😀'.repeat(Math.floor(size / 2)) + 'a'.repeat(size % 2);
    compile({ ...base, default: { [key]: value } });
    rejects({ ...base, default: { [key]: value + 'a' } }, 'limit', 'type', '/type');
    rejects({ ...base, default: { [key + 'x']: null } }, 'limit', 'default', '/default');
    // Capacity rejection must precede enumeration, allocation and any later schema error.
    rejects({ ...record({}), default: Array(2 ** 32 - 1), z: true }, 'limit', 'default', '/default');
  });

  it('bounds JSON nesting separately from local and reference-expanded schema height', () => {
    const annotation = (depth: number) => {
      let value: unknown = null;
      for (let i = 1; i < depth; i++) value = [value];
      return { ...record({}), default: value };
    };
    compile(annotation(Limit.jsonDepth));
    rejects(annotation(Limit.jsonDepth + 1), 'limit', 'default', '/default' + '/0'.repeat(Limit.jsonDepth - 1));
    const depth = (n: number) => ({
      ...record({ x: nest(15, ref('Part')) }),
      $defs: { Part: nest(n, scalar()) },
    });
    compile(depth(16));
    rejects(depth(17), 'limit', '$ref', at.repeat(16) + '/$ref');
    // A source chain using items adds only one JSON level per schema.
    let deep: unknown = scalar();
    for (let i = 0; i < Limit.nesting; i++) deep = list(deep);
    rejects(field(deep), 'limit', 'items', at + '/items'.repeat(Limit.nesting));
  });

  it('caps schema nodes, definitions, chain height and actual path length', () => {
    expect(Object.keys(compile(record(named(Limit.schemas - 1, scalar))).coreSchema)).toHaveLength(Limit.schemas - 1);
    rejects(record(named(Limit.schemas, scalar)), 'limit', 'p4095', '/properties/p4095');
    compile({ ...record({}), $defs: named(Limit.definitions, scalar) });
    rejects({ ...record({}), $defs: named(Limit.definitions + 1, scalar) }, 'limit', '$defs', '/$defs');
    compile(chain(Limit.references));
    rejects(chain(Limit.references + 1), 'limit', '$ref', at + '/$ref');
    // Independent 1-hop references across nested properties do not form one chain and retain full refTrace.
    const nestedDefs = (leaf: Record<string, unknown>) => {
      const defs: Record<string, unknown> = {};
      for (let i = Limit.references; i >= 0; i--) {
        defs['D' + i] = i === Limit.references ? record({ leaf }) : record({ next: ref('D' + (i + 1)) });
      }
      return { ...record({ next: ref('D0') }), $defs: defs };
    };
    compile(nestedDefs(scalar()));
    const expectedTrace = [
      '/properties/next/$ref',
      ...Array.from({ length: Limit.references }, (_, i) => '/$defs/D' + i + '/properties/next/$ref'),
    ];
    rejects(
      nestedDefs({ ...scalar(), maxLength: -1 }),
      'schema',
      'maxLength',
      '/$defs/D' + Limit.references + '/properties/leaf/maxLength',
      expectedTrace,
    );
    const key = 'k'.repeat(Limit.name);
    const paths = (length: number) => ({
      ...record({ [key]: nest(15, ref('Part'), key) }),
      $defs: { Part: nest(15, record({ ['a'.repeat(length)]: scalar() }), key) },
    });
    const length = Limit.path - 31 * (Limit.name + 1);
    const result = compile(paths(length));
    expect(Math.max(...Object.keys(result.coreSchema).map((key) => key.length))).toBe(Limit.path);
    const name = 'a'.repeat(length + 1);
    rejects(
      paths(length + 1),
      'limit',
      name,
      '/$defs/Part' + ('/properties/' + key).repeat(15) + '/properties/' + name,
      [('/properties/' + key).repeat(16) + '/$ref'],
    );
  });

  it('charges each expanded occurrence and refuses a small exponential DAG', () => {
    // Root plus 127 records of 128 nodes each, plus 127 leaves.
    const fan = (extra: number) => ({
      ...record({ ...named(127, () => ref('Part')), ...named(extra, scalar, 'z') }),
      $defs: { Part: record(named(127, scalar)) },
    });
    expect(Object.keys(compile(fan(127)).coreSchema)).toHaveLength(Limit.expanded - 1);
    rejects(fan(128), 'limit', 'z0127', '/properties/z0127');
    const defs: Record<string, unknown> = { d0: scalar() };
    for (let i = 1; i <= 15; i++) defs['d' + i] = record({ a: ref('d' + (i - 1)), b: ref('d' + (i - 1)) });
    const error = overflow({ ...field(ref('d15')), $defs: defs });
    expect(error?.keyword).toBe('$ref');
  });

  it('bounds reference follows even when each use emits just one field', () => {
    const count = Limit.expanded / Limit.references;
    const fan = (uses: number) => ({
      ...record(named(uses, () => ref('d0'))),
      $defs: chain(Limit.references).$defs,
    });
    expect(Object.keys(compile(fan(count)).coreSchema)).toHaveLength(count);
    rejects(fan(count + 1), 'limit', '$ref', '/properties/p1024/$ref');
  });

  it('charges repeated annotations, expression text and expanded paths before emitting', () => {
    const uses = 8;
    const size = Limit.output / uses - 'p0000'.length - 'title'.length;
    const annotated = (length: number) => ({
      ...record(named(uses, () => ref('Part'))),
      $defs: { Part: { ...scalar(), title: 'a'.repeat(length) } },
    });
    compile(annotated(size));
    rejects(annotated(size + 1), 'limit', '$ref', '/properties/p0007/$ref');
    const rule = '1'.padEnd(Limit.expression);
    compile(field(extended({ rule }, 'number')));
    rejects(field(extended({ rule: rule + ' ' }, 'number')), 'limit', FieldMetadataKey.Rule, at + '/x-welltaut/rule');
    const validations = Array.from({ length: Limit.validations }, () => ({
      rule: ValidationRuleName.Required,
      message: 'required field',
    }));
    compile(field(extended({ validations })));
    rejects(
      field(extended({ validations: [...validations, { rule: 'true', message: 'x' }] })),
      'limit',
      FieldMetadataKey.Validations,
      at + '/x-welltaut/validations',
    );
    const calculated = (n: number) => ({
      ...record(named(n, () => ref('Sum'))),
      $defs: { Sum: extended({ rule }, 'number') },
    });
    const count = Math.floor(Limit.output / (rule.length + 'p0000'.length));
    expect(Object.keys(compile(calculated(count)).coreSchema)).toHaveLength(count);
    rejects(calculated(count + 1), 'limit', '$ref', '/properties/p' + count + '/$ref');
  });

  it('bounds enums and stops at a single deterministic issue', () => {
    const enumeration = (n: number) => ({
      ...scalar(),
      enum: Array.from({ length: n }, (_, i) => String(i)),
    });
    compile(field(enumeration(Limit.enumeration)));
    rejects(
      record({
        a: enumeration(Limit.enumeration + 1),
        ...named(500, () => ({ ...scalar(), maxLength: -1 })),
      }),
      'limit',
      'enum',
      '/properties/a/enum',
    );
    rejects(
      record(named(1000, () => ({ ...scalar(), unsupported: true }))),
      'keyword',
      'unsupported',
      '/properties/p0000/unsupported',
    );
  });
});

describe('complete instance budgets', () => {
  it('counts strings and property names across the whole operation', () => {
    const { check } = compile(field(list(scalar())));
    const block = '😀'.repeat(524_288);
    const x = [...Array<string>(15).fill(block), block.slice(2) + 'a'];
    expect(check({ x })).toEqual([]);
    issue(check({ x: [...x, 'b'] }), 'limit', 'type', at + '/items/type', '/x/16');
    issue(check({ ['k'.repeat(Limit.key + 1)]: true }), 'limit', 'type', '/type', '');
    expect(check({ x: [] })).toEqual([]);
  });

  it('bounds dense arrays and charges every container and element', { timeout: 30_000 }, () => {
    const { check } = compile(record(named(100, () => list({ type: 'boolean' }))));
    const data = named(100, (i) => Array<boolean>(i === 99 ? Limit.array - 101 : Limit.array).fill(false));
    expect(check(data)).toEqual([]);
    data.p0099 = Array<boolean>(Limit.array - 100).fill(false);
    issue(check(data), 'limit', 'type', '/properties/p0099/type', '/p0099');
    issue(
      check({ p0000: Array<boolean>(Limit.array + 1).fill(true) }),
      'limit',
      'type',
      '/properties/p0000/type',
      '/p0000',
    );
  });

  it('respects the cumulative Core row limit across collections', () => {
    const count = EngineLimit.MaxTotalCollectionRows / Limit.array;
    const { check } = compile(record(named(count + 1, () => list(record({})))));
    const rows = named(count, () => Array.from({ length: Limit.array }, () => ({})));
    expect(check(rows)).toEqual([]);
    issue(check({ ...rows, p0010: [{}] }), 'limit', 'items', '/properties/p0010/items', '/p0010');
  });
});

it('does not charge private analysis prefixes to detached definition paths', () => {
  const key = 'x'.repeat(Limit.name);
  const source = nest(16, ref('Part'), key);
  const part = nest(15, record({ ['a'.repeat(96)]: extended({ rule: '"ok"' }) }), key);
  compile({ ...record({}), $defs: { Unused: source, Part: part } });
});
