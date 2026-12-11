import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, MigrationPolicyKind } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import {
  applyMigrations,
  ensureDefault,
  migrateLegacyDecimalState,
  renamePath,
} from '../src/core/migration';
import { HiddenValueBehavior, PrecisionMode } from '../src/core/model';
import { existingCollectionIndices } from '../src/core/state-io';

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

  it('undoes and redoes value edits', () => {
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 10,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('sum')).toMatchObject({ kind: 'value', value: 12 });

    expect(history.canUndo()).toBe(true);
    history.undo();
    expect(engine.getBlackboard().get('a')).toMatchObject({ kind: 'value', value: 1 });
    expect(engine.getBlackboard().get('sum')).toMatchObject({ kind: 'value', value: 3 });

    expect(history.canRedo()).toBe(true);
    history.redo();
    expect(engine.getBlackboard().get('a')).toMatchObject({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('sum')).toMatchObject({ kind: 'value', value: 12 });
  });

  it('records value-only commits without exporting, even when the oldest delta expires', () => {
    const e = new WtEngine();
    e.compile({
      price: { precision: PrecisionMode.Decimal, value: '10' },
      divisor: { value: 2 },
      ratio: { rule: 'price / divisor' },
      optionalNote: {},
    });
    const history = new EngineHistory(e, { maxDepth: 2 });
    history.attach();
    const exportState = vi.spyOn(e, 'exportState');
    const setDivisor = (n: number) =>
      e.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: n });

    setDivisor(5);
    e.batch((dispatch) => {
      dispatch({ type: CommandType.SetValue, path: 'optionalNote', payload: ['retained'] });
      dispatch({ type: CommandType.SetValue, path: 'divisor', payload: 0 });
    });
    e.batch((dispatch) => {
      dispatch({ type: CommandType.Delete, path: 'optionalNote' });
      dispatch({ type: CommandType.SetValue, path: 'divisor', payload: 4 });
    });
    expect(exportState).not.toHaveBeenCalled();
    expect(history.depth()).toEqual({ undo: 2, redo: 0 });

    expect(history.undo()).toBe(true);
    expect(e.getBlackboard().get('optionalNote')).toMatchObject({ value: ['retained'] });
    expect(e.getBlackboard().get('ratio')).toMatchObject({
      error: { code: ErrorCode.EvalDivisionByZero },
    });
    expect(history.undo()).toBe(true);
    expect(e.getBlackboard().get('ratio')).toMatchObject({ value: '2' });
    expect(history.undo()).toBe(false);
    expect(history.redo()).toBe(true);
    expect(history.redo()).toBe(true);
    expect(e.getBlackboard().get('optionalNote')).toBeUndefined();
    expect(e.getBlackboard().get('ratio')).toMatchObject({ value: '2.5' });
    history.detach();
    e.destroy();
  });

  it('uses full checkpoints for a row-key-only import between compact edits', () => {
    const e = new WtEngine();
    e.compile({ items: { collection: { itemSchema: { value: { value: 1 } } } } });
    e.appendItem('items');
    const history = new EngineHistory(e);
    history.attach();
    const firstRow = e.getCollectionRows('items')[0];
    const snapshot = e.exportState();
    const exportState = vi.spyOn(e, 'exportState');
    e.importState({ ...snapshot, rowKeys: { items: [{ key: 'restored-row', index: 0 }] } });
    expect(exportState).toHaveBeenCalledTimes(1);
    e.dispatch({ type: CommandType.SetValue, path: 'items[0].value', payload: 2 });
    expect(exportState).toHaveBeenCalledTimes(1);
    history.undo();
    expect(e.getCollectionRows('items')).toEqual([{ key: 'restored-row', index: 0 }]);
    history.undo();
    expect(e.getCollectionRows('items')).toEqual([firstRow]);
    history.redo();
    history.redo();
    expect(e.getCollectionRows('items')).toEqual([{ key: 'restored-row', index: 0 }]);
    expect(e.getBlackboard().get('items[0].value')).toMatchObject({ value: 2 });
    history.detach();
    e.destroy();
  });

  it('keeps snapshots returned by a migration unchanged when rebasing later deltas', () => {
    const e = new WtEngine();
    e.compile({ a: { value: 1 } });
    const h = new EngineHistory(e, { maxDepth: 1 });
    h.attach();
    const edit = (payload: number) =>
      e.dispatch({ type: CommandType.SetValue, path: 'a', payload });
    edit(2);
    const migrate = vi.fn((snapshot: ReturnType<WtEngine['exportState']>) => snapshot);
    h.migrate({ kind: MigrationPolicyKind.Transform, transform: migrate });
    edit(3);
    edit(4);
    expect(migrate.mock.results.map(({ value }) => value.values['a'])).toEqual([1, 2]);
    expect(h.undo()).toBe(true);
    expect(e.getBlackboard().get('a')).toMatchObject({ value: 3 });
    h.detach();
    e.destroy();
  });

  it('undoes and redoes collection row additions and removals', () => {
    const e = new WtEngine();
    e.compile({
      items: { collection: { itemSchema: { name: { value: 'Item' } } } },
      count: { rule: 'COUNT(items[*].name)' },
    });
    const h = new EngineHistory(e);
    h.attach();

    e.appendItem('items', { name: 'A' });
    expect(existingCollectionIndices(e.getSchema(), 'items')).toEqual([0]);
    h.undo();
    expect(existingCollectionIndices(e.getSchema(), 'items')).toEqual([]);
    h.redo();
    expect(existingCollectionIndices(e.getSchema(), 'items')).toEqual([0]);

    e.appendItem('items', { name: 'B' });
    e.removeItem('items', 0);
    expect(existingCollectionIndices(e.getSchema(), 'items')).toEqual([1]);

    h.undo();
    expect(existingCollectionIndices(e.getSchema(), 'items')).toEqual([0, 1]);
    expect(e.getBlackboard().get('items[0].name')).toMatchObject({ kind: 'value', value: 'A' });
    expect(e.getBlackboard().get('count')).toMatchObject({ kind: 'value', value: 2 });

    h.detach();
    e.destroy();
  });

  it('throws when attaching to an uncompiled engine', () => {
    const uncompiled = new WtEngine();
    const h = new EngineHistory(uncompiled);
    expect(() => h.attach()).toThrow('Engine not compiled. Call compile() first.');
    uncompiled.destroy();
  });

  it('undoes newly-set optional fields and redoes deletion of a field with a default', () => {
    const e = new WtEngine();
    e.compile({
      a: { value: 5 },
      optionalNote: {},
    });
    const h = new EngineHistory(e);
    h.attach();

    e.dispatch({
      type: CommandType.SetValue,
      path: 'optionalNote',
      payload: 'added',
      origin: CommandOrigin.User,
    });
    expect(e.getBlackboard().get('optionalNote')).toEqual({ kind: 'value', value: 'added' });

    h.undo();
    expect(e.getBlackboard().get('optionalNote')).toBeUndefined();

    e.dispatch({ type: CommandType.Delete, path: 'a', origin: CommandOrigin.User });
    expect(e.getBlackboard().get('a')).toBeUndefined();

    h.undo();
    expect(e.getBlackboard().get('a')).toEqual({ kind: 'value', value: 5 });

    expect(h.redo()).toBe(true);
    expect(e.getBlackboard().get('a')).toBeUndefined();

    h.detach();
    e.destroy();
  });

  it('clears undo and redo when resubscribing after an unversioned compile', () => {
    const detached = new EngineHistory(engine);
    const unsubscribe = detached.subscribe(() => {});
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 10 });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 20 });
    expect(detached.undo()).toBe(true);
    unsubscribe();

    engine.compile({ a: { value: 99 } });
    const stop = detached.subscribe(() => {});
    expect(detached.getSnapshot()).toMatchObject({ canUndo: false, canRedo: false });
    expect(detached.undo()).toBe(false);
    expect(engine.getBlackboard().get('a')).toMatchObject({ kind: 'value', value: 99 });

    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 100 });
    expect(detached.undo()).toBe(true);
    expect(engine.getBlackboard().get('a')).toMatchObject({ kind: 'value', value: 99 });
    stop();
  });

  it('clears history atomically on recompile under the beta.4 schema history policy', () => {
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 5,
      origin: CommandOrigin.User,
    });
    expect(history.canUndo()).toBe(true);

    engine.compile({ a: { value: 1 } });
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });

    history.migrate({ kind: MigrationPolicyKind.Clear });
    expect(history.canUndo()).toBe(false);
  });

  it('replays explicitly migrated checkpoints across a detached schema compile', () => {
    engine.compile({ a: { value: 1 } }, { schemaVersion: '1' });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
    expect(history.undo()).toBe(true);
    history.detach();
    engine.compile({ b: { value: 2 } }, { schemaVersion: '2' });
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...renamePath(state, 'a', 'b'), schemaVersion: '2' }),
    });

    expect(history.undo()).toBe(true);
    expect(engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 1 });
    const unsubscribe = history.subscribe(() => {});
    expect(history.redo()).toBe(true);
    expect(engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 2 });
    expect(history.redo()).toBe(true);
    expect(engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 3 });
    unsubscribe();
  });

  it('preserves migrated redo when only computed values or evaluation errors change', () => {
    engine.compile(
      { a: { value: 1 }, removed: { value: 'old' }, broken: { rule: 'a / 0' } },
      { schemaVersion: '1' },
    );
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
    expect(history.undo()).toBe(true);
    history.detach();
    engine.compile({ b: { value: 2 }, total: { rule: 'b * 2' } }, { schemaVersion: '2' });
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...renamePath(state, 'a', 'b'), schemaVersion: '2' }),
    });

    const unsubscribe = history.subscribe(() => {});
    expect.soft(history.depth()).toEqual({ undo: 1, redo: 1 });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values).toEqual({ b: 1, total: 2 });
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values).toEqual({ b: 2, total: 4 });
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values).toEqual({ b: 3, total: 6 });
    unsubscribe();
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
      engine.compile(
        { a: { value: 2 }, ...(change === 'a removed collection' ? {} : rows) },
        { schemaVersion: '2' },
      );
      const liveRows = engine.getCollectionRows('items');
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (state) => {
          if (change === 'reordered row keys')
            state.rowKeys = { items: [...(state.rowKeys?.['items'] ?? [])].reverse() };
          if (change === 'inferred rows at the same indices') delete state.rowKeys;
          return { ...state, schemaVersion: '2' };
        },
      });

      const unsubscribe = history.subscribe(() => {});
      expect(history.redo()).toBe(true);
      expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 3 });
      expect(engine.getCollectionRows('items')).toEqual(liveRows);
      unsubscribe();
    },
  );

  it('undoes to a row inferred from a migrated legacy checkpoint and redoes to the live empty collection', () => {
    const items = { collection: { itemSchema: { name: { value: 'Default' } } } };
    engine.compile(
      { items, 'items[0].name': { value: 'Saved' }, a: { value: 1 } },
      { schemaVersion: '1' },
    );
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    history.detach();
    engine.compile({ items, a: { value: 2 } }, { schemaVersion: '2' });
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => {
        delete state.rowKeys;
        return { ...state, schemaVersion: '2' };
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
    const migrated = { ...engine.exportState(), schemaVersion: '2' };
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
      transform: (state) => ({ ...state, schemaVersion: '2' }),
    });
    const unsubscribe = history.subscribe(() => {});
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual({ ...live, values: { ...live.values, a: 3 } });
    unsubscribe();
  });

  it.each([false, true])(
    'preserves the live value after a detached migration with subscriber=%s',
    (subscribe) => {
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
    },
  );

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
});

it('includes the concrete numeric path in a failing legacy migration', () => {
  const path = 'items[2].adjustments[1].amount';
  const state = { version: 1 as const, values: { [path]: 'invalid' }, errors: {} };
  const schema = {
    items: {
      collection: {
        itemSchema: {
          adjustments: {
            collection: {
              itemSchema: { amount: { precision: PrecisionMode.Decimal } },
            },
          },
        },
      },
    },
  };
  expect(() => migrateLegacyDecimalState(state, schema)).toThrow(
    expect.objectContaining({
      code: ErrorCode.MigrationError,
      details: { path },
      message: expect.stringContaining(path),
    }),
  );
  expect(state.values[path]).toBe('invalid');
});

describe('applyMigrations', () => {
  it('renames paths across versions', () => {
    const result = applyMigrations(
      { version: 1, values: { oldPrice: 42 }, errors: {} },
      { price: { value: 0 } },
      '1.0',
      '2.0',
      [
        {
          from: '1.0',
          to: '2.0',
          migrate: (s) => renamePath(s, 'oldPrice', 'price'),
        },
      ],
    );
    expect(result.steps).toEqual(['1.0→2.0']);
    expect(result.state.values['price']).toBe(42);
    expect(result.state.values['oldPrice']).toBeUndefined();
  });

  it('injects defaults', () => {
    const result = applyMigrations(
      { version: 1, values: {}, errors: {} },
      { taxRate: { value: 0.08 } },
      '1.0',
      '1.1',
      [
        {
          from: '1.0',
          to: '1.1',
          migrate: (s) => ensureDefault(s, 'taxRate', 0.08),
        },
      ],
    );
    expect(result.state.values['taxRate']).toBe(0.08);
  });

  it('throws when a step is missing', () => {
    expect(() =>
      applyMigrations({ version: 1, values: {}, errors: {} }, {}, '1.0', '3.0', [
        { from: '1.0', to: '2.0', migrate: (s) => s },
      ]),
    ).toThrow(/No migration path/);
  });

  it('deep-clones array values during migration', () => {
    const sourceArray = ['a', 'b'];
    const initial = { version: 1 as const, values: { list: sourceArray }, errors: {} };
    const result = applyMigrations(initial, {}, '1.0', '2.0', [
      {
        from: '1.0',
        to: '2.0',
        migrate: (s) => ensureDefault(s, 'otherList', ['x']),
      },
    ]);
    (result.state.values['list'] as string[]).push('c');
    expect(sourceArray).toEqual(['a', 'b']);
  });

  it('automatically infers source version from state.schemaVersion and stamps target schemaVersion', () => {
    const engine = new WtEngine();
    engine.compile({
      version: '1.0',
      fields: {
        oldPrice: { type: 'number', value: 99 },
      },
    });
    const exported = engine.exportState();
    expect(exported.schemaVersion).toBe('1.0');

    const migrated = applyMigrations(exported, { price: { value: 0 } }, '2.0', [
      {
        from: '1.0',
        to: '2.0',
        migrate: (s) => renamePath(s, 'oldPrice', 'price'),
      },
    ]);
    expect(migrated.from).toBe('1.0');
    expect(migrated.to).toBe('2.0');
    expect(migrated.state.schemaVersion).toBe('2.0');
    expect(migrated.state.values['price']).toBe(99);
    engine.destroy();
  });

  it('preserves and deep-clones rowKeys on same-version applyMigrations()', () => {
    const originalEntries = [
      { key: 'items#0', index: 0 },
      { key: 'items#2', index: 2 },
    ];
    const snapshot = {
      version: 1 as const,
      schemaVersion: '1.2.0',
      values: { 'items[0].name': 'Gold', 'items[2].name': 'Cash' },
      errors: {},
      rowKeys: { items: originalEntries },
    };

    const result = applyMigrations(snapshot, {}, '1.2.0', []);
    expect(result.steps).toEqual([]);
    expect(result.state.rowKeys).toEqual({
      items: [
        { key: 'items#0', index: 0 },
        { key: 'items#2', index: 2 },
      ],
    });
    expect(result.state.rowKeys).not.toBe(snapshot.rowKeys);
    expect(result.state.rowKeys?.['items']).not.toBe(originalEntries);

    const mutableEntries = result.state.rowKeys?.['items'] as Array<{ key: string; index: number }>;
    const firstEntry = mutableEntries[0];
    expect(firstEntry).toBeDefined();
    if (firstEntry) {
      firstEntry.key = 'mutated';
    }
    mutableEntries.push({ key: 'items#9', index: 9 });

    expect(snapshot.rowKeys.items).toEqual([
      { key: 'items#0', index: 0 },
      { key: 'items#2', index: 2 },
    ]);
  });

  it('preserves sparse rowKeys through multi-step renamePath() and ensureDefault() into importState()', () => {
    const v1Schema = {
      oldTitle: { value: 'Draft' },
      items: { collection: { itemSchema: { name: { value: '' } } } },
    };
    const v1Engine = new WtEngine();
    v1Engine.compile(v1Schema, { schemaVersion: '1.0' });
    v1Engine.appendItem('items', { name: 'First' });
    v1Engine.appendItem('items', { name: 'Second' });
    v1Engine.appendItem('items', { name: 'Third' });
    v1Engine.removeItem('items', 1);

    const exported = v1Engine.exportState();
    const expectedRows = v1Engine.getCollectionRows('items');
    expect(expectedRows).toHaveLength(2);
    expect(expectedRows.map((row) => row.index)).toEqual([0, 2]);
    v1Engine.destroy();

    const v2Schema = {
      title: { value: '' },
      currency: { value: 'USD' },
      items: { collection: { itemSchema: { name: { value: '' } } } },
    };

    const migrated = applyMigrations(exported, v2Schema, '2.0', [
      {
        from: '1.0',
        to: '1.1',
        migrate: (s) => renamePath(s, 'oldTitle', 'title'),
      },
      {
        from: '1.1',
        to: '2.0',
        migrate: (s) => ensureDefault(s, 'currency', 'USD'),
      },
    ]);

    expect(migrated.steps).toEqual(['1.0→1.1', '1.1→2.0']);
    expect(migrated.state.rowKeys?.['items']).toEqual(expectedRows);

    const v2Engine = new WtEngine();
    v2Engine.compile(v2Schema, { schemaVersion: '2.0' });
    v2Engine.importState(migrated.state);

    expect(v2Engine.getBlackboard().get('title')).toMatchObject({ kind: 'value', value: 'Draft' });
    expect(v2Engine.getBlackboard().get('currency')).toMatchObject({ kind: 'value', value: 'USD' });
    expect(v2Engine.getCollectionRows('items')).toEqual(expectedRows);
    expect(v2Engine.getBlackboard().get('items[0].name')).toMatchObject({
      kind: 'value',
      value: 'First',
    });
    expect(v2Engine.getBlackboard().get('items[2].name')).toMatchObject({
      kind: 'value',
      value: 'Third',
    });
    v2Engine.destroy();
  });

  it('preserves nested row data and identity when renamePath() renames a collection root', () => {
    const initial = {
      version: 1 as const,
      schemaVersion: '1.0',
      values: {
        'oldItems[0].name': 'Alpha',
        'oldItems[0].notes[3].text': 'Submitted',
        'oldItemsBackup[0].name': 'Beta',
      },
      errors: {
        'oldItems[0].calculated': {
          code: ErrorCode.EvalDivisionByZero,
          message: 'Invalid',
          path: 'oldItems[0].calculated',
          dependencyPath: 'oldItems[0].notes[3].text',
          dependencyChain: [
            'oldItems[0].notes[3].text',
            'oldItemsBackup[0].name',
            'oldItems[0].calculated',
          ],
        },
        total: {
          code: ErrorCode.EvalDivisionByZero,
          message: 'Invalid',
          dependencyPath: 'oldItems[0].calculated',
        },
      },
      rowKeys: {
        oldItems: [{ key: 'oldItems#0', index: 0 }],
        'oldItems[0].notes': [{ key: 'notes#1', index: 3 }],
        oldItemsBackup: [{ key: 'oldItemsBackup#2', index: 0 }],
      },
    };

    const renamed = renamePath(initial, 'oldItems', 'newItems');
    expect(renamed.rowKeys?.['oldItems']).toBeUndefined();
    expect(renamed.rowKeys?.['newItems']).toEqual([{ key: 'oldItems#0', index: 0 }]);
    expect(renamed.rowKeys?.['newItems[0].notes']).toEqual([{ key: 'notes#1', index: 3 }]);
    expect(renamed.rowKeys?.['oldItemsBackup']).toEqual(initial.rowKeys.oldItemsBackup);
    expect(renamed.errors).toEqual({
      'newItems[0].calculated': {
        ...initial.errors['oldItems[0].calculated'],
        path: 'newItems[0].calculated',
        dependencyPath: 'newItems[0].notes[3].text',
        dependencyChain: [
          'newItems[0].notes[3].text',
          'oldItemsBackup[0].name',
          'newItems[0].calculated',
        ],
      },
      total: { ...initial.errors.total, dependencyPath: 'newItems[0].calculated' },
    });
    expect(initial.errors.total.dependencyPath).toBe('oldItems[0].calculated');
    expect(renamed.values).toEqual({
      'newItems[0].name': 'Alpha',
      'newItems[0].notes[3].text': 'Submitted',
      'oldItemsBackup[0].name': 'Beta',
    });
    expect(initial.values['oldItems[0].name']).toBe('Alpha');

    const engine = new WtEngine();
    engine.compile({
      newItems: {
        collection: {
          itemSchema: {
            name: { value: 'Untitled' },
            notes: { collection: { itemSchema: { text: { value: '' } } } },
          },
        },
      },
    });
    engine.importState(renamed);
    expect(engine.getBlackboard().get('newItems[0].name')).toEqual({
      kind: 'value',
      value: 'Alpha',
    });
    expect(engine.getBlackboard().get('newItems[0].notes[3].text')).toEqual({
      kind: 'value',
      value: 'Submitted',
    });
    expect(engine.getCollectionRowKey('newItems[0].notes', 3)).toBe('notes#1');
    engine.destroy();
  });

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
          return [
            { type: CommandType.SetValue, path: 'a', payload: 30, origin: CommandOrigin.System },
          ];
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

    expect(events).toEqual([
      'init',
      'onCompile',
      'derive:SET_VALUE:a',
      'derive:SET_VALUE:a',
      'after:a',
      'onDestroy',
    ]);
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
    expect(e.resolveCollectionPath('groups[0].items', secondKey, 'total')).toBe(
      'groups[0].items[1].total',
    );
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

  it('notifies afterTransaction without recording duplicate EngineHistory checkpoints on metadata-only visibility flips', () => {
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
    expect(exportStateSpy).not.toHaveBeenCalled();
    expect(h.canUndo()).toBe(false);
    expect(h.depth()).toEqual({ undo: 0, redo: 0 });

    h.detach();
    e.destroy();
  });
});
