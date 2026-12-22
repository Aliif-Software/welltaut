import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, MigrationPolicyKind } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { renamePath } from '../src/core/migration';
import { type ExportedEngineState, type EngineStateV1 } from '../src/core/model';

// These migrations deliberately exercise the legacy reader, which infers
// numeric order and accepts snapshots without keys.
function legacySnapshot(state: ExportedEngineState, schemaVersion: string): EngineStateV1 {
  return { version: 1, schemaVersion, values: state.values, errors: state.errors };
}

describe('EngineHistory', () => {
  let engine: WtEngine;
  let history: EngineHistory;

  beforeEach(() => {
    engine = new WtEngine();
    engine.compile({
      a: { value: 1 },
      b: { value: 2 },
      sum: { rule: 'a + b' },
    });
    history = new EngineHistory(engine);
    history.attach();
  });

  afterEach(() => {
    history.detach();
    engine.destroy();
  });

  it('refreshes snapshot on transform failure and supports retry or fresh edits', () => {
    engine.compile({ a: { value: 1 } }, { schemaVersion: '1' });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
    expect(history.undo()).toBe(true);
    const listener = vi.fn();
    const stop = history.subscribe(listener);
    expect(() =>
      history.migrate(
        {
          kind: MigrationPolicyKind.Transform,
          transform: () => {
            throw new Error('Bad transform');
          },
        },
        () => engine.compile({ b: { value: 2 } }, { schemaVersion: '2' }),
      ),
    ).toThrow('Bad transform');

    expect(listener).toHaveBeenCalledTimes(1);
    expect(history.getSnapshot()).toMatchObject({
      canUndo: false,
      canRedo: false,
      depth: { undo: 0, redo: 0 },
    });

    engine.dispatch({ type: CommandType.SetValue, path: 'b', payload: 2 });
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'b', payload: { rule: undefined } });
    engine.importState(engine.exportState());
    expect(listener).toHaveBeenCalledTimes(1);
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...renamePath(state, 'a', 'b'), schemaVersion: '2' }),
    });
    expect(history.depth()).toEqual({ undo: 1, redo: 1 });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.b).toBe(1);

    expect(() =>
      history.migrate(
        {
          kind: MigrationPolicyKind.Transform,
          transform: () => {
            throw new Error('Second bad transform');
          },
        },
        () => engine.compile({ c: { value: 10 } }, { schemaVersion: '3' }),
      ),
    ).toThrow('Second bad transform');
    expect(history.getSnapshot()).toMatchObject({ canUndo: false, canRedo: false });
    engine.dispatch({ type: CommandType.SetValue, path: 'c', payload: 11 });
    expect(history.canUndo()).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'c', payload: 12 });
    expect(history.canUndo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.c).toBe(11);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.c).toBe(10);
    expect(history.undo()).toBe(false);
    stop();
  });

  it('keeps the recompiled baseline when a migration retry returns the old version', () => {
    const schema = { a: { value: 0 } };
    engine.compile(schema, { schemaVersion: '1' });
    const failure = new Error('Bad transform');
    expect(() =>
      history.migrate(
        {
          kind: MigrationPolicyKind.Transform,
          transform: () => {
            throw failure;
          },
        },
        () => engine.compile(schema, { schemaVersion: '2' }),
      ),
    ).toThrow(failure);

    const baseline = history.getSnapshot();
    expect(() =>
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (state) => ({ ...state, values: { a: 1 } }),
      }),
    ).toThrow(ErrorCode.HistorySchemaVersionMismatch);
    expect(history.getSnapshot()).toBe(baseline);

    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(0);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toBe(2);
  });

  it('rejects a stale redo checkpoint before replacing either stack and allows a corrected retry', () => {
    const schema = { a: { value: 1 } };
    const targetVersion = '2';
    engine.compile(schema, { schemaVersion: '1' });
    for (const payload of [2, 3]) {
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
    }
    expect(history.undo()).toBe(true);
    const upgrade = (state: ExportedEngineState) => ({ ...state, schemaVersion: targetVersion });
    expect(() =>
      history.migrate(
        {
          kind: MigrationPolicyKind.Transform,
          transform: (state) => (state.values.a === 3 ? state : upgrade(state)),
        },
        () => engine.compile({ a: { value: 2 } }, { schemaVersion: targetVersion }),
      ),
    ).toThrow(ErrorCode.HistorySchemaVersionMismatch);
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });

    history.migrate({ kind: MigrationPolicyKind.Transform, transform: upgrade });
    expect(history.depth()).toEqual({ undo: 1, redo: 1 });
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toBe(3);
    expect(history.undo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(1);
  });

  it('starts a new history on a metadata-only edit after a failed migration', () => {
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 4 });
    expect(() =>
      history.migrate(
        {
          kind: MigrationPolicyKind.Transform,
          transform: () => {
            throw new Error('Bad transform');
          },
        },
        () => engine.compile({ next: { value: 10 } }, { schemaVersion: '2' }),
      ),
    ).toThrow('Bad transform');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'next',
      payload: { validations: [{ rule: 'false', message: 'Invalid' }] },
    });
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: (state) => state });
    expect(history.undo()).toBe(true);
    expect(engine.getSchema().next?.validations).toBeUndefined();
    expect(engine.exportState().values).toEqual({ next: 10 });
    expect(history.redo()).toBe(true);
    expect(engine.getSchema().next?.validations).toHaveLength(1);
  });

  it('captures a live row identity change even when migrated editable values match', () => {
    const schema = {
      items: { collection: { itemSchema: { name: { value: 'Row' } } } },
      'items[0].name': { value: 'Row' },
    };
    engine.compile(schema, { schemaVersion: '1' });
    const oldKey = engine.getCollectionRowKey('items', 0);
    history.detach();
    engine.compile(schema, { schemaVersion: '2' });
    engine.importState({
      ...engine.exportState(),
      rowKeys: { items: [{ key: 'new-row', index: 0 }] },
      order: { items: ['new-row'] },
    });
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...state, schemaVersion: '2' }),
    });

    expect(history.undo()).toBe(true);
    expect(engine.getCollectionRowKey('items', 0)).toBe(oldKey);
    expect(history.redo()).toBe(true);
    expect(engine.getCollectionRowKey('items', 0)).toBe('new-row');
  });

  it.each(['a removed collection', 'reordered row keys', 'inferred rows at the same indices'])(
    'preserves migrated redo with %s',
    (change) => {
      const items = { collection: { itemSchema: { name: { value: 'Row' } } } };
      const rows = {
        items,
        'items[0].name': { value: 'First' },
        'items[3].name': { value: 'Last' },
      };
      engine.compile({ a: { value: 1 }, ...rows }, { schemaVersion: '1' });
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
      expect(history.undo()).toBe(true);
      history.detach();
      engine.compile({ a: { value: 2 }, ...(change === 'a removed collection' ? {} : rows) }, { schemaVersion: '2' });
      const liveRows = engine.getCollectionRows('items');
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (state) => {
          const legacy = legacySnapshot(state, '2');
          if (change === 'reordered row keys') legacy.rowKeys = { items: [...(state.rowKeys?.items ?? [])].reverse() };
          if (change === 'a removed collection' && state.rowKeys) legacy.rowKeys = state.rowKeys;
          return legacy;
        },
      });

      const unsubscribe = history.subscribe(() => {});
      expect(history.redo()).toBe(true);
      expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 3 });
      expect(engine.getCollectionRows('items')).toEqual(liveRows);
      unsubscribe();
    },
  );

  it.each([true, false])(
    'preserves inferred row identity on repeated migration replay (declared collection %s)',
    (declared) => {
      const schema = {
        ...(declared ? { items: { collection: { itemSchema: { name: {} } } } } : {}),
        'items[3].name': { value: 'Saved' },
      };
      engine.compile({ ...schema, a: { value: 1 } }, { schemaVersion: '1' });
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
      history.detach();
      engine.compile({ ...schema, a: { value: 2 } }, { schemaVersion: '2' });
      const rows = { items: [{ index: 3, key: 'retained' }] };
      engine.importState({
        ...engine.exportState(),
        rowKeys: rows,
        order: { items: ['retained'] },
      });
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (state) => {
          return legacySnapshot(state, '2');
        },
      });
      for (const value of [1, 2, 1, 2]) {
        expect(value === 1 ? history.undo() : history.redo()).toBe(true);
        expect(engine.exportState().values.a).toBe(value);
        expect(engine.exportCollectionRows()).toEqual(rows);
      }
    },
  );

  it('undoes to a row inferred from a migrated legacy checkpoint and redoes to the live empty collection', () => {
    const items = { collection: { itemSchema: { name: { value: 'Default' } } } };
    engine.compile({ items, 'items[0].name': { value: 'Saved' }, a: { value: 1 } }, { schemaVersion: '1' });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    history.detach();
    engine.compile({ items, a: { value: 2 } }, { schemaVersion: '2' });
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => {
        return legacySnapshot(state, '2');
      },
    });

    expect(history.undo()).toBe(true);
    expect.soft(engine.getCollectionRows('items').map((row) => row.index)).toEqual([0]);
    expect.soft(engine.exportState().values).toEqual({ 'items[0].name': 'Saved', a: 2 });
    expect(history.redo()).toBe(true);
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(engine.exportState().values).toEqual({ a: 2 });
  });

  it('preserves migrated redo when a concrete nested template removes a collection', () => {
    const kids = {
      collection: {
        itemSchema: {
          name: { value: 'Kid' },
          logs: { collection: { itemSchema: { message: { value: 'Log' } } } },
        },
      },
    };
    engine.compile(
      { a: { value: 1 }, groups: { collection: { itemSchema: { kids } } } },
      {
        schemaVersion: '1',
      },
    );
    for (const index of [0, 1]) {
      engine.appendItem('groups');
      engine.appendItem(`groups[${index}].kids`);
      engine.appendItem(`groups[${index}].kids[0].logs`);
    }
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
    expect(history.undo()).toBe(true);
    const removedLogs = 'groups[0].kids[0].logs';
    const retainedLogs = 'groups[1].kids[0].logs';
    const migrateLogs = (state: ExportedEngineState) => {
      const next = { ...state, schemaVersion: '2' };
      delete next.values[`${removedLogs}[0].message`];
      if (next.rowKeys) delete next.rowKeys[removedLogs];
      if (next.version === 2) {
        delete next.order[removedLogs];
        next.presentContainers = next.presentContainers.filter((path) => path !== removedLogs);
      }
      return next;
    };
    const migrated = migrateLogs(engine.exportState());
    const schema = engine.getSchema();
    schema['groups[0].kids'] = { collection: { itemSchema: { name: { value: 'Kid' } } } };
    delete schema[removedLogs];
    delete schema[`${removedLogs}[0].message`];
    for (const path of Object.keys(schema)) {
      if (path.startsWith('groups[1].')) delete schema[path];
    }

    history.detach();
    engine.compile(schema, { schemaVersion: '2' });
    engine.importState(migrated);
    const live = engine.exportState();
    engine.importState(migrated);
    expect(engine.exportState()).toEqual(live);
    expect(engine.getCollectionRows(removedLogs)).toEqual([]);
    expect(engine.getCollectionRows(retainedLogs)).toEqual(migrated.rowKeys?.[retainedLogs]);
    expect(live.values[`${retainedLogs}[0].message`]).toBe('Log');

    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: migrateLogs,
    });
    const unsubscribe = history.subscribe(() => {});
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual({ ...live, values: { ...live.values, a: 3 } });
    unsubscribe();
  });

  it.each([false, true])('preserves the live value after a detached migration with subscriber=%s', (subscribe) => {
    engine.compile({ a: { value: 1 } }, { schemaVersion: '1' });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    history.detach();
    engine.compile({ b: { value: 9 } }, { schemaVersion: '2' });
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...renamePath(state, 'a', 'b'), schemaVersion: '2' }),
    });
    const unsubscribe = subscribe ? history.subscribe(() => {}) : undefined;

    expect(history.undo()).toBe(true);
    expect.soft(engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 2 });
    expect(history.redo()).toBe(true);
    expect(engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 9 });
    unsubscribe?.();
  });

  it('keeps a manual attach alive after a temporary subscriber unmounts', () => {
    const unsubscribe = history.subscribe(vi.fn());
    unsubscribe();

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 7,
      origin: CommandOrigin.User,
    });
    expect(history.canUndo()).toBe(true);
  });

  it('does not notify a new subscriber synchronously during subscribe', () => {
    const fresh = new EngineHistory(engine);
    const listener = vi.fn();
    const unsubscribe = fresh.subscribe(listener);

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('attaches when compile happens after subscribe', () => {
    const deferredEngine = new WtEngine();
    const deferred = new EngineHistory(deferredEngine);
    const unsubscribe = deferred.subscribe(vi.fn());

    deferredEngine.compile({ a: { value: 1 } });
    deferredEngine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 2,
      origin: CommandOrigin.User,
    });

    expect(deferred.getSnapshot().canUndo).toBe(true);
    expect(deferred.undo()).toBe(true);
    expect(deferredEngine.getBlackboard().get('a')).toMatchObject({ kind: 'value', value: 1 });

    unsubscribe();
    deferredEngine.destroy();
  });

  it('notifies subscribers with a cached history snapshot', () => {
    const listener = vi.fn();
    const unsubscribe = history.subscribe(listener);

    expect(history.getSnapshot().canUndo).toBe(false);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 5,
      origin: CommandOrigin.User,
    });

    expect(listener).toHaveBeenCalled();
    expect(history.getSnapshot().canUndo).toBe(true);
    unsubscribe();
  });

  it('rejects invalid maxDepth options', () => {
    for (const maxDepth of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => new EngineHistory(engine, { maxDepth })).toThrow(
        expect.objectContaining({ code: ErrorCode.InvalidCommand }),
      );
    }
  });
});
