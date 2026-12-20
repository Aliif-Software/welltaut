import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, ResetMode, ResetScope } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import {
  HiddenValueBehavior,
  type IBlackboard,
  SetValueCommand,
  DeleteCommand,
  ResetCommand,
  PatchMetadataCommand,
} from '../src/core/model';

describe('WtEngine', () => {
  let engine: WtEngine;

  beforeEach(() => {
    engine = new WtEngine();
  });

  afterEach(() => {
    engine.destroy();
  });

  describe('dispatch', () => {
    beforeEach(() => {
      engine.compile({
        Price: { value: 100 },
        Tax: { value: 0.1 },
      });
    });

    it('should dispatch SET_VALUE and return ChangeSet', () => {
      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      expect(changeSet.changes['Price']).toBe(200);
      expect(changeSet.transactionId).toBeDefined();
      expect(changeSet.timestamp).toBeDefined();
    });

    it('should dispatch DELETE and track in deletedPaths', () => {
      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Delete,
      } as DeleteCommand);

      expect(changeSet.deletedPaths).toContain('Price');
      expect(engine.getBlackboard().get('Price')).toBeUndefined();
    });

    it('should recompute dependents against DELETE as a missing runtime value', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        Price: { value: 100 },
        Total: { rule: 'Price + 1' },
      });

      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Delete,
      } as DeleteCommand);

      expect(changeSet.deletedPaths).toContain('Price');
      expect(changeSet.errors['Total']?.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
      expect(engine.getBlackboard().get('Total')?.kind).toBe('error');
    });

    it('should recompute dependents against RESET DELETE as a missing runtime value', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        Price: { value: 100 },
        Total: { rule: 'Price + 1' },
      });
      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Reset,
        payload: { scope: ResetScope.Path, mode: ResetMode.Delete },
      } as ResetCommand);

      expect(changeSet.deletedPaths).toContain('Price');
      expect(changeSet.errors['Total']?.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
      expect(engine.getBlackboard().get('Total')?.kind).toBe('error');
    });

    it('should recompute dependents against RESET TO_SCHEMA_DEFAULT pending values', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        Price: { value: 100 },
        Total: { rule: 'Price + 1' },
      });
      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Reset,
        payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
      } as ResetCommand);

      expect(changeSet.changes['Price']).toBe(100);
      expect(changeSet.changes['Total']).toBe(101);
      expect(engine.getBlackboard().get('Total')).toEqual({ kind: 'value', value: 101 });
    });

    it('should include origin in command', () => {
      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
        origin: CommandOrigin.User,
      } as SetValueCommand);

      expect(changeSet.changes['Price']).toBe(200);
    });
  });

  describe('batch', () => {
    beforeEach(() => {
      engine.compile({
        A: { value: 1 },
        B: { value: 2 },
        C: { value: 3 },
      });
    });

    it('should execute multiple commands in one transaction', () => {
      const changeSet = engine.batch((dispatch) => {
        dispatch({ path: 'A', type: CommandType.SetValue, payload: 10 } as SetValueCommand);
        dispatch({ path: 'B', type: CommandType.SetValue, payload: 20 } as SetValueCommand);
        dispatch({ path: 'C', type: CommandType.SetValue, payload: 30 } as SetValueCommand);
      });

      expect(Object.keys(changeSet.changes)).toHaveLength(3);
      expect(changeSet.changes['A']).toBe(10);
      expect(changeSet.changes['B']).toBe(20);
      expect(changeSet.changes['C']).toBe(30);
    });

    it('should emit only one ChangeSet for batch', () => {
      const listener = vi.fn();
      engine.subscribe(listener);

      engine.batch((dispatch) => {
        dispatch({ path: 'A', type: CommandType.SetValue, payload: 10 } as SetValueCommand);
        dispatch({ path: 'B', type: CommandType.SetValue, payload: 20 } as SetValueCommand);
      });

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should rollback on error', () => {
      // Setup initial state
      expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({ path: 'A', type: CommandType.SetValue, payload: 999 } as SetValueCommand);
          // Simulate an error by throwing
          throw new Error('Intentional error');
        });
      }).toThrow('Intentional error');

      // Should rollback - A unchanged
      expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
    });

    it('should rollback derived recomputations on error', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        C: { rule: 'A + 2' },
      });

      expect(engine.getBlackboard().get('C')).toEqual({ kind: 'value', value: 3 });

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({ path: 'A', type: CommandType.SetValue, payload: 10 } as SetValueCommand);
          throw new Error('Intentional error');
        });
      }).toThrow('Intentional error');

      expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
      expect(engine.getBlackboard().get('C')).toEqual({ kind: 'value', value: 3 });
    });
  });

  describe('subscribe', () => {
    beforeEach(() => {
      engine.compile({ Price: { value: 100 } });
    });

    it('should notify listeners on dispatch', () => {
      const listener = vi.fn();
      engine.subscribe(listener);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: expect.objectContaining({ Price: 200 }),
        }),
      );
    });

    it('should support multiple listeners', () => {
      const listener1 = vi.fn();
      const listener2 = vi.fn();

      engine.subscribe(listener1);
      engine.subscribe(listener2);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it('should support unsubscribe', () => {
      const listener = vi.fn();
      const unsubscribe = engine.subscribe(listener);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);
      expect(listener).toHaveBeenCalledTimes(1);

      unsubscribe();

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 300,
      } as SetValueCommand);
      expect(listener).toHaveBeenCalledTimes(1); // Still 1, not 2
    });

    it('should handle listener errors gracefully', () => {
      const errorListener = vi.fn(() => {
        throw new Error('Listener error');
      });
      const goodListener = vi.fn();

      engine.subscribe(errorListener);
      engine.subscribe(goodListener);

      // Should not throw
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.SetValue,
          payload: 200,
        } as SetValueCommand);
      }).not.toThrow();

      expect(goodListener).toHaveBeenCalled(); // Good listener still called
    });
  });

  describe('PATCH_METADATA validation', () => {
    beforeEach(() => {
      engine.compile({ Price: { value: 100 } });
    });

    it('should reject PATCH_METADATA with empty rule', () => {
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { rule: '' },
        } as PatchMetadataCommand);
      }).toThrow('Invalid PATCH_METADATA');
    });

    it('should accept PATCH_METADATA with valid rule', () => {
      // This should not throw (rule is valid)
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { rule: 'Tax * 2' },
        } as PatchMetadataCommand);
      }).not.toThrow();
    });

    it('should replace old dependencies when rule changes', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        B: { value: 10 },
        X: { rule: 'A' },
      });

      const patchResult = engine.dispatch({
        path: 'X',
        type: CommandType.PatchMetadata,
        payload: { rule: 'B' },
      } as PatchMetadataCommand);

      expect(patchResult.changes['X']).toBe(10);

      const aChange = engine.dispatch({
        path: 'A',
        type: CommandType.SetValue,
        payload: 99,
      } as SetValueCommand);

      expect(aChange.changes['A']).toBe(99);
      expect(aChange.changes['X']).toBeUndefined();
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 10 });

      const bChange = engine.dispatch({
        path: 'B',
        type: CommandType.SetValue,
        payload: 7,
      } as SetValueCommand);

      expect(bChange.changes['X']).toBe(7);
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 7 });
    });

    it('should deep-clone array defaults in getSchema() so external mutation cannot mutate engine internals', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        tags: { value: ['alpha', 'beta'] },
      });

      const exportedSchema = engine.getSchema();
      const exportedTags = exportedSchema['tags']?.value;
      expect(Array.isArray(exportedTags)).toBe(true);
      (exportedTags as string[]).push('mutated');

      expect(engine.getSchema()['tags']?.value).toEqual(['alpha', 'beta']);

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'tags',
        payload: ['changed'],
        origin: CommandOrigin.User,
      });
      engine.dispatch({
        type: CommandType.Reset,
        path: 'tags',
        payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('tags')).toEqual({
        kind: 'value',
        value: ['alpha', 'beta'],
      });
    });

    it('should rollback PATCH_METADATA side effects on batch failure', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        B: { value: 10 },
        X: { rule: 'A' },
      });

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({
            path: 'X',
            type: CommandType.PatchMetadata,
            payload: { rule: 'B' },
          } as PatchMetadataCommand);
          throw new Error('Intentional error');
        });
      }).toThrow('Intentional error');

      const aChange = engine.dispatch({
        path: 'A',
        type: CommandType.SetValue,
        payload: 5,
      } as SetValueCommand);
      expect(aChange.changes['X']).toBe(5);
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 5 });

      const bChange = engine.dispatch({
        path: 'B',
        type: CommandType.SetValue,
        payload: 100,
      } as SetValueCommand);
      expect(bChange.changes['X']).toBeUndefined();
    });

    it('should reject metadata-introduced cycles and allow recovery', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        B: { rule: 'A' },
        X: { rule: 'B' },
      });

      expect(() => {
        engine.dispatch({
          path: 'B',
          type: CommandType.PatchMetadata,
          payload: { rule: 'X + 1' },
        } as PatchMetadataCommand);
      }).toThrow(ErrorCode.CompileCycleDetected);

      // Rejection must leave prior state intact
      expect(engine.getBlackboard().get('B')).toEqual({ kind: 'value', value: 1 });
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 1 });

      // Engine should continue processing new transactions
      const postRejection = engine.dispatch({
        path: 'A',
        type: CommandType.SetValue,
        payload: 2,
      } as SetValueCommand);
      expect(postRejection.changes['B']).toBe(2);
      expect(postRejection.changes['X']).toBe(2);

      // Metadata correction should succeed and unlock new dependency shape
      const correction = engine.dispatch({
        path: 'B',
        type: CommandType.PatchMetadata,
        payload: { rule: 'A + 10' },
      } as PatchMetadataCommand);
      expect(correction.changes['B']).toBe(12);
      expect(correction.changes['X']).toBe(12);
    });

    it('should reject PATCH_METADATA with empty or invalid visibility rule', () => {
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { visibility: { onHide: HiddenValueBehavior.Preserve, rule: '   ' } },
        } as PatchMetadataCommand);
      }).toThrow('Invalid PATCH_METADATA');

      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'Price >>>' } },
        } as PatchMetadataCommand);
      }).toThrow('Invalid PATCH_METADATA');
    });
  });

  describe('isFieldVisible and collection visibility', () => {
    it('should throw when calling isFieldVisible before compile', () => {
      expect(() => engine.isFieldVisible('Price')).toThrow('Engine not compiled');
    });

    it('should evaluate single-field and collection-item visibility with sibling short names', () => {
      engine.compile({
        items: {
          collection: {
            itemSchema: {
              unitPrice: { value: 10 },
              discount: {
                value: 0,
                visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'unitPrice >= 100' },
              },
            },
          },
        },
      });

      engine.appendItem('items', { unitPrice: 50, discount: 0 });
      engine.appendItem('items', { unitPrice: 150, discount: 10 });

      expect(engine.isFieldVisible('items[0].unitPrice')).toBe(true);
      expect(engine.isFieldVisible('items[0].discount')).toBe(false);
      expect(engine.isFieldVisible('items[1].discount')).toBe(true);

      const allVis = engine.evaluateVisibility();
      expect(allVis['items[0].discount']).toBe(false);
      expect(allVis['items[1].discount']).toBe(true);
    });
  });

  describe('public snapshots', () => {
    it('should return a defensive schema copy', () => {
      engine.compile({
        Price: { value: 100, validations: [{ rule: 'value >= 0', message: 'Must be positive' }] },
      });

      const price = engine.getSchema().Price;
      const validation = price?.validations?.[0];
      if (!price || !validation) throw new Error('Expected a validated Price field');
      price.value = 999;
      validation.message = 'Mutated externally';

      const original = engine.getSchema().Price;
      expect(original?.value).toBe(100);
      expect(original?.validations?.[0]?.message).toBe('Must be positive');
      expect(engine.getBlackboard().get('Price')).toEqual({ kind: 'value', value: 100 });
    });

    it('should expose blackboard as read-only through the public engine API', () => {
      engine.compile({ Price: { value: 100 } });
      const blackboard = engine.getBlackboard() as unknown as IBlackboard;

      expect(() => blackboard.set('Price', { kind: 'value', value: 999 })).toThrow('read-only');
      expect(() => blackboard.delete('Price')).toThrow('read-only');
      expect(engine.getBlackboard().get('Price')).toEqual({ kind: 'value', value: 100 });
    });
  });
});
