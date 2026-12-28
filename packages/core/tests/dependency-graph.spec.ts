import { describe, it, expect, beforeEach } from 'vitest';

import { DependencyGraph, extractDependencies, wildcardMatcher } from '../src/graph/dependency-graph';
import { Parser } from '../src/parser/parser';

describe('DependencyGraph', () => {
  let graph: DependencyGraph;

  beforeEach(() => {
    graph = new DependencyGraph();
  });

  describe('basic operations', () => {
    it('should register dependencies', () => {
      graph.register('Total', ['Price', 'Tax']);

      expect(graph.hasPath('Total')).toBe(true);
      expect(graph.getDependencies('Total')).toContain('Price');
      expect(graph.getDependencies('Total')).toContain('Tax');
    });

    it('should return empty array for unknown path', () => {
      expect(graph.getDependencies('Unknown')).toEqual([]);
    });

    it('should check if path exists', () => {
      graph.register('A', ['B']);

      expect(graph.hasPath('A')).toBe(true);
      expect(graph.hasPath('B')).toBe(false); // B is a dependency, not a target
    });

    it('should replace dependencies when re-registering same target', () => {
      graph.register('X', ['A']);
      expect(graph.getDependencies('X')).toEqual(['A']);

      graph.register('X', ['B']);
      const deps = graph.getDependencies('X');
      expect(deps).toEqual(['B']);
      expect(deps).not.toContain('A');
    });
  });

  describe('execution plan', () => {
    it('should create plan for single change', () => {
      graph.register('Total', ['Price', 'Tax']);

      const plan = graph.getExecutionPlan(['Price']);

      expect(plan).toContain('Total');
    });

    it('should order dependencies before dependents', () => {
      // A -> B -> C (C depends on B, B depends on A)
      graph.register('B', ['A']);
      graph.register('C', ['B']);

      const plan = graph.getExecutionPlan(['A']);

      // A must come before B, B before C
      const indexA = plan.indexOf('A');
      const indexB = plan.indexOf('B');
      const indexC = plan.indexOf('C');

      expect(indexA).toBeLessThan(indexB);
      expect(indexB).toBeLessThan(indexC);
    });

    it('should handle multiple dependents', () => {
      // Both B and C depend on A
      graph.register('B', ['A']);
      graph.register('C', ['A']);

      const plan = graph.getExecutionPlan(['A']);

      expect(plan).toContain('B');
      expect(plan).toContain('C');
      expect(plan.indexOf('A')).toBeLessThan(plan.indexOf('B'));
      expect(plan.indexOf('A')).toBeLessThan(plan.indexOf('C'));
    });

    it('should return only affected nodes', () => {
      graph.register('A', ['X']);
      graph.register('B', ['Y']);

      const plan = graph.getExecutionPlan(['X']);

      expect(plan).toContain('A');
      expect(plan).not.toContain('B');
    });

    it('counts a shared static and wildcard edge once when planning multiple changes', () => {
      const price = 'orders[0].lines[0].price';
      const other = 'orders[1].lines[0].price';
      const all = 'orders[*].lines[*].price';
      const local = 'orders[0].lines[*].price';
      graph.register('total', [all, local, price]);
      graph.register('net', ['total', other]);
      graph.replaceWildcardEdges(all, [price, other]);

      expect(graph.getExecutionPlan(['net', price, other, price])).toEqual([price, other, 'total', 'net']);
      expect(graph.getExecutionPlan([price])).toEqual([price, 'total', 'net']);
    });
  });

  describe('cycle detection', () => {
    it('should detect simple cycle', () => {
      // A -> B -> A
      graph.register('B', ['A']);
      graph.register('A', ['B']); // Creates cycle

      const cycles = graph.detectCycles();

      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toContain('A');
      expect(cycles[0]).toContain('B');
    });

    it('should detect cycle of three nodes', () => {
      // A -> B -> C -> A
      graph.register('B', ['A']);
      graph.register('C', ['B']);
      graph.register('A', ['C']);

      const cycles = graph.detectCycles();

      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toHaveLength(3);
    });

    it('should return empty array when no cycles', () => {
      graph.register('B', ['A']);
      graph.register('C', ['B']);

      const cycles = graph.detectCycles();

      expect(cycles).toHaveLength(0);
    });

    it('should detect self-reference', () => {
      graph.register('A', ['A']);

      const cycles = graph.detectCycles();

      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toEqual(['A']);
    });
  });

  describe('dynamic edges', () => {
    it('should track wildcard paths', () => {
      graph.register('Total', ['Items[*].Price']);

      expect(graph.hasPath('Total')).toBe(true);
    });

    it('should expand wildcards', () => {
      graph.register('Total', ['Items[*].Price']);

      graph.replaceWildcardEdges('Items[*].Price', ['Items[0].Price', 'Items[1].Price', 'Items[2].Price']);

      const plan = graph.getExecutionPlan(['Items[0].Price']);
      expect(plan).toContain('Total');
    });

    it('should reset dynamic edges', () => {
      graph.register('Total', ['Items[*].Price']);
      graph.replaceWildcardEdges('Items[*].Price', ['Items[0].Price']);

      // Verify it works before reset
      let plan = graph.getExecutionPlan(['Items[0].Price']);
      expect(plan).toContain('Total');

      graph.resetDynamic();

      // After reset, dynamic edges should be cleared
      // Total should NOT be in plan because wildcard expansion was reset
      plan = graph.getExecutionPlan(['Items[0].Price']);
      expect(plan).not.toContain('Total');

      // But if we re-expand the wildcard, it should work again
      graph.replaceWildcardEdges('Items[*].Price', ['Items[0].Price']);
      plan = graph.getExecutionPlan(['Items[0].Price']);
      expect(plan).toContain('Total');
    });
  });

  describe('reset', () => {
    it('should clear dynamic edges on reset', () => {
      graph.register('A', ['B']);
      graph.replaceWildcardEdges('B', ['B1', 'B2']);

      graph.resetDynamic();

      // Static edges remain
      expect(graph.hasPath('A')).toBe(true);
    });
  });

  describe('incremental reverse edges and getDependents', () => {
    it('maintains reverse edges across register, re-register, unregister, and clone', () => {
      graph.register('B', ['A']);
      graph.register('C', ['A', 'B']);

      expect(graph.getDependents('A').sort()).toEqual(['B', 'C']);
      expect(graph.getDependents('B')).toEqual(['C']);
      expect(graph.getDependents('C')).toEqual([]);

      // Re-registering B to depend on D removes A -> B reverse edge
      graph.register('B', ['D']);
      expect(graph.getDependents('A')).toEqual(['C']);
      expect(graph.getDependents('D')).toEqual(['B']);

      // Clone isolates subsequent mutations
      const cloned = graph.clone();
      graph.unregister('C');
      expect(graph.getDependents('A')).toEqual([]);
      expect(graph.getDependents('B')).toEqual([]);
      expect(cloned.getDependents('A')).toEqual(['C']);
      expect(cloned.getDependents('B')).toEqual(['C']);
    });

    it('tracks dynamic wildcard reverse edges across replace, add, remove, clearPrefix, and resetDynamic', () => {
      graph.register('Total', ['Items[*].Price']);
      graph.register('DiscountTotal', ['Items[*].Price', 'Items[0].Price']);

      graph.replaceWildcardEdges('Items[*].Price', ['Items[0].Price', 'Items[1].Price']);
      expect(graph.getDependents('Items[0].Price').sort()).toEqual(['DiscountTotal', 'Total']);
      expect(graph.getDependents('Items[1].Price').sort()).toEqual(['DiscountTotal', 'Total']);

      // Incremental add/remove preserves overlapping static edge Items[0].Price -> DiscountTotal
      graph.addWildcardEdge('Items[*].Price', 'Items[2].Price');
      expect(graph.getExecutionPlan(['Items[2].Price'])).toContain('Total');

      graph.removeWildcardEdge('Items[*].Price', 'Items[0].Price');
      expect(graph.getExecutionPlan(['Items[0].Price'])).toContain('DiscountTotal');
      expect(graph.getExecutionPlan(['Items[0].Price'])).not.toContain('Total');

      // Clearing prefix removes dynamic buckets without losing static edges
      graph.clearDynamicEdgesForPrefix('Items[');
      expect(graph.getExecutionPlan(['Items[1].Price'])).toEqual(['Items[1].Price']);
      expect(graph.getExecutionPlan(['Items[0].Price'])).toEqual(['Items[0].Price', 'DiscountTotal']);
    });

    it('clears concrete row prefixes and respects path boundaries in clearDynamicEdgesForPrefix', () => {
      graph.register('ItemsTotal', ['items[*].price']);
      graph.register('ExtraTotal', ['itemsExtra[*].price']);
      graph.replaceWildcardEdges('items[*].price', ['items[0].price', 'items[1].price']);
      graph.replaceWildcardEdges('itemsExtra[*].price', ['itemsExtra[0].price']);

      graph.clearDynamicEdgesForPrefix('items[0]');
      expect(graph.getExecutionPlan(['items[0].price'])).toEqual(['items[0].price']);
      expect(graph.getExecutionPlan(['items[1].price'])).toEqual(['items[1].price', 'ItemsTotal']);
      expect(graph.getExecutionPlan(['itemsExtra[0].price'])).toEqual(['itemsExtra[0].price', 'ExtraTotal']);

      graph.clearDynamicEdgesForPrefix('items');
      expect(graph.getExecutionPlan(['items[1].price'])).toEqual(['items[1].price']);
      expect(graph.getExecutionPlan(['itemsExtra[0].price'])).toEqual(['itemsExtra[0].price', 'ExtraTotal']);
    });

    it('plans single-branch updates incrementally on large graphs', () => {
      for (let i = 0; i < 5000; i += 1) {
        graph.register(`Out${i}`, [`In${i}`]);
      }

      const plan = graph.getExecutionPlan(['In42']);
      expect(plan).toEqual(['In42', 'Out42']);
    });
  });
});

describe('extractDependencies', () => {
  const parser = new Parser();

  it('should extract simple identifier', () => {
    const result = parser.parse('Price');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps).toContain('Price');
    }
  });

  it('should extract multiple identifiers', () => {
    const result = parser.parse('Price * Tax');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps).toContain('Price');
      expect(deps).toContain('Tax');
    }
  });

  it('should extract member expression', () => {
    const result = parser.parse('Address.City');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps).toContain('Address.City');
    }
  });

  it('should extract index expression', () => {
    const result = parser.parse('Items[0]');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps).toContain('Items[0]');
    }
  });

  it('should extract wildcard expression', () => {
    const result = parser.parse('Items[*].Price');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps).toContain('Items[*].Price');
    }
  });

  it('should extract dependencies from function args', () => {
    const result = parser.parse('ABS(Price)');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps).toContain('Price');
    }
  });

  it('should not include duplicates', () => {
    const result = parser.parse('Price + Price');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps.filter((d) => d === 'Price')).toHaveLength(1);
    }
  });

  it('should handle complex expression', () => {
    const result = parser.parse('(Price * Quantity) + Tax');
    expect(result.ok).toBe(true);

    if (result.ok) {
      const deps = extractDependencies(result.node);
      expect(deps).toContain('Price');
      expect(deps).toContain('Quantity');
      expect(deps).toContain('Tax');
    }
  });

  it('matches canonical indices in trailing and nested wildcard patterns while rejecting padded indices', () => {
    const special = wildcardMatcher('x+(a)[*].literal?$');
    expect(special('x+(a)[9].literal?$')).toBe(true);
    expect(special('xa[9].literal')).toBe(false);
    const trailing = wildcardMatcher('groups[0].items[*]');
    expect(trailing('groups[0].items[0]')).toBe(true);
    expect(trailing('groups[0].items[2]')).toBe(true);
    expect(trailing('groups[0].items[02]')).toBe(false);
    expect(trailing('groups[1].items[2]')).toBe(false);

    const nested = wildcardMatcher('groups[*].items[*].price');
    expect(nested('groups[0].items[12].price')).toBe(true);
    expect(nested('groups[01].items[12].price')).toBe(false);
    expect(nested('groups[0].items[02].price')).toBe(false);
    for (const invalid of ['', '-1', '1e2', '٣', '01', '2\n', '2.1', '1][2']) {
      expect(nested(`groups[0].items[${invalid}].price`)).toBe(false);
    }
    expect(nested('groups[2].items[3].price\n')).toBe(false);
    expect(nested('groups[2].items[3')).toBe(false);
    expect(wildcardMatcher('[*][*]')('[0][27]')).toBe(true);
    expect(wildcardMatcher('x.+')('x+y')).toBe(false);
  });
});
