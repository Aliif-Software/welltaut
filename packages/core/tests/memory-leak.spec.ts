import { describe, expect, test, vi } from 'vitest';

import { CommandOrigin, CommandType } from '../src/constants';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { WtEngine } from '../src/core/engine';
import type { ChangeSet, WtSchema, IBlackboard } from '../src/core/model';
import type { TransactionCoordinator } from '../src/core/transaction';
import type { DependencyGraph } from '../src/graph/dependency-graph';

interface EngineTestInternals {
  readonly listeners: Set<(cs: ChangeSet) => void>;
  readonly compiledFields: Map<string, unknown>;
  readonly schema: WtSchema;
  readonly compiled: boolean;
  readonly transactionCoordinator: TransactionCoordinator;
  readonly blackboard: IBlackboard;
  readonly frameManager: { pendingValuePaths(): string[] };
  readonly dependencyGraph: DependencyGraph;
}

function getEngineInternals(engine: WtEngine): EngineTestInternals {
  return engine as unknown as EngineTestInternals;
}

describe('memory leak tests', () => {
  describe('subscription cleanup', () => {
    test('unsubscribe removes listener reference', () => {
      const engine = new WtEngine();
      engine.compile({ Field: { value: 1 } });

      // Track subscription count
      const initialListenerCount = getEngineInternals(engine).listeners.size;
      expect(initialListenerCount).toBe(0);

      // Subscribe multiple times
      const unsubscribe1 = engine.subscribe(() => {});
      const unsubscribe2 = engine.subscribe(() => {});
      const unsubscribe3 = engine.subscribe(() => {});

      expect(getEngineInternals(engine).listeners.size).toBe(3);

      // Unsubscribe one
      unsubscribe1();
      expect(getEngineInternals(engine).listeners.size).toBe(2);

      // Unsubscribe rest
      unsubscribe2();
      unsubscribe3();
      expect(getEngineInternals(engine).listeners.size).toBe(0);

      engine.destroy();
    });

    test('destroy clears all listeners', () => {
      const engine = new WtEngine();
      engine.compile({ Field: { value: 1 } });

      // Subscribe multiple times
      engine.subscribe(() => {});
      engine.subscribe(() => {});
      engine.subscribe(() => {});

      expect(getEngineInternals(engine).listeners.size).toBe(3);

      // Destroy should clear all
      engine.destroy();

      expect(getEngineInternals(engine).listeners.size).toBe(0);
    });

    test('listeners receive no events after unsubscribe', () => {
      const engine = new WtEngine();
      engine.compile({ Field: { value: 1 } });

      const callback = vi.fn();
      const unsubscribe = engine.subscribe(callback);

      // Verify callback is called
      engine.dispatch({
        path: 'Field',
        type: CommandType.SetValue,
        payload: 2,
        origin: CommandOrigin.User,
      });
      expect(callback).toHaveBeenCalledTimes(1);

      // Unsubscribe
      unsubscribe();

      // Should not be called again
      engine.dispatch({
        path: 'Field',
        type: 'SET_VALUE',
        payload: 3,
        origin: 'USER',
      });
      expect(callback).toHaveBeenCalledTimes(1); // Still 1, not 2

      engine.destroy();
    });

    test('listeners receive no events after destroy', () => {
      const engine = new WtEngine();
      engine.compile({ Field: { value: 1 } });

      const callback = vi.fn();
      engine.subscribe(callback);

      // Verify callback is called
      engine.dispatch({
        path: 'Field',
        type: 'SET_VALUE',
        payload: 2,
        origin: 'USER',
      });
      expect(callback).toHaveBeenCalledTimes(1);

      // Destroy
      engine.destroy();

      // Should not be able to dispatch (engine not compiled)
      expect(() => {
        engine.dispatch({
          path: 'Field',
          type: 'SET_VALUE',
          payload: 3,
          origin: 'USER',
        });
      }).toThrow('Engine not compiled');

      expect(callback).toHaveBeenCalledTimes(1); // Still 1
    });
  });

  describe('compile/destroy cycles', () => {
    test('recompile clears previous compiled fields', () => {
      const engine = new WtEngine();

      // First compile
      engine.compile({
        A: { value: 1 },
        B: { value: 2 },
      });
      const firstCompileSize = getEngineInternals(engine).compiledFields.size;
      expect(firstCompileSize).toBe(2);

      // Recompile with different schema
      engine.compile({
        X: { value: 10 },
        Y: { value: 20 },
        Z: { value: 30 },
      });
      const secondCompileSize = getEngineInternals(engine).compiledFields.size;
      expect(secondCompileSize).toBe(3);

      // Old fields should be gone
      expect(getEngineInternals(engine).compiledFields.has('A')).toBe(false);
      expect(getEngineInternals(engine).compiledFields.has('B')).toBe(false);

      engine.destroy();
    });

    test('destroy clears all internal state', () => {
      const engine = new WtEngine();

      engine.compile({
        A: { value: 1 },
        B: { rule: 'A + 1' },
      });

      // Set up internal state
      engine.subscribe(() => {});
      engine.dispatch({
        path: 'A',
        type: CommandType.SetValue,
        payload: 5,
        origin: CommandOrigin.User,
      });

      // Verify state exists
      expect(getEngineInternals(engine).compiledFields.size).toBeGreaterThan(0);
      expect(getEngineInternals(engine).listeners.size).toBeGreaterThan(0);
      expect(getEngineInternals(engine).schema).toBeTruthy();

      // Destroy
      engine.destroy();

      // All state cleared
      expect(getEngineInternals(engine).compiledFields.size).toBe(0);
      expect(getEngineInternals(engine).listeners.size).toBe(0);
      expect(getEngineInternals(engine).schema).toEqual({});
      expect(getEngineInternals(engine).compiled).toBe(false);
    });

    test('multiple compile/destroy cycles do not accumulate state', () => {
      const cycles = 10;

      for (let i = 0; i < cycles; i++) {
        const engine = new WtEngine();

        engine.compile({
          Field: { value: i },
          Derived: { rule: 'Field * 2' },
        });

        engine.subscribe(() => {});

        engine.dispatch({
          path: 'Field',
          type: CommandType.SetValue,
          payload: i * 10,
          origin: CommandOrigin.User,
        });

        // Verify internal state before destroy
        expect(getEngineInternals(engine).compiledFields.size).toBe(2);
        expect(getEngineInternals(engine).listeners.size).toBe(1);

        engine.destroy();

        // Verify state cleared
        expect(getEngineInternals(engine).compiledFields.size).toBe(0);
        expect(getEngineInternals(engine).listeners.size).toBe(0);
      }
    });
  });

  describe('transaction cleanup', () => {
    test('transaction coordinator cleanup after commit', () => {
      const engine = new WtEngine();
      engine.compile({ Field: { value: 1 } });

      const coordinator = getEngineInternals(engine).transactionCoordinator;

      // Initially inactive
      expect(coordinator.isActive()).toBe(false);

      // Dispatch triggers transaction
      engine.dispatch({
        path: 'Field',
        type: CommandType.SetValue,
        payload: 2,
        origin: CommandOrigin.User,
      });

      // After dispatch, transaction should be cleaned up
      expect(coordinator.isActive()).toBe(false);

      engine.destroy();
    });

    test('transaction rollback clears staged changes', () => {
      const engine = new WtEngine();
      engine.compile({ Field: { value: 1 } });

      const coordinator = getEngineInternals(engine).transactionCoordinator;
      const bb = getEngineInternals(engine).blackboard;

      // Initial value
      const fieldBefore = bb.get('Field');
      expect(fieldBefore?.kind === 'value' && fieldBefore.value).toBe(1);

      // Transaction is cleaned up after dispatch
      engine.dispatch({
        path: 'Field',
        type: CommandType.SetValue,
        payload: 999,
        origin: CommandOrigin.User,
      });

      // Value should be updated
      const field = bb.get('Field');
      expect(field?.kind === 'value' && field.value).toBe(999);

      // Transaction should not be active
      expect(coordinator.isActive()).toBe(false);

      engine.destroy();
    });

    test('pending context cleared after transaction', () => {
      const engine = new WtEngine();
      engine.compile({ Field: { value: 1 } });

      // Before transaction
      expect(getEngineInternals(engine).frameManager.pendingValuePaths()).toEqual([]);

      // Dispatch
      engine.dispatch({
        path: 'Field',
        type: CommandType.SetValue,
        payload: 2,
        origin: CommandOrigin.User,
      });

      // After transaction, pending context cleared
      expect(getEngineInternals(engine).frameManager.pendingValuePaths()).toEqual([]);

      engine.destroy();
    });
  });

  describe('blackboard cleanup', () => {
    test('blackboard operations maintain consistent state', () => {
      const bb = new InMemoryBlackboard();

      // Add entries
      for (let i = 0; i < 100; i++) {
        bb.set(`Field${i}`, { kind: 'value', value: i });
      }

      // Verify entries exist
      const field0 = bb.get('Field0');
      const field99 = bb.get('Field99');
      expect(field0?.kind === 'value' && field0.value).toBe(0);
      expect(field99?.kind === 'value' && field99.value).toBe(99);

      // Delete entries one by one
      for (let i = 0; i < 100; i++) {
        bb.delete(`Field${i}`);
      }

      // All entries removed
      expect(bb.get('Field0')).toBeUndefined();
      expect(bb.get('Field99')).toBeUndefined();
    });

    test('blackboard snapshot isolation', () => {
      const bb = new InMemoryBlackboard();

      bb.set('A', { kind: 'value', value: 1 });

      const snapshot1 = bb.snapshot();
      const a1 = snapshot1['A'];
      expect(a1?.kind === 'value' && a1.value).toBe(1);

      // Modify original
      bb.set('A', { kind: 'value', value: 2 });
      bb.set('B', { kind: 'value', value: 3 });

      // Snapshot should be unchanged (frozen)
      expect(a1?.kind === 'value' && a1.value).toBe(1);
      expect(snapshot1['B']).toBeUndefined();

      // New snapshot reflects changes
      const snapshot2 = bb.snapshot();
      const a2 = snapshot2['A'];
      const b2 = snapshot2['B'];
      expect(a2?.kind === 'value' && a2.value).toBe(2);
      expect(b2?.kind === 'value' && b2.value).toBe(3);
    });
  });

  describe('dependency graph cleanup', () => {
    test('dependency graph cleared on recompile', () => {
      const engine = new WtEngine();

      // First compile with dependencies
      engine.compile({
        A: { value: 1 },
        B: { rule: 'A + 1' },
        C: { rule: 'B + 1' },
      });

      const graph1 = getEngineInternals(engine).dependencyGraph;

      // Verify B has dependency on A
      expect(graph1.getDependencies('B')).toContain('A');
      expect(graph1.getDependencies('C')).toContain('B');

      // Recompile with simpler schema
      engine.compile({
        X: { value: 10 },
      });

      const graph2 = getEngineInternals(engine).dependencyGraph;

      // Old dependencies should be gone
      expect(graph2.getDependencies('B')).toEqual([]);
      expect(graph2.getDependencies('C')).toEqual([]);

      // X is a value field with no dependencies, so hasPath returns false
      // But X should not have any dependencies registered
      expect(graph2.getDependencies('X')).toEqual([]);

      engine.destroy();
    });

    test('unregister removes edges from graph', () => {
      const engine = new WtEngine();

      engine.compile({
        A: { value: 1 },
        B: { rule: 'A + 1' },
      });

      const graph = getEngineInternals(engine).dependencyGraph;

      // Verify B has dependency on A
      expect(graph.getDependencies('B')).toContain('A');

      // Unregister the dependent
      graph.unregister('B');

      // B should be removed from graph
      expect(graph.hasPath('B')).toBe(false);
      expect(graph.getDependencies('B')).toEqual([]);

      engine.destroy();
    });

    test('removing a row prunes stale wildcard edges', () => {
      const engine = new WtEngine();

      engine.compile({
        items: {
          collection: {
            itemSchema: {
              qty: { value: 1 },
              lineTotal: { rule: 'qty * 2' },
            },
          },
        },
        grandTotal: { rule: 'SUM(items[*].lineTotal)' },
      });
      engine.appendItem('items', { qty: 1 });
      engine.appendItem('items', { qty: 2 });

      const graph = getEngineInternals(engine).dependencyGraph;
      expect(graph.getDependencies('grandTotal')).toEqual(
        expect.arrayContaining(['items[0].lineTotal', 'items[1].lineTotal']),
      );

      engine.removeItem('items', 0);
      expect(graph.getDependencies('grandTotal')).not.toContain('items[0].lineTotal');
      expect(graph.getDependencies('grandTotal')).toContain('items[1].lineTotal');

      engine.destroy();
    });

    test('row churn leaves no stale dynamic edges', () => {
      const engine = new WtEngine();

      engine.compile({
        items: {
          collection: {
            itemSchema: {
              qty: { value: 1 },
            },
          },
        },
        grandTotal: { rule: 'SUM(items[*].qty)' },
      });

      for (let i = 0; i < 1000; i++) engine.appendItem('items', { qty: 1 });
      for (let i = 999; i >= 0; i--) engine.removeItem('items', i);

      const edges: string[] =
        getEngineInternals(engine).dependencyGraph.getDependencies('grandTotal');
      expect(edges.filter((path) => /^items\[\d+\]/.test(path))).toEqual([]);
      expect(engine.getBlackboard().get('grandTotal')).toMatchObject({ kind: 'value', value: 0 });

      engine.destroy();
    });
  });
});
