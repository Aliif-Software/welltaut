import fc from 'fast-check';
import { expect, it } from 'vitest';

import { CommandType, type EngineValue, ErrorCode, PrecisionMode, WtEngine } from '../src';

const integer = fc.integer({ min: -99, max: 99 });
const recipe = fc.record({
  first: integer,
  branches: fc.array(fc.record({ index: fc.nat(), value: fc.option(integer) }), { maxLength: 24 }),
  doublings: fc.integer({ min: 0, max: 64 }),
  depth: fc.integer({ min: 0, max: 256 }),
  backEdge: fc.nat(),
});
type Recipe = typeof recipe extends fc.Arbitrary<infer T> ? T : never;

// Generate a small, shrinkable recipe. Never expand or print the resulting graph.
function buildGraph({ first, branches, doublings, depth, backEdge }: Recipe) {
  const leaf: EngineValue[] = [first, null];
  let root = leaf;
  let sum = BigInt(first);
  let count = 1n;
  let min = first;
  let max = first;
  const nodes = [{ root, sum, count }];
  for (const { index, value } of branches) {
    const child = nodes[index % nodes.length];
    if (!child) throw new Error('Missing child');
    root = [root, child.root, value];
    sum += child.sum + BigInt(value ?? 0);
    count += child.count;
    if (value !== null) {
      count++;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    nodes.push({ root, sum, count });
  }
  for (let i = 0; i < doublings; i++) root = [root, root];
  sum <<= BigInt(doublings);
  count <<= BigInt(doublings);
  for (let i = 0; i < depth; i++) root = [root];
  const ancestor = nodes[backEdge % (nodes.length + 1)]?.root ?? root;
  return { root, leaf, ancestor, sum, count, min, max };
}

it('rejects cycles atomically and aggregates each occurrence in deep shared arrays', () => {
  fc.assert(
    fc.property(recipe, (input) => {
      const { root, leaf, ancestor, sum, count, min, max } = buildGraph(input);
      const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
      try {
        engine.compile({
          x: { value: [] },
          count: { rule: 'COUNT(x)' },
          sum: { rule: 'SUM(x)' },
          avg: { rule: 'AVG(x)' },
          ratio: { rule: 'SUM(x) / COUNT(x)' },
          min: { rule: 'MIN(x)' },
          max: { rule: 'MAX(x)' },
        });
        const write = () => engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: root });
        leaf.push(ancestor);
        expect(write).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
        expect(engine.exportState().values.x).toEqual([]);
        leaf.pop();
        write();

        const { values, errors } = engine.exportState();
        expect(values.min).toBe(String(min));
        expect(values.max).toBe(String(max));
        if (count > BigInt(Number.MAX_SAFE_INTEGER)) {
          for (const path of ['count', 'sum', 'avg']) {
            expect(errors[path]?.code).toBe(ErrorCode.EvalNumericOverflow);
          }
        } else {
          expect(errors).toEqual({});
          expect(values.count).toBe(String(count));
          expect(values.sum).toBe(String(sum));
          expect(values.avg).toBeTypeOf('string');
          expect(values.avg).toBe(values.ratio);
        }
      } finally {
        engine.destroy();
      }
    }),
    {
      seed: 20261223,
      numRuns: 100,
      examples: [
        [{ first: 1, branches: [], doublings: 52, depth: 10_000, backEdge: 1 }],
        [{ first: 1, branches: [], doublings: 53, depth: 0, backEdge: 0 }],
      ],
    },
  );
});
