import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  WtEngine,
  Parser,
  Evaluator,
  DependencyGraph,
  extractDependencies,
  PrecisionPolicy,
  WtSchema,
  type ChangeSet,
} from '../src';
import { HiddenValueBehavior, PrecisionMode } from '../src/core/model';

describe('E2E Integration', () => {
  let engine: WtEngine;
  let parser: Parser;

  beforeEach(() => {
    engine = new WtEngine();
    parser = new Parser();
  });

  afterEach(() => {
    engine.destroy();
  });

  describe('MVP Vertical Slice', () => {
    it('should compile schema and dispatch value change', () => {
      // Schema from final-draft.md Section 17
      const schema: WtSchema = {
        Price: { value: 100 },
        Tax: { value: 0.1 },
        Total: { rule: 'Price * Tax' },
      };

      engine.compile(schema);

      // Verify initial state
      expect(engine.getBlackboard().get('Price')).toEqual({ kind: 'value', value: 100 });
      expect(engine.getBlackboard().get('Tax')).toEqual({ kind: 'value', value: 0.1 });

      // Dispatch price change
      const changeSet = engine.dispatch({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 200,
        origin: 'USER',
      });

      // Verify ChangeSet
      expect(changeSet.changes['Price']).toBe(200);
      expect(changeSet.transactionId).toBeDefined();
      expect(changeSet.timestamp).toBeDefined();
      expect(changeSet.errors).toEqual({});
    });

    it('should notify subscribers of changes', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
      };

      engine.compile(schema);

      const changesets: ChangeSet[] = [];
      const unsubscribe = engine.subscribe((cs) => changesets.push(cs));

      engine.dispatch({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 200,
        origin: 'USER',
      });

      expect(changesets).toHaveLength(1);
      expect(changesets[0]?.changes['Price']).toBe(200);

      unsubscribe();
    });
  });

  describe('Parser + Evaluator Integration', () => {
    it('should parse and evaluate simple expression', () => {
      const schema: WtSchema = {
        A: { value: 10 },
        B: { value: 20 },
        Sum: { rule: 'A + B' },
      };

      engine.compile(schema);

      // Parse the rule
      const parseResult = parser.parse('A + B');
      expect(parseResult.ok).toBe(true);

      if (parseResult.ok) {
        // Create evaluator with engine's registry
        const evaluator = new Evaluator(engine.getFunctionRegistry());

        // Evaluate against engine's blackboard
        const context = engine.getBlackboard().snapshot();
        const evalResult = evaluator.evaluate(parseResult.node, context);

        expect(evalResult).toEqual({ ok: true, value: 30 });
      }
    });

    it('should parse and evaluate function call', () => {
      const parseResult = parser.parse('ABS(-42)');
      expect(parseResult.ok).toBe(true);

      if (parseResult.ok) {
        const evaluator = new Evaluator(engine.getFunctionRegistry());
        const evalResult = evaluator.evaluate(parseResult.node, {});

        expect(evalResult).toEqual({ ok: true, value: 42 });
      }
    });
  });

  describe('Dependency Graph Integration', () => {
    it('should extract dependencies from parsed AST', () => {
      const parseResult = parser.parse('Price * Tax + Discount');
      expect(parseResult.ok).toBe(true);

      if (parseResult.ok) {
        const deps = extractDependencies(parseResult.node);
        expect(deps).toContain('Price');
        expect(deps).toContain('Tax');
        expect(deps).toContain('Discount');
      }
    });

    it('should build dependency graph and create execution plan', () => {
      const graph = new DependencyGraph();

      // Total depends on Price and Tax
      graph.register('Total', ['Price', 'Tax']);
      // GrandTotal depends on Total
      graph.register('GrandTotal', ['Total']);

      // Get execution plan when Price changes
      const plan = graph.getExecutionPlan(['Price']);

      // Both Total and GrandTotal should be in plan
      expect(plan).toContain('Total');
      expect(plan).toContain('GrandTotal');

      // Total should come before GrandTotal
      expect(plan.indexOf('Total')).toBeLessThan(plan.indexOf('GrandTotal'));
    });

    it('should detect cycles in dependency graph', () => {
      const graph = new DependencyGraph();

      // Create cycle: A -> B -> A
      graph.register('B', ['A']);
      graph.register('A', ['B']);

      const cycles = graph.detectCycles();

      expect(cycles).toHaveLength(1);
      expect(cycles[0]).toContain('A');
      expect(cycles[0]).toContain('B');
    });
  });

  describe('Precision Policy Integration', () => {
    it('should enforce precision without promotion', () => {
      const policy = new PrecisionPolicy(false);
      expect(policy.getResultPrecision(PrecisionMode.Standard, PrecisionMode.Standard)).toBe(
        PrecisionMode.Standard,
      );
      expect(policy.getResultPrecision(PrecisionMode.Standard, PrecisionMode.Decimal)).toBeNull();
    });

    it('should promote precision when enabled', () => {
      const policy = new PrecisionPolicy(true);
      expect(policy.getResultPrecision(PrecisionMode.Standard, PrecisionMode.Decimal)).toBe(
        PrecisionMode.Decimal,
      );
      expect(policy.getResultPrecision(PrecisionMode.Decimal, PrecisionMode.Standard)).toBe(
        PrecisionMode.Decimal,
      );
    });

    it('should wire precision into engine evaluation', () => {
      const schema: WtSchema = {
        Price: { value: '10.5', precision: PrecisionMode.Decimal },
        Tax: { value: '0.08', precision: PrecisionMode.Decimal },
        Total: { rule: 'Price * (1 + Tax)', precision: PrecisionMode.Decimal },
      };

      engine.compile(schema);
      const state = engine.getBlackboard().snapshot();
      expect(state['Total']?.kind).toBe('value');
    });
  });

  describe('Batch Operations', () => {
    it('should execute batch of commands atomically', () => {
      const schema: WtSchema = {
        A: { value: 1 },
        B: { value: 2 },
        C: { value: 3 },
      };

      engine.compile(schema);

      const changeSet = engine.batch((dispatch) => {
        dispatch({ path: 'A', type: 'SET_VALUE', payload: 10, origin: 'USER' });
        dispatch({ path: 'B', type: 'SET_VALUE', payload: 20, origin: 'USER' });
        dispatch({ path: 'C', type: 'SET_VALUE', payload: 30, origin: 'USER' });
      });

      expect(Object.keys(changeSet.changes)).toHaveLength(3);
      expect(changeSet.changes['A']).toBe(10);
      expect(changeSet.changes['B']).toBe(20);
      expect(changeSet.changes['C']).toBe(30);
    });

    it('should rollback batch on error', () => {
      const schema: WtSchema = {
        A: { value: 1 },
      };

      engine.compile(schema);

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({ path: 'A', type: 'SET_VALUE', payload: 999, origin: 'USER' });
          throw new Error('Intentional error');
        });
      }).toThrow('Intentional error');

      // A should remain unchanged
      expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
    });
  });

  describe('Complex Expression', () => {
    it('should handle chained operations', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
        Quantity: { value: 5 },
        Discount: { value: 10 },
        Total: { rule: 'Price * Quantity - Discount' },
      };

      engine.compile(schema);

      const parseResult = parser.parse('Price * Quantity - Discount');
      expect(parseResult.ok).toBe(true);

      if (parseResult.ok) {
        const evaluator = new Evaluator(engine.getFunctionRegistry());
        const context = engine.getBlackboard().snapshot();
        const evalResult = evaluator.evaluate(parseResult.node, context);

        // 100 * 5 - 10 = 490
        expect(evalResult).toEqual({ ok: true, value: 490 });
      }
    });

    it('should handle function composition', () => {
      const parseResult = parser.parse('MAX(ABS(-5), ABS(-10))');
      expect(parseResult.ok).toBe(true);

      if (parseResult.ok) {
        const evaluator = new Evaluator(engine.getFunctionRegistry());
        const evalResult = evaluator.evaluate(parseResult.node, {});

        // MAX(5, 10) = 10
        expect(evalResult).toEqual({ ok: true, value: 10 });
      }
    });
  });

  describe('Engine Isolation', () => {
    it('should maintain independent state between engines', () => {
      const engine1 = new WtEngine();
      const engine2 = new WtEngine();

      engine1.compile({ A: { value: 1 } });
      engine2.compile({ B: { value: 2 } });

      expect(engine1.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
      expect(engine1.getBlackboard().get('B')).toBeUndefined();

      expect(engine2.getBlackboard().get('B')).toEqual({ kind: 'value', value: 2 });
      expect(engine2.getBlackboard().get('A')).toBeUndefined();

      engine1.destroy();
      engine2.destroy();
    });
  });

  describe('Dynamic Arrays', () => {
    it('should append item to collection', () => {
      const schema: WtSchema = {
        Items: {
          collection: {
            itemSchema: {
              Price: { value: 10 },
              Qty: { value: 1 },
            },
          },
        },
      };

      engine.compile(schema);

      const changeSet = engine.appendItem('Items');

      expect(engine.getBlackboard().get('Items[0].Price')).toEqual({ kind: 'value', value: 10 });
      expect(engine.getBlackboard().get('Items[0].Qty')).toEqual({ kind: 'value', value: 1 });
      expect(changeSet.changes['Items[0].Price']).toBe(10);
    });

    it('should append item with overrides', () => {
      const schema: WtSchema = {
        Items: {
          collection: {
            itemSchema: {
              Price: { value: 0 },
              Qty: { value: 1 },
            },
          },
        },
      };

      engine.compile(schema);

      engine.appendItem('Items', { Price: 25, Qty: 3 });

      expect(engine.getBlackboard().get('Items[0].Price')).toEqual({ kind: 'value', value: 25 });
      expect(engine.getBlackboard().get('Items[0].Qty')).toEqual({ kind: 'value', value: 3 });
    });

    it('should append multiple items with incrementing indices', () => {
      const schema: WtSchema = {
        Items: {
          collection: {
            itemSchema: {
              Price: { value: 0 },
            },
          },
        },
      };

      engine.compile(schema);

      engine.appendItem('Items', { Price: 10 });
      engine.appendItem('Items', { Price: 20 });

      expect(engine.getBlackboard().get('Items[0].Price')).toEqual({ kind: 'value', value: 10 });
      expect(engine.getBlackboard().get('Items[1].Price')).toEqual({ kind: 'value', value: 20 });
    });

    it('should compute line totals for appended items', () => {
      const schema: WtSchema = {
        Items: {
          collection: {
            itemSchema: {
              Price: { value: 0 },
              Qty: { value: 1 },
              Total: { rule: 'Price * Qty' },
            },
          },
        },
      };

      engine.compile(schema);
      engine.appendItem('Items', { Price: 10, Qty: 2 });

      expect(engine.getBlackboard().get('Items[0].Total')).toEqual({ kind: 'value', value: 20 });
    });

    it('should recompute aggregate when items appended', () => {
      const schema: WtSchema = {
        Items: {
          collection: {
            itemSchema: {
              Price: { value: 0 },
              Total: { rule: 'Price' },
            },
          },
        },
        GrandTotal: { rule: 'SUM(Items[*].Total)' },
      };

      engine.compile(schema);
      engine.appendItem('Items', { Price: 10 });

      expect(engine.getBlackboard().get('GrandTotal')).toEqual({ kind: 'value', value: 10 });

      engine.appendItem('Items', { Price: 20 });

      expect(engine.getBlackboard().get('GrandTotal')).toEqual({ kind: 'value', value: 30 });
    });

    it('should remove item from collection', () => {
      const schema: WtSchema = {
        Items: {
          collection: {
            itemSchema: {
              Price: { value: 0 },
            },
          },
        },
      };

      engine.compile(schema);
      engine.appendItem('Items', { Price: 10 });
      engine.appendItem('Items', { Price: 20 });

      const changeSet = engine.removeItem('Items', 0);

      expect(engine.getBlackboard().get('Items[0].Price')).toBeUndefined();
      expect(engine.getBlackboard().get('Items[1].Price')).toEqual({ kind: 'value', value: 20 });
      expect(changeSet.deletedPaths).toContain('Items[0].Price');
    });

    it('should recompute aggregate when items removed', () => {
      const schema: WtSchema = {
        Items: {
          collection: {
            itemSchema: {
              Price: { value: 0 },
              Total: { rule: 'Price' },
            },
          },
        },
        GrandTotal: { rule: 'SUM(Items[*].Total)' },
      };

      engine.compile(schema);
      engine.appendItem('Items', { Price: 10 });
      engine.appendItem('Items', { Price: 20 });

      expect(engine.getBlackboard().get('GrandTotal')).toEqual({ kind: 'value', value: 30 });

      engine.removeItem('Items', 0);

      expect(engine.getBlackboard().get('GrandTotal')).toEqual({ kind: 'value', value: 20 });
    });

    it('should throw when appending to non-collection', () => {
      const schema: WtSchema = {
        Price: { value: 10 },
      };

      engine.compile(schema);

      expect(() => engine.appendItem('Price')).toThrow('No collection schema defined');
    });
  });

  describe('Visibility', () => {
    it('should evaluate visibility rules', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
        Discount: {
          value: 0,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'Price > 50' },
        },
        PremiumFeature: {
          value: 0,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'Price > 500' },
        },
      };

      engine.compile(schema);
      const visibility = engine.evaluateVisibility();

      expect(visibility['Price']).toBe(true); // No rule = always visible
      expect(visibility['Discount']).toBe(true); // 100 > 50
      expect(visibility['PremiumFeature']).toBe(false); // 100 > 500 is false
    });

    it('should update visibility when values change', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
        Discount: {
          value: 0,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'Price > 150' },
        },
      };

      engine.compile(schema);
      expect(engine.evaluateVisibility()['Discount']).toBe(false);

      engine.dispatch({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 200,
      });

      expect(engine.evaluateVisibility()['Discount']).toBe(true);
    });
  });
});
