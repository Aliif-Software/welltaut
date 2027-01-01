import { WtEngine } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { measure, type Work } from '../benchmarks/work';
import { compileJsonSchema } from '../src';
import { extended, list, record, ref } from '../tests/fixtures';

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
  // The built client does not call the JS graph registrar during lint.
  // Materialize one instance of each emitted path and check its bound edges.
  const engine = new WtEngine();
  try {
    const concrete = { ...value.value.coreSchema };
    const nested = label === 'nested';
    for (let i = 0; i < n; i++) {
      const key = name(i);
      if (nested) {
        const fields = concrete[key]!.collection!.itemSchema;
        const items = fields.items!.collection!.itemSchema;
        const prefix = key + '[0].items';
        concrete[prefix] = fields.items!;
        concrete[prefix + '[0].qty'] = items.qty!;
        concrete[prefix + '[0].double'] = items.double!;
      }
    }
    engine.compile(concrete);
    for (let i = 0; i < n; i++) {
      const prefix = nested ? name(i) + '[0].items[0].' : '';
      expect(engine.explain(nested ? prefix + 'double' : name(i)).dependencies).toEqual([prefix + 'qty']);
    }
  } finally {
    engine.destroy();
  }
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
  it.each([false, true])('isolates path, expression and expansion costs with nested collections %s', (nested) => {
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
        expect(work.expanded).toBe(nested ? 6 * n + 1 : n + 2);
        expect(work.links).toBe(nested ? n : 0);
        expect(work.refs).toBe(nested ? n : 0);
        sorting(work, n);
        return work;
      }),
    );
  });
});
