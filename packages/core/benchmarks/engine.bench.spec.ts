import { describe, expect, test } from 'vitest';

import { CommandOrigin, CommandType } from '../src/constants';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { WtEngine } from '../src/core/engine';
import { WtSchema, HiddenValueBehavior } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { Evaluator } from '../src/parser/evaluator';
import { Parser } from '../src/parser/parser';

describe('benchmarks', () => {
  describe('blackboard baseline', () => {
    test('handles 1000 set/get operations within budget', () => {
      const bb = new InMemoryBlackboard();
      const start = performance.now();

      for (let i = 0; i < 1000; i += 1) {
        const path = `Items[${i}].Price`;
        bb.set(path, { kind: 'value', value: i });
        bb.get(path);
      }

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(250);
    });
  });

  describe('engine evaluation', () => {
    test('compiles and evaluates 100 field schema within budget', () => {
      const schema: WtSchema = {};

      // Create 100 fields with interdependent rules
      for (let i = 0; i < 50; i++) {
        schema[`Input${i}`] = { value: i };
        schema[`Computed${i}`] = { rule: `Input${i} * 2 + ${i}` };
      }

      const engine = new WtEngine();
      const start = performance.now();

      engine.compile(schema);

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(500);

      engine.destroy();
    });

    test('handles 1000 dispatch operations within budget', () => {
      const schema: WtSchema = {
        Base: { value: 0 },
        Derived: { rule: 'Base * 2' },
      };

      const engine = new WtEngine();
      engine.compile(schema);

      const start = performance.now();

      for (let i = 0; i < 1000; i++) {
        engine.dispatch({
          path: 'Base',
          type: CommandType.SetValue,
          payload: i,
          origin: CommandOrigin.User,
        });
      }

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(1000);

      engine.destroy();
    });

    test('handles cascading recomputation with 50 dependent fields', () => {
      const schema: WtSchema = {
        Root: { value: 1 },
      };

      // Create chain: Root -> L0 -> L1 -> L2 ... -> L49
      for (let i = 0; i < 50; i++) {
        schema[`L${i}`] = { rule: i === 0 ? 'Root + 1' : `L${i - 1} + 1` };
      }

      const engine = new WtEngine();
      engine.compile(schema);

      const start = performance.now();

      // Trigger cascading update
      engine.dispatch({
        path: 'Root',
        type: CommandType.SetValue,
        payload: 100,
        origin: CommandOrigin.User,
      });

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(100);

      engine.destroy();
    });

    test('handles 100 field schema with derived calculations', () => {
      const schema: WtSchema = {
        'Items[0].Price': { value: 10 },
        Total: { rule: 'Items[0].Price + Items[50].Price + Items[99].Price' },
      };

      // Add 99 more items
      for (let i = 1; i < 100; i++) {
        schema[`Items[${i}].Price`] = { value: i };
      }

      const engine = new WtEngine();
      engine.compile(schema);

      const start = performance.now();

      // Update middle item triggers recomputation
      engine.dispatch({
        path: 'Items[50].Price',
        type: CommandType.SetValue,
        payload: 999,
        origin: CommandOrigin.User,
      });

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(50);

      engine.destroy();
    });

    test('recomputes 100 fields with omit visibility within budget', () => {
      const schema: WtSchema = {
        Flag: { value: false },
      };

      for (let i = 0; i < 100; i++) {
        schema[`Hidden${i}`] = {
          value: i,
          visibility: { rule: 'Flag', onHide: HiddenValueBehavior.Omit },
        };
        schema[`Total${i}`] = { rule: `COALESCE(Hidden${i}, 0) + 1` };
      }

      const engine = new WtEngine();
      engine.compile(schema);

      const start = performance.now();
      engine.dispatch({
        path: 'Flag',
        type: CommandType.SetValue,
        payload: true,
        origin: CommandOrigin.User,
      });

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(1000);

      engine.destroy();
    });
  });

  describe('transaction batching', () => {
    test('processes 500 commands in batch within budget', () => {
      const engine = new WtEngine();
      const schema: WtSchema = {};

      for (let i = 0; i < 100; i++) {
        schema[`Field${i}`] = { value: 0 };
      }

      engine.compile(schema);

      const commands = [];
      for (let i = 0; i < 500; i++) {
        commands.push({
          path: `Field${i % 100}`,
          type: CommandType.SetValue as const,
          payload: i,
          origin: CommandOrigin.User as const,
        });
      }

      const start = performance.now();

      engine.batch((dispatch) => {
        for (const cmd of commands) {
          dispatch(cmd);
        }
      });

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(500);

      engine.destroy();
    });

    test('handles large transaction rollback within budget', () => {
      const engine = new WtEngine();
      const schema: WtSchema = {};

      for (let i = 0; i < 100; i++) {
        schema[`Field${i}`] = { value: i };
      }

      engine.compile(schema);

      const start = performance.now();

      // Should fail and rollback all changes
      expect(() => {
        engine.batch((dispatch) => {
          for (let i = 0; i < 99; i++) {
            dispatch({
              path: `Field${i}`,
              type: CommandType.SetValue as const,
              payload: i * 10,
              origin: CommandOrigin.User as const,
            });
          }
          // Invalid PATCH_METADATA payload will cause rollback
          dispatch({
            path: 'Field0',
            type: CommandType.PatchMetadata as const,
            payload: { rule: '' },
            origin: CommandOrigin.User as const,
          });
        });
      }).toThrow();

      // Verify rollback: transaction-side updates were not committed
      expect(engine.getBlackboard().get('Field50')).toEqual({ kind: 'value', value: 50 });

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(100);

      engine.destroy();
    });
  });

  describe('parser stress tests', () => {
    test('parses 1000 expressions within budget', () => {
      const parser = new Parser();
      const expressions = [
        'a + b * c',
        'MIN(x, y, z)',
        'Items[0].Price * Quantity',
        'MAX(a, b) + MIN(c, d)',
        '((a + b) * (c - d)) / e',
        'ABS(ROUND(value, 2))',
        'Price * (1 + Tax)',
      ];

      const start = performance.now();

      for (let i = 0; i < 1000; i++) {
        const expr = expressions[i % expressions.length];
        parser.parse(expr);
      }

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(500);
    });

    test('parses deeply nested expression within budget', () => {
      const parser = new Parser();

      // Create deeply nested expression: ((((((1))))))
      let expr = '1';
      for (let i = 0; i < 50; i++) {
        expr = `(${expr})`;
      }

      const start = performance.now();

      parser.parse(expr);

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(50);
    });
  });

  describe('evaluator stress tests', () => {
    test('evaluates 1000 AST nodes within budget', () => {
      const parser = new Parser();
      const registry = new FunctionRegistry();
      const evaluator = new Evaluator(registry);

      const ast = parser.parse('a + b * c + d / e');
      const context = {
        a: { kind: 'value' as const, value: 10 },
        b: { kind: 'value' as const, value: 20 },
        c: { kind: 'value' as const, value: 30 },
        d: { kind: 'value' as const, value: 100 },
        e: { kind: 'value' as const, value: 5 },
      };

      const start = performance.now();

      for (let i = 0; i < 1000; i++) {
        evaluator.evaluate(ast, context);
      }

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(200);
    });

    test('evaluates complex nested function calls within budget', () => {
      const parser = new Parser();
      const registry = new FunctionRegistry();
      registry.freeze();
      const evaluator = new Evaluator(registry);

      const ast = parser.parse('ROUND(MIN(MAX(a, b), c), 2)');
      const context = {
        a: { kind: 'value' as const, value: 10.555 },
        b: { kind: 'value' as const, value: 20.333 },
        c: { kind: 'value' as const, value: 15.777 },
      };

      const start = performance.now();

      for (let i = 0; i < 1000; i++) {
        evaluator.evaluate(ast, context);
      }

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(300);
    });
  });

  describe('memory benchmarks', () => {
    test('snapshot creation for 100 fields within budget', () => {
      const bb = new InMemoryBlackboard();

      for (let i = 0; i < 100; i++) {
        bb.set(`Field${i}`, { kind: 'value', value: i });
      }

      const start = performance.now();

      bb.snapshot();

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(50);
    });

    test('dependency graph with 500 edges within budget', () => {
      const engine = new WtEngine();
      const schema: WtSchema = {};

      // Create graph with many edges
      schema['Root'] = { value: 1 };
      for (let i = 0; i < 500; i++) {
        schema[`Node${i}`] = { rule: `Root + ${i}` };
      }

      const start = performance.now();

      engine.compile(schema);

      const elapsedMs = performance.now() - start;
      expect(elapsedMs).toBeLessThan(1000);

      engine.destroy();
    });
  });
});
