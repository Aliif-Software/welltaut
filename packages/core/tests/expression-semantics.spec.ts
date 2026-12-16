import { describe, expect, it } from 'vitest';

import { ErrorCode, Parser, Evaluator, FunctionRegistry, TimeZone, WtEngine } from '../src';

describe('expression semantics', () => {
  it('allows explicitly parenthesized comparisons on the left while rejecting unparenthesized chaining', () => {
    const parser = new Parser();
    expect(parser.parse('(a == b) == true').ok).toBe(true);
    expect(parser.parse('(a > 0) != (b > 0)').ok).toBe(true);
    expect(parser.parse('true == (a == b)').ok).toBe(true);
    expect(parser.parse('a == b == c').ok).toBe(false);
    expect(parser.parse('a > b > c').ok).toBe(false);
  });

  it('keeps exact aggregates independent of order and preserves small divisors', () => {
    const parser = new Parser();
    const evaluator = new Evaluator(
      FunctionRegistry.createWithBuiltins(),
      undefined,
      undefined,
      {},
    );
    for (const [expression, value] of [
      ['SUM(6e8, 6e8, -5e8)', '700000000'],
      ['SUM(6e8, -5e8, 6e8)', '700000000'],
      ['AVG(6e8, 6e8)', '600000000'],
      ['AVG(6e8, 6e8, -6e8)', '200000000'],
      ['AVG(-6e8, 6e8, 6e8)', '200000000'],
      ['1 / 0.0000004', '2500000'],
      ['1 / 0.0000005', '2000000'],
    ] as const) {
      const parsed = parser.parse(expression);
      if (!parsed.ok) throw new Error(parsed.error.message);
      expect(evaluator.evaluate(parsed.node, {})).toEqual({ ok: true, value, decimal: true });
    }
  });

  it('bounds TODAY() and isolates $item.index', () => {
    // TODAY() bounds in UTC and non-UTC IANA zones
    const yearNeg = new WtEngine({
      clock: () => Date.parse('-000001-06-15T12:00:00Z'),
      timeZone: TimeZone.Utc,
    });
    yearNeg.compile({ d: { rule: 'TODAY()' } });
    expect(yearNeg.getBlackboard().get('d')?.kind).toBe('error');

    const yearZeroUtc = new WtEngine({
      clock: () => Date.parse('0000-06-15T12:00:00Z'),
      timeZone: TimeZone.Utc,
    });
    yearZeroUtc.compile({ d: { rule: 'TODAY()' } });
    expect(yearZeroUtc.getBlackboard().get('d')).toEqual({ kind: 'value', value: '0000-06-15' });

    const yearZeroNy = new WtEngine({
      clock: () => Date.parse('0000-06-15T12:00:00Z'),
      timeZone: 'America/New_York',
    });
    yearZeroNy.compile({ d: { rule: 'TODAY()' } });
    expect(yearZeroNy.getBlackboard().get('d')).toEqual({ kind: 'value', value: '0000-06-15' });

    const yearOver = new WtEngine({
      clock: () => Date.parse('+010000-01-01T12:00:00Z'),
      timeZone: TimeZone.Utc,
    });
    yearOver.compile({ d: { rule: 'TODAY()' } });
    expect(yearOver.getBlackboard().get('d')?.kind).toBe('error');

    // $item.index does not leak into ANY / ALL / SUM_IF / COUNT_IF element scope
    const itemEngine = new WtEngine();
    itemEngine.compile({
      groups: {
        collection: {
          itemSchema: {
            nums: { value: [10, 20] },
            check: { rule: 'ANY(nums, $item.index == 2)' },
          },
        },
      },
      'groups[2].nums': { value: [10, 20] },
      'groups[2].check': { rule: 'ANY(nums, $item.index == 2)' },
    });
    const leakNode = itemEngine.getBlackboard().get('groups[2].check');
    expect(leakNode?.kind).toBe('error');
    if (leakNode?.kind === 'error') {
      expect(leakNode.error.code).toBe(ErrorCode.EvalNullAccess);
    }
  });
});
