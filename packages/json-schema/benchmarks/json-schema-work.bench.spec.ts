import { describe, expect, it } from 'vitest';

import { compileJsonSchema } from '../src';
import { Limit } from '../src/limits';
import { compile, extended, field, list, record, ref } from '../tests/fixtures';
import { measure, type Work } from './work';

const sizes = [256, 1024, 4096];
const widths = [64, 256, 1024];
const timeout = 30_000;
const scalar = () => ({ type: 'number' });
const name = (i: number) => 'p' + String(i).padStart(4, '0');
function fields(n: number, make: (i: number) => unknown) {
  const keys = Array.from({ length: n }, (_, i) => i);
  let state = 23017;
  for (let i = n - 1; i > 0; i--) {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    const other = state % (i + 1);
    const a = keys.at(i) ?? 0;
    keys[i] = keys.at(other) ?? 0;
    keys[other] = a;
  }
  return Object.fromEntries(keys.map((i) => [name(i), make(i)]));
}
function count(label: string, n: number, schema: unknown) {
  const { value, work } = measure(label, n, () => compileJsonSchema(schema));
  if (!value.ok) throw new Error(JSON.stringify(value.issues));
  return work;
}

function linear(values: Work[]) {
  for (const [i, value] of values.entries()) {
    const prior = values[i - 1];
    if (!prior) continue;
    for (const key of Object.keys(value) as (keyof Work)[]) {
      if (key === 'comparisons' || key === 'comparedUnits') continue;
      expect(value[key], key + ' #' + i).toBeLessThanOrEqual(5 * prior[key]);
    }
  }
}

function sorting(work: Work, n: number) {
  const denominator = n * Math.ceil(Math.log2(n + 1));
  expect(work.comparisons).toBeGreaterThanOrEqual(n - 1);
  expect(work.comparisons / denominator).toBeLessThan(5);
  expect(work.comparedUnits / denominator).toBeLessThan(25);
}

describe('separate compile and check work', { timeout }, () => {
  it('counts source nodes and key comparisons at fixed depth', () => {
    linear(
      sizes.map((n) => {
        const work = count('source', n, record(fields(n - 1, scalar)));
        expect(work.schemas).toBe(n);
        expect(work.graphVisits).toBe(n);
        expect(work.visits).toBe(5 + (n - 1) * 2);
        expect(work.units).toBe(
          'typeobjectpropertiesrequiredadditionalProperties'.length +
            (n - 1) * 'p0000typenumber'.length,
        );
        expect(work.emitted).toBe(n - 1);
        expect(work.pathUnits).toBe((n - 1) * name(0).length);
        expect(work.refs).toBe(0);
        expect(work.analysisEdges).toBe(0);
        sorting(work, n);
        return work;
      }),
    );
  });

  it.each([false, true])(
    'isolates path, expression and expansion costs with nested collections %s',
    (nested) => {
      const rule = 'qty * 2';
      const items = () => record({ qty: scalar(), double: extended({ rule }, 'number') });
      linear(
        widths.map((n) => {
          const schema = nested
            ? {
                ...record(fields(n, () => ref('Section'))),
                $defs: { Section: list(record({ items: list(items()) })) },
              }
            : record({ qty: scalar(), ...fields(n, () => extended({ rule }, 'number')) });
          const work = count(nested ? 'nested' : 'flat', n, schema);
          const perUse = nested
            ? ['p0000', 'p0000[*].items', 'p0000[*].items[*].qty', 'p0000[*].items[*].double']
            : ['p0000'];
          const paths = perUse.join('').length * n + (nested ? 0 : 'qty'.length);
          expect(work.paths).toBe(perUse.length * n + (nested ? 0 : 1));
          expect(work.pathUnits).toBe(paths);
          expect(work.emitted).toBe(work.paths);
          expect(work.outputUnits).toBe(paths + rule.length * n);
          expect(work.analysisEdges).toBe(n);
          expect(work.expanded).toBe(nested ? 6 * n + 1 : n + 2);
          expect(work.links).toBe(nested ? n : 0);
          expect(work.refs).toBe(nested ? n : 0);
          sorting(work, n);
          return work;
        }),
      );
    },
  );

  it('bounds memoized reference resolution separately from expanded output', () => {
    for (const n of [4, 8, 16]) {
      const $defs = Object.fromEntries(
        Array.from({ length: n }, (_, i) => ['d' + i, i === n - 1 ? scalar() : ref('d' + (i + 1))]),
      );
      const work = count('chain', n, { ...field(ref('d0')), $defs });
      expect(work.expanded).toBe(2);
      expect(work.schemas).toBe(n + 2);
      expect(work.links).toBe(n);
      expect(work.refs).toBe(n);
      expect(work.graphVisits).toBe(work.schemas + n);
      expect(work.emitted).toBe(1);
    }
    linear(
      [8, 32, 127].map((uses) => {
        const n = 1 + 128 * uses;
        const source = {
          ...record(fields(uses, () => ref('Group'))),
          $defs: { Group: record(fields(127, scalar)) },
        };
        const work = count('fan-out', n, source);
        expect(work.expanded).toBe(n);
        expect(work.schemas).toBe(129 + uses);
        expect(work.refs).toBe(uses);
        expect(work.graphVisits).toBe(work.schemas + uses);
        expect(work.emitted).toBe(n - 1);
        expect(work.pathUnits).toBe(uses * (5 + 127 * 11));
        return work;
      }),
    );
  });

  it.each([true, false])(
    'uses one tagged key per examined primitive, late duplicate %s',
    (duplicate) => {
      const { check } = compile(field({ ...list({ type: 'string' }), uniqueItems: true }));
      const prefix = 'common-prefix-'.padEnd(250, 'a');
      linear(
        sizes.map((n) => {
          const x = Array.from(
            { length: n },
            (_, i) => prefix + name(duplicate && i === n - 1 ? 0 : i),
          );
          const { value, work } = measure(duplicate ? 'late duplicate' : 'unique', n, () =>
            check({ x }),
          );
          if (duplicate)
            expect(value).toMatchObject([{ code: 'unique', instancePointer: '/x/' + (n - 1) }]);
          else expect(value).toEqual([]);
          expect(work.attempts).toBe(n);
          expect(work.inserts).toBe(n - (duplicate ? 1 : 0));
          expect(work.uniqueUnits).toBe(n * (1 + prefix.length + name(0).length));
          expect(work.visits).toBe(n + 2);
          return work;
        }),
      );
    },
  );

  it('shares the analysis budget across disconnected definitions', () => {
    const $defs = {
      Line: record({ qty: scalar(), total: extended({ rule: 'qty * 2' }, 'number') }),
      Group: record(fields(128, () => ref('Line'))),
      ...fields(64, () => record({ data: ref('Group') })),
    };
    const { value, work } = measure('disconnected expansion', 64, () =>
      compileJsonSchema({ ...record({}), $defs }),
    );
    expect(value).toMatchObject({ ok: false, issues: [{ code: 'limit' }] });
    expect(work.graphVisits).toBe(work.schemas + work.links);
    expect(work.contextVisits).toBeLessThanOrEqual(work.schemas + work.links);
    expect(work.traversal).toBeLessThan(2 * Limit.expanded);
    expect(work.paths).toBe(0);
    expect(work.emitted).toBe(0);
    expect(work.parses).toBe(0);
  });

  it('never materializes an over-budget subtree or starts Core expression analysis', () => {
    const dag: Record<string, unknown> = { D0: scalar() };
    for (let i = 1; i <= 15; i++)
      dag['D' + i] = record({ a: ref('D' + (i - 1)), b: ref('D' + (i - 1)) });
    let deep: unknown = null;
    for (let i = 0; i < 20_000; i++) deep = [deep];
    const cases: [string, unknown, number][] = [
      ['DAG', { ...field(ref('D15')), $defs: dag }, 256],
      ['depth', { ...record({}), default: deep }, Limit.jsonDepth + 2],
      ['nodes', { ...record({}), default: Array(Limit.sourceNodes).fill(0) }, 4],
      ['units', { ...record({}), default: 'x'.repeat(Limit.sourceUnits) }, 4],
      [
        'output',
        {
          ...record(fields(16, () => ref('Large'))),
          $defs: { Large: { ...scalar(), title: 'x'.repeat(Limit.sourceUnits / 2) } },
        },
        50,
      ],
      ['expression', field(extended({ rule: '1'.padEnd(Limit.expression + 1) })), 12],
      [
        'all expressions',
        {
          ...record(fields(2048, () => ref('Sum'))),
          $defs: { Sum: extended({ rule: '1'.padEnd(Limit.expression) }, 'number') },
        },
        4200,
      ],
      [
        'diagnostics',
        record(
          fields(1024, (i) =>
            i ? { type: 'string', minLength: -1 } : { type: 'integer', enum: Array(257).fill(0) },
          ),
        ),
        3400,
      ],
    ];
    for (const [label, source, max] of cases) {
      const { value, work } = measure('reject ' + label, max, () => compileJsonSchema(source));
      expect(value, label).toMatchObject({ ok: false, issues: [{ code: 'limit' }] });
      expect(work.visits, label).toBeLessThanOrEqual(max);
      expect(work.units, label).toBeLessThanOrEqual(Limit.sourceUnits);
      if (label === 'DAG') expect(work.graphVisits).toBeLessThan(100);
      expect(work.paths, label).toBe(0);
      expect(work.emitted, label).toBe(0);
      expect(work.parses, label).toBe(0);
    }
  });
});
