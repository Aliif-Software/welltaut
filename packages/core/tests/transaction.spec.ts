import { describe, it, expect, beforeEach, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, TransactionConstant } from '../src/constants';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { WtEngine } from '../src/core/engine';
import { WtProtocolError } from '../src/core/errors';
import { EngineHistory } from '../src/core/history';
import {
  SetValueCommand,
  DeleteCommand,
  ResetCommand,
  HiddenValueBehavior,
  type WtPlugin,
  type EvaluationTraceEvent,
} from '../src/core/model';
import { TransactionCoordinator } from '../src/core/transaction';
import { AsyncValidationService } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

describe('TransactionCoordinator', () => {
  let blackboard: InMemoryBlackboard;
  let coordinator: TransactionCoordinator;

  beforeEach(() => {
    blackboard = new InMemoryBlackboard();
    coordinator = new TransactionCoordinator(blackboard, () => 'test-id-123');
  });

  describe('basic lifecycle', () => {
    it('should begin a transaction', () => {
      expect(coordinator.isActive()).toBe(false);
      coordinator.begin();
      expect(coordinator.isActive()).toBe(true);
    });

    it('should throw when beginning an active transaction', () => {
      coordinator.begin();
      expect(() => coordinator.begin()).toThrow('Transaction already active');
    });

    it('should throw when committing without active transaction', () => {
      expect(() => coordinator.commit()).toThrow('No active transaction to commit');
    });

    it('should throw when rolling back without active transaction', () => {
      expect(() => coordinator.rollback()).toThrow('No active transaction to rollback');
    });

    it('should reset state after rollback', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 100,
      } as SetValueCommand);

      coordinator.rollback();

      expect(coordinator.isActive()).toBe(false);
      expect(blackboard.get('Price')).toBeUndefined();
    });
  });

  describe('SET_VALUE command', () => {
    it('should apply SET_VALUE to pending changes', () => {
      coordinator.begin();

      coordinator.applyCommand({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 100,
      } as SetValueCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.get('Price')).toEqual({ kind: 'value', value: 100 });
    });

    it('should commit SET_VALUE to blackboard', () => {
      coordinator.begin();

      coordinator.applyCommand({
        path: 'Price',
        type: 'SET_VALUE',
        payload: 100,
      } as SetValueCommand);

      const changeSet = coordinator.commit();

      expect(blackboard.get('Price')).toEqual({ kind: 'value', value: 100 });
      expect(changeSet.changes['Price']).toBe(100);
      expect(changeSet.transactionId).toBe('test-id-123');
    });

    it('should support multiple SET_VALUE commands', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'A', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      coordinator.applyCommand({ path: 'B', type: 'SET_VALUE', payload: 2 } as SetValueCommand);
      coordinator.applyCommand({ path: 'C', type: 'SET_VALUE', payload: 3 } as SetValueCommand);

      const changeSet = coordinator.commit();

      expect(Object.keys(changeSet.changes)).toHaveLength(3);
      expect(changeSet.changes['A']).toBe(1);
      expect(changeSet.changes['B']).toBe(2);
      expect(changeSet.changes['C']).toBe(3);
    });

    it('should overwrite previous value for same path', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 2 } as SetValueCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.get('X')).toEqual({ kind: 'value', value: 2 });
    });
  });

  describe('DELETE command', () => {
    it('should mark path for deletion', () => {
      // Setup initial state
      blackboard.set('Price', { kind: 'value', value: 100 });

      coordinator.begin();
      coordinator.applyCommand({
        path: 'Price',
        type: 'DELETE',
      } as DeleteCommand);

      const changeSet = coordinator.commit();

      expect(blackboard.get('Price')).toBeUndefined();
      expect(changeSet.deletedPaths).toContain('Price');
    });

    it('should remove from pending changes if deleted', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 100 } as SetValueCommand);
      coordinator.applyCommand({ path: 'X', type: 'DELETE' } as DeleteCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.has('X')).toBe(false);
    });

    it('should support SET_VALUE after DELETE (undelete)', () => {
      coordinator.begin();

      coordinator.applyCommand({ path: 'X', type: 'DELETE' } as DeleteCommand);
      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 100 } as SetValueCommand);

      const pending = coordinator.getPendingChanges();
      expect(pending.get('X')).toEqual({ kind: 'value', value: 100 });

      const changeSet = coordinator.commit();
      expect(changeSet.deletedPaths).not.toContain('X');
    });
  });

  describe('RESET command', () => {
    beforeEach(() => {
      // Setup nested structure
      blackboard.set('User.Name', { kind: 'value', value: 'John' });
      blackboard.set('User.Age', { kind: 'value', value: 30 });
      blackboard.set('User.Address.City', { kind: 'value', value: 'NYC' });
    });

    it('should RESET single PATH with DELETE mode', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'User.Name',
        type: 'RESET',
        payload: { scope: 'PATH', mode: 'DELETE' },
      } as ResetCommand);

      coordinator.commit();

      expect(blackboard.get('User.Name')).toBeUndefined();
      expect(blackboard.get('User.Age')).toBeDefined();
    });

    it('should RESET SUBTREE with DELETE mode', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'User',
        type: 'RESET',
        payload: { scope: 'SUBTREE', mode: 'DELETE' },
      } as ResetCommand);

      const changeSet = coordinator.commit();

      expect(blackboard.get('User.Name')).toBeUndefined();
      expect(blackboard.get('User.Age')).toBeUndefined();
      expect(blackboard.get('User.Address.City')).toBeUndefined();
      expect(changeSet.deletedPaths).toContain('User.Name');
      expect(changeSet.deletedPaths).toContain('User.Age');
      expect(changeSet.deletedPaths).toContain('User.Address.City');
    });

    it('should default to PATH scope and DELETE mode', () => {
      coordinator.begin();
      coordinator.applyCommand({
        path: 'User.Name',
        type: 'RESET',
      } as ResetCommand);

      coordinator.commit();

      expect(blackboard.get('User.Name')).toBeUndefined();
    });
  });

  describe('ChangeSet invariants', () => {
    it('should never include same path in both changes and errors', () => {
      // This would require error handling in transaction
      // For now, verify structure is correct
      coordinator.begin();
      coordinator.applyCommand({ path: 'A', type: 'SET_VALUE', payload: 1 } as SetValueCommand);

      const changeSet = coordinator.commit();

      const changePaths = Object.keys(changeSet.changes);
      const errorPaths = Object.keys(changeSet.errors);

      const intersection = changePaths.filter((p) => errorPaths.includes(p));
      expect(intersection).toHaveLength(0);
    });

    it('should include timestamp', () => {
      const before = Date.now();
      coordinator.begin();
      coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      const changeSet = coordinator.commit();
      const after = Date.now();

      expect(changeSet.timestamp).toBeGreaterThanOrEqual(before);
      expect(changeSet.timestamp).toBeLessThanOrEqual(after);
    });

    it('should track deletedPaths separately', () => {
      blackboard.set('ToDelete', { kind: 'value', value: 'x' });

      coordinator.begin();
      coordinator.applyCommand({ path: 'ToDelete', type: 'DELETE' } as DeleteCommand);
      coordinator.applyCommand({
        path: 'NewValue',
        type: 'SET_VALUE',
        payload: 'y',
      } as SetValueCommand);

      const changeSet = coordinator.commit();

      expect(changeSet.deletedPaths).toContain('ToDelete');
      expect(changeSet.changes['NewValue']).toBe('y');
      expect(changeSet.deletedPaths).not.toContain('NewValue');
    });
  });

  describe('concurrent dispatch protection', () => {
    it('should throw when applying command without active transaction', () => {
      expect(() => {
        coordinator.applyCommand({ path: 'X', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      }).toThrow('No active transaction');
    });

    it('should maintain isolation between transactions', () => {
      // First transaction
      coordinator.begin();
      coordinator.applyCommand({ path: 'A', type: 'SET_VALUE', payload: 1 } as SetValueCommand);
      coordinator.commit();

      // Second transaction
      coordinator.begin();
      coordinator.applyCommand({ path: 'B', type: 'SET_VALUE', payload: 2 } as SetValueCommand);
      coordinator.commit();

      expect(blackboard.get('A')).toEqual({ kind: 'value', value: 1 });
      expect(blackboard.get('B')).toEqual({ kind: 'value', value: 2 });
    });
  });
});

describe('WtEngine.preview()', () => {
  it('reports changes, errors, deletedPaths, visibilityChanges, derived commands, and Reset cascades without mutating state', () => {
    let txnSeq = 0;
    const traces: EvaluationTraceEvent[] = [];
    const engine = new WtEngine({
      clock: () => 1_700_000_000_000,
      idGenerator: () => `txn-${++txnSeq}`,
      onTrace: (event) => traces.push(event),
    });

    const afterTransactionSpy = vi.fn();
    const plugin: WtPlugin = {
      name: 'audit-derive',
      init: () => {},
      deriveCommands: (cmd) => {
        if (cmd.type === CommandType.SetValue && cmd.path === 'trigger' && cmd.payload === true) {
          return [
            {
              type: CommandType.SetValue,
              path: 'derived',
              payload: 99,
              origin: CommandOrigin.System,
            },
          ];
        }
        return [];
      },
      afterTransaction: afterTransactionSpy,
      onDestroy: () => {},
    };
    engine.registerPlugin(plugin);

    engine.compile({
      trigger: { value: false },
      derived: { value: 0 },
      divisor: { value: 2 },
      ratio: { rule: '10 / divisor' },
      removable: { value: 'temp' },
      resetTarget: {
        value: 'keep',
        visibility: { rule: 'trigger == false', onHide: HiddenValueBehavior.Reset },
      },
      preservedTarget: {
        value: 'stay',
        visibility: { rule: 'trigger == false', onHide: HiddenValueBehavior.Preserve },
      },
    });

    const history = new EngineHistory(engine);
    history.attach();
    const listener = vi.fn();
    engine.subscribe(listener);

    const previewCs = engine.preview([
      {
        type: CommandType.SetValue,
        path: 'trigger',
        payload: true,
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.SetValue,
        path: 'divisor',
        payload: 0,
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.Delete,
        path: 'removable',
        origin: CommandOrigin.User,
      },
    ]);

    expect(previewCs.transactionId).toBe(TransactionConstant.PreviewId);
    expect(previewCs.timestamp).toBe(1_700_000_000_000);
    expect(previewCs.changes).toEqual({
      trigger: true,
      derived: 99,
      divisor: 0,
      resetTarget: null,
    });
    expect(previewCs.errors['ratio']?.code).toBe(ErrorCode.EvalDivisionByZero);
    expect(previewCs.deletedPaths).toEqual(['removable']);
    expect(previewCs.visibilityChanges).toEqual({
      resetTarget: false,
      preservedTarget: false,
    });

    // Engine state, visibility cache, subscribers, plugins, traces, history, and idGenerator are untouched
    expect(engine.getBlackboard().get('trigger')).toEqual({ kind: 'value', value: false });
    expect(engine.getBlackboard().get('derived')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('divisor')).toEqual({ kind: 'value', value: 2 });
    expect(engine.getBlackboard().get('ratio')).toEqual({ kind: 'value', value: 5 });
    expect(engine.getBlackboard().get('removable')).toEqual({ kind: 'value', value: 'temp' });
    expect(engine.getBlackboard().get('resetTarget')).toEqual({ kind: 'value', value: 'keep' });
    expect(engine.isFieldVisible('resetTarget')).toBe(true);
    expect(engine.isFieldVisible('preservedTarget')).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    expect(afterTransactionSpy).not.toHaveBeenCalled();
    expect(traces).toHaveLength(0);
    expect(history.canUndo()).toBe(false);
    expect(txnSeq).toBe(0);

    // Subsequent real commit still gets deterministic txn-1
    const realCs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'divisor',
      payload: 5,
      origin: CommandOrigin.User,
    });
    expect(realCs.transactionId).toBe('txn-1');

    history.detach();
    engine.destroy();
  });

  it('rolls back AppendItem, RemoveItem, rowKeySeq, PatchMetadata, and validationRules cleanly after preview', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      total: { rule: 'SUM(items[*].amount)' },
      hasItems: {
        value: 'banner',
        visibility: { rule: 'COUNT(items[*].amount) > 0', onHide: HiddenValueBehavior.Preserve },
      },
      items: {
        collection: {
          itemSchema: {
            amount: {
              value: 10,
              validations: [{ rule: 'value > 0', message: 'Must be positive' }],
            },
          },
        },
      },
    });

    engine.appendItem('items', { amount: 25 });
    const rowsBefore = engine.getCollectionRows('items');
    expect(rowsBefore).toEqual([{ key: 'items#1', index: 0 }]);

    const revisionBefore = engine.getSchemaRevision();
    const appendPreview = engine.preview([
      {
        type: CommandType.AppendItem,
        path: 'items',
        payload: { amount: 75 },
        origin: CommandOrigin.User,
      },
    ]);
    expect(appendPreview.changes['items[1].amount']).toBe(75);
    expect(appendPreview.changes['total']).toBe(100);
    expect(engine.getSchemaRevision()).toBe(revisionBefore);

    // Schema, rows, totals, and rowKeySeq must be completely unchanged
    expect(engine.getCollectionRows('items')).toEqual([{ key: 'items#1', index: 0 }]);
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 25 });
    expect(engine.getSchema()['items[1].amount']).toBeUndefined();

    const removePreview = engine.preview([
      {
        type: CommandType.RemoveItem,
        path: 'items',
        index: 0,
        origin: CommandOrigin.User,
      },
    ]);
    expect(removePreview.deletedPaths).toEqual(['items[0].amount']);
    expect(removePreview.changes['total']).toBe(0);
    expect(removePreview.visibilityChanges).toEqual({ hasItems: false });
    expect(engine.getSchemaRevision()).toBe(revisionBefore);

    expect(engine.getCollectionRows('items')).toEqual([{ key: 'items#1', index: 0 }]);
    expect(engine.getBlackboard().get('items[0].amount')).toEqual({ kind: 'value', value: 25 });
    expect(engine.isFieldVisible('hasItems')).toBe(true);
    expect(validation.validateField('items[0].amount').valid).toBe(true);

    // PatchMetadata preview also rolls back validation rules and visibility
    const patchPreview = engine.preview([
      {
        type: CommandType.PatchMetadata,
        path: 'items[0].amount',
        payload: {
          validations: [{ rule: 'value > 100', message: 'Must exceed 100' }],
        },
        origin: CommandOrigin.System,
      },
    ]);
    expect(patchPreview.changes).toEqual({});
    expect(engine.getSchemaRevision()).toBe(revisionBefore);
    expect(validation.validateField('items[0].amount').valid).toBe(true);

    // Next real append receives items#2 (rowKeySeq was not leaked by preview)
    engine.appendItem('items', { amount: 50 });
    expect(engine.getCollectionRows('items')).toEqual([
      { key: 'items#1', index: 0 },
      { key: 'items#2', index: 1 },
    ]);

    engine.destroy();
  });

  it('does not cancel in-flight async validations during preview()', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ email: { value: 'a@b.com' } });
    const asyncService = new AsyncValidationService(validation, { debounceMs: 5 });

    let aborted = false;
    asyncService.registerAsyncValidator('email', async ({ signal }) => {
      signal.addEventListener('abort', () => {
        aborted = true;
      });
      await new Promise((r) => setTimeout(r, 30));
      return { path: 'email', valid: true };
    });

    const pending = asyncService.validateAsync('email', 'a@b.com');
    const previewCs = engine.preview([
      {
        type: CommandType.SetValue,
        path: 'email',
        payload: 'other@b.com',
        origin: CommandOrigin.User,
      },
    ]);
    expect(previewCs.changes['email']).toBe('other@b.com');

    const result = await pending;
    expect(aborted).toBe(false);
    expect(result.valid).toBe(true);

    asyncService.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('rejects preview() before compile, inside batch(), and inside subscribe() listeners', () => {
    const uncompiled = new WtEngine();
    expect(() => uncompiled.preview([])).toThrow(WtProtocolError);
    try {
      uncompiled.preview([]);
    } catch (err) {
      expect((err as WtProtocolError).code).toBe(ErrorCode.EngineNotCompiled);
    }

    const engine = new WtEngine();
    engine.compile({ a: { value: 1 }, b: { rule: 'a + 1' } });

    engine.batch(() => {
      try {
        engine.preview([
          { type: CommandType.SetValue, path: 'a', payload: 2, origin: CommandOrigin.User },
        ]);
        expect.unreachable('Expected preview() inside batch() to throw');
      } catch (err) {
        expect(err).toBeInstanceOf(WtProtocolError);
        expect((err as WtProtocolError).code).toBe(ErrorCode.TransactionAlreadyActive);
      }
    });

    let listenerError: unknown = null;
    engine.subscribe(() => {
      try {
        engine.preview([
          { type: CommandType.SetValue, path: 'a', payload: 3, origin: CommandOrigin.User },
        ]);
      } catch (err) {
        listenerError = err;
      }
    });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 2,
      origin: CommandOrigin.User,
    });
    expect(listenerError).toBeInstanceOf(WtProtocolError);
    expect((listenerError as WtProtocolError).code).toBe(ErrorCode.ReentrantTransaction);

    // Throwing inside preview() still rolls back cleanly
    expect(() =>
      engine.preview([
        {
          type: CommandType.PatchMetadata,
          path: 'a',
          payload: { rule: 'b + 1' },
          origin: CommandOrigin.System,
        },
      ]),
    ).toThrow(WtProtocolError);
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 2 });
    expect(engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 3 });

    engine.destroy();
  });

  it('preserves WtValidation fieldSliceCache referential identity across preview([PatchMetadata])', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      a: { value: 10 },
      b: { rule: 'a * 2' },
    });

    const sliceABefore = validation.getFieldSlice('a');
    const sliceBBefore = validation.getFieldSlice('b');

    const preview = engine.preview([
      {
        type: CommandType.PatchMetadata,
        path: 'b',
        payload: { rule: 'a * 3' },
        origin: CommandOrigin.System,
      },
    ]);

    expect(preview.changes['b']).toBe(30);
    expect(engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 20 });
    expect(Object.is(validation.getFieldSlice('a'), sliceABefore)).toBe(true);
    expect(Object.is(validation.getFieldSlice('b'), sliceBBefore)).toBe(true);

    // Committing a real PatchMetadata that changes validation still produces a fresh slice
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'a',
      payload: {
        validations: [{ rule: 'value > 100', message: 'Must exceed 100' }],
      },
      origin: CommandOrigin.System,
    });
    const sliceAAfterPatch = validation.getFieldSlice('a');
    expect(Object.is(sliceAAfterPatch, sliceABefore)).toBe(false);
    expect(sliceAAfterPatch.isValid).toBe(false);
    expect(sliceAAfterPatch.error).toBe('Must exceed 100');

    validation.destroy();
    engine.destroy();
  });

  it('isolates custom validators and slice identity across structural preview() and rolled-back batches', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const titleValidator = vi.fn((val) => typeof val === 'string' && val.length > 0);
    const qtyValidator = vi.fn((val) => typeof val === 'number' && val > 0);
    validation.registerValidator('nonEmptyTitle', titleValidator);
    validation.registerValidator('positiveQty', qtyValidator);

    engine.compile({
      title: {
        value: 'Order',
        validations: [{ rule: 'nonEmptyTitle', message: 'Title required' }],
      },
      note: { value: 'ok' },
      items: {
        collection: {
          itemSchema: {
            qty: {
              value: 2,
              validations: [{ rule: 'positiveQty', message: 'Qty must be positive' }],
            },
          },
        },
      },
    });
    engine.appendItem('items', { qty: 3 });

    const sliceTitleBefore = validation.getFieldSlice('title');
    const sliceRowBefore = validation.getFieldSlice('items[0].qty');
    titleValidator.mockClear();
    qtyValidator.mockClear();

    const removePreview = engine.preview([
      { type: CommandType.RemoveItem, path: 'items', index: 0, origin: CommandOrigin.User },
    ]);
    expect(removePreview.deletedPaths).toContain('items[0].qty');

    const patchPreview = engine.preview([
      {
        type: CommandType.PatchMetadata,
        path: 'note',
        payload: { rule: '1' },
        origin: CommandOrigin.System,
      },
    ]);
    expect(patchPreview.changes['note']).toBe(1);

    expect(titleValidator).not.toHaveBeenCalled();
    expect(qtyValidator).not.toHaveBeenCalled();
    expect(Object.is(validation.getFieldSlice('title'), sliceTitleBefore)).toBe(true);
    expect(Object.is(validation.getFieldSlice('items[0].qty'), sliceRowBefore)).toBe(true);

    // Next unrelated commit triggers zero leftover validator calls after preview()
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'note',
      payload: 'after-preview',
      origin: CommandOrigin.User,
    });
    expect(titleValidator).not.toHaveBeenCalled();
    expect(qtyValidator).not.toHaveBeenCalled();

    // Rolled-back RemoveItem batch clears pendingDirtyPaths via onRollback()
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'items',
          index: 0,
          origin: CommandOrigin.User,
        });
        throw new Error('force remove rollback');
      }),
    ).toThrow('force remove rollback');
    expect(qtyValidator).not.toHaveBeenCalled();

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'note',
      payload: 'after-remove-rollback',
      origin: CommandOrigin.User,
    });
    expect(qtyValidator).not.toHaveBeenCalled();
    expect(titleValidator).not.toHaveBeenCalled();
    expect(Object.is(validation.getFieldSlice('title'), sliceTitleBefore)).toBe(true);
    expect(validation.getFieldSlice('items[0].qty')).toEqual(sliceRowBefore);

    // Rolled-back PatchMetadata batch restores schema and clears pending dirty paths before next commit
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({
          type: CommandType.PatchMetadata,
          path: 'title',
          payload: {
            validations: [
              { rule: 'nonEmptyTitle', message: 'Title required' },
              { rule: 'value != ""', message: 'Must not be empty' },
            ],
          },
          origin: CommandOrigin.System,
        });
        throw new Error('force patch rollback');
      }),
    ).toThrow('force patch rollback');
    titleValidator.mockClear();
    qtyValidator.mockClear();

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'note',
      payload: 'after-patch-rollback',
      origin: CommandOrigin.User,
    });
    expect(titleValidator).not.toHaveBeenCalled();
    expect(qtyValidator).not.toHaveBeenCalled();

    validation.destroy();
    engine.destroy();
  });
});
