import { describe, it, expect, vi } from 'vitest';

import { migrateHistoryToEngine, rebindOwnedHistory } from '../src/adapter';
import { CommandOrigin, CommandType, ErrorCode, MigrationPolicyKind } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { HiddenValueBehavior } from '../src/core/model';

describe('applyMigrations', () => {
  it('invokes WtPlugin onCompile, deriveCommands, and afterTransaction hooks', () => {
    const engine = new WtEngine();
    const events: string[] = [];

    engine.registerPlugin({
      name: 'audit-plugin',
      init: () => events.push('init'),
      onCompile: () => events.push('onCompile'),
      deriveCommands: (cmd) => {
        events.push(`derive:${cmd.type}:${cmd.path}`);
        if (cmd.type === CommandType.SetValue && cmd.path === 'a' && cmd.payload === 3) {
          return [{ type: CommandType.SetValue, path: 'a', payload: 30, origin: CommandOrigin.System }];
        }
        return [];
      },
      afterTransaction: (cs) => {
        events.push(`after:${Object.keys(cs.changes).join(',')}`);
      },
      onDestroy: () => events.push('onDestroy'),
    });

    engine.compile({ a: { value: 1 } });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 3,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 30 });
    engine.destroy();

    expect(events).toEqual(['init', 'onCompile', 'derive:SET_VALUE:a', 'derive:SET_VALUE:a', 'after:a', 'onDestroy']);
  });

  it('rejects undo when a snapshot schema version differs from the engine', () => {
    const e = new WtEngine();
    e.compile({
      version: '1.0',
      fields: { a: { type: 'text', value: 'x' } },
    });
    const h = new EngineHistory(e);
    h.attach();

    e.dispatch({ type: CommandType.SetValue, path: 'a', payload: 'y', origin: CommandOrigin.User });
    h.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...state, schemaVersion: '2.0' }),
    });

    expect(() => h.undo()).toThrow(ErrorCode.HistorySchemaVersionMismatch);
    h.detach();
    e.destroy();
  });

  it('keeps the undo stack intact when undo hits a version mismatch', () => {
    const e = new WtEngine();
    e.compile({ version: '1.0', fields: { a: { type: 'text', value: 'x' } } });
    const h = new EngineHistory(e);
    h.attach();

    e.dispatch({ type: CommandType.SetValue, path: 'a', payload: 'y', origin: CommandOrigin.User });
    const before = h.depth();
    h.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...state, schemaVersion: '2.0' }),
    });

    expect(() => h.undo()).toThrow(ErrorCode.HistorySchemaVersionMismatch);
    expect(h.depth()).toEqual(before);
    expect(h.canUndo()).toBe(true);
    expect(h.canRedo()).toBe(false);

    h.detach();
    e.destroy();
  });

  it('keeps both stacks intact when redo hits a version mismatch', () => {
    const e = new WtEngine();
    e.compile({ version: '1.0', fields: { a: { type: 'text', value: 'x' } } });
    const h = new EngineHistory(e);
    h.attach();

    e.dispatch({ type: CommandType.SetValue, path: 'a', payload: 'y', origin: CommandOrigin.User });
    h.undo();
    const before = h.depth();
    h.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...state, schemaVersion: '2.0' }),
    });

    expect(() => h.redo()).toThrow(ErrorCode.HistorySchemaVersionMismatch);
    expect(h.depth()).toEqual(before);
    expect(h.canUndo()).toBe(false);
    expect(h.canRedo()).toBe(true);

    h.detach();
    e.destroy();
  });

  it('preserves nested collection rowKey identity and sparse indices across undo, redo, and importState', () => {
    const e = new WtEngine();
    e.compile(
      {
        groups: {
          collection: {
            itemSchema: {
              rate: { value: 2 },
              items: {
                collection: {
                  itemSchema: {
                    amount: { value: 0 },
                    total: { rule: 'amount * $parent.rate' },
                  },
                },
              },
            },
          },
        },
        grandTotal: { rule: 'SUM(groups[*].items[*].total)' },
      },
      { schemaVersion: '1.0' },
    );
    const h = new EngineHistory(e);
    h.attach();

    e.appendItem('groups', { rate: 2 });
    e.appendItem('groups[0].items', { amount: 10 });
    e.appendItem('groups[0].items', { amount: 20 });
    e.appendItem('groups[0].items', { amount: 30 });

    const initialGroups = e.getCollectionRows('groups');
    const initialItems = e.getCollectionRows('groups[0].items');
    const firstKey = initialItems[0]?.key ?? '';
    const secondKey = initialItems[1]?.key ?? '';
    const thirdKey = initialItems[2]?.key ?? '';
    expect(e.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 120 });

    // Remove first and third rows by stable key -> leaves sparse index 1
    e.removeItemByKey('groups[0].items', firstKey);
    e.removeItemByKey('groups[0].items', thirdKey);
    expect(e.getCollectionRows('groups[0].items')).toEqual([{ key: secondKey, index: 1 }]);
    expect(e.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 40 });

    // Undo restores index 2 with its exact original key
    expect(h.undo()).toBe(true);
    expect(e.getCollectionRows('groups[0].items')).toEqual([
      { key: secondKey, index: 1 },
      { key: thirdKey, index: 2 },
    ]);
    expect(e.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 100 });

    // Undo again restores index 0 with its exact original key
    expect(h.undo()).toBe(true);
    expect(e.getCollectionRows('groups')).toEqual(initialGroups);
    expect(e.getCollectionRows('groups[0].items')).toEqual(initialItems);
    expect(e.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 120 });

    // Redo twice returns cleanly to sparse index 1 with the exact surviving key
    expect(h.redo()).toBe(true);
    expect(h.redo()).toBe(true);
    expect(e.getCollectionRows('groups[0].items')).toEqual([{ key: secondKey, index: 1 }]);
    expect(e.resolveCollectionPath('groups[0].items', secondKey, 'total')).toBe('groups[0].items[1].total');
    expect(e.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 40 });

    h.detach();
    e.destroy();
  });

  it('invokes afterTransaction and records EngineHistory checkpoints for value-less collection edits', () => {
    const e = new WtEngine();
    const afterTransactionSpy = vi.fn();
    e.registerPlugin({
      name: 'row-observer',
      init: () => {},
      afterTransaction: afterTransactionSpy,
      onDestroy: () => {},
    });
    e.compile({
      emptyItems: {
        collection: {
          itemSchema: {},
        },
      },
    });

    const h = new EngineHistory(e);
    h.attach();

    e.appendItem('emptyItems');
    expect(afterTransactionSpy).toHaveBeenCalledTimes(1);
    expect(e.getCollectionRows('emptyItems')).toHaveLength(1);
    expect(h.depth()).toEqual({ undo: 1, redo: 0 });

    e.removeItem('emptyItems', 0);
    expect(afterTransactionSpy).toHaveBeenCalledTimes(2);
    expect(e.getCollectionRows('emptyItems')).toEqual([]);
    expect(h.depth()).toEqual({ undo: 2, redo: 0 });

    expect(h.undo()).toBe(true);
    expect(e.getCollectionRows('emptyItems')).toHaveLength(1);
    expect(h.undo()).toBe(true);
    expect(e.getCollectionRows('emptyItems')).toEqual([]);

    h.detach();
    e.destroy();
  });

  it('records one reversible checkpoint for a visibility-only metadata change', () => {
    const e = new WtEngine();
    const afterTransactionSpy = vi.fn();
    e.registerPlugin({
      name: 'vis-observer',
      init: () => {},
      afterTransaction: afterTransactionSpy,
      onDestroy: () => {},
    });
    e.compile({
      note: {
        value: 'kept',
        visibility: { rule: 'true', onHide: HiddenValueBehavior.Preserve },
      },
    });

    const h = new EngineHistory(e);
    h.attach();
    const exportStateSpy = vi.spyOn(e, 'exportState');

    const cs = e.dispatch({
      type: CommandType.PatchMetadata,
      path: 'note',
      payload: {
        visibility: { rule: 'false', onHide: HiddenValueBehavior.Preserve },
      },
      origin: CommandOrigin.User,
    });
    expect(cs.visibilityChanges).toEqual({ note: false });
    expect(afterTransactionSpy).toHaveBeenCalledTimes(1);
    expect(exportStateSpy).toHaveBeenCalledTimes(1);
    expect(h.depth()).toEqual({ undo: 1, redo: 0 });
    expect(h.undo()).toBe(true);
    expect(e.isFieldVisible('note')).toBe(true);
    expect(h.redo()).toBe(true);
    expect(e.isFieldVisible('note')).toBe(false);

    h.detach();
    e.destroy();
  });

  it('clears the baseline compile revision when a failing migration swaps to an uncompiled engine', () => {
    const first = new WtEngine();
    first.compile({ a: { value: 1 } });
    const h = new EngineHistory(first);
    h.attach();
    first.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 2,
      origin: CommandOrigin.User,
    });
    expect(h.depth()).toEqual({ undo: 1, redo: 0 });

    const replacement = new WtEngine();
    expect(() =>
      migrateHistoryToEngine(h, { kind: MigrationPolicyKind.Clear }, () => {
        rebindOwnedHistory(h, replacement, 'replace');
        throw new Error('Compile failed after swap');
      }),
    ).toThrow('Compile failed after swap');

    // Compiling the uncompiled replacement later produces compileRevision 1, matching first.
    // Stale checkpoints from first must not be treated as valid for replacement.
    replacement.compile({ a: { value: 100 } });
    expect(h.depth()).toEqual({ undo: 0, redo: 0 });
    expect(h.canUndo()).toBe(false);
    expect(h.undo()).toBe(false);
    expect(replacement.getBlackboard().get('a')).toEqual({ kind: 'value', value: 100 });

    h.detach();
    first.destroy();
    replacement.destroy();
  });

  it('keeps valueOnly compact deltas when an inner structural batch rolls back inside an outer value batch', () => {
    const e = new WtEngine();
    e.compile({
      a: { value: 1 },
      items: { collection: { itemSchema: { price: { value: 5 } } } },
    });
    const h = new EngineHistory(e);
    h.attach();
    const exportStateSpy = vi.spyOn(e, 'exportState');

    e.batch((dispatch) => {
      dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 2,
        origin: CommandOrigin.User,
      });
      try {
        e.batch((innerDispatch) => {
          innerDispatch({
            type: CommandType.PatchMetadata,
            path: 'temp',
            payload: { value: 99 },
            origin: CommandOrigin.User,
          });
          innerDispatch({
            type: CommandType.AppendItem,
            path: 'items',
            payload: { price: 10 },
            origin: CommandOrigin.User,
          });
          throw new Error('rollback inner structural edits');
        });
      } catch {
        // Caught inner structural rollback must not taint the outer value-only commit.
      }
    });

    expect(exportStateSpy).not.toHaveBeenCalled();
    expect(e.getCollectionRows('items')).toEqual([]);
    expect(e.getSchema()['temp']).toBeUndefined();
    expect(h.undo()).toBe(true);
    expect(e.getBlackboard().get('a')).toEqual({ kind: 'value', value: 1 });
    expect(h.redo()).toBe(true);
    expect(e.getBlackboard().get('a')).toEqual({ kind: 'value', value: 2 });

    h.detach();
    e.destroy();
  });
});
