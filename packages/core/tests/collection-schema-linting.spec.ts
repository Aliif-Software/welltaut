import { describe, expect, it } from 'vitest';

import { SchemaLintCode, lintSchema } from '../src';

describe('collection schema linting', () => {
  it('catches itemSchema undefined deps/cycles, wildcard cycles, and avoids false-positive UNUSED_COMPUTED in lintSchema()', () => {
    const itemLint = lintSchema({
      items: {
        collection: {
          itemSchema: {
            a: { rule: 'b + missing' },
            b: { rule: 'a' },
          },
        },
      },
    });
    expect(itemLint.ok).toBe(false);
    expect(itemLint.issues.some((i) => i.code === SchemaLintCode.UndefinedDependency)).toBe(true);
    expect(itemLint.issues.some((i) => i.code === SchemaLintCode.CycleDetected)).toBe(true);

    const wildcardCycle = lintSchema({
      items: { collection: { itemSchema: { price: { value: 1 } } } },
      'items[0].price': { rule: 'total * 0.5' },
      total: { rule: 'SUM(items[*].price)' },
    });
    expect(wildcardCycle.ok).toBe(false);
    expect(wildcardCycle.issues.some((i) => i.code === SchemaLintCode.CycleDetected)).toBe(true);

    const noFalseUnused = lintSchema({
      rate: { value: 2 },
      sharedFactor: { rule: 'rate * 10' },
      limitCheck: { rule: 'rate + 5' },
      input: { value: 1, validations: [{ rule: 'value <= limitCheck', message: 'over' }] },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 1 },
            sub: { rule: 'qty * sharedFactor' },
          },
        },
      },
      'items[0].qty': { value: 2 },
      'items[0].sub': { rule: 'qty * sharedFactor' },
      grandTotal: { rule: 'SUM(items[*].sub)' },
    });
    const unusedPaths = noFalseUnused.issues
      .filter((i) => i.code === SchemaLintCode.UnusedComputed)
      .map((i) => i.path);
    expect(unusedPaths).toEqual(['grandTotal']);
  });
});
