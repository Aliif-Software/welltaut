import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, FieldMetadataKey, MigrationPolicyKind } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { renamePath } from '../src/core/migration';
import { type ExportedEngineState, PrecisionMode } from '../src/core/model';
import { existingCollectionIndices } from '../src/core/state-io';
import { WtValidation } from '../src/validation/wt-validation';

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
    const setDivisor = (n: number) => e.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: n });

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
    e.importState({
      ...snapshot,
      rowKeys: { items: [{ key: 'restored-row', index: 0 }] },
      order: { items: ['restored-row'] },
    });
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

  it('preserves declarations and keeps tracking silent patches across a same-schema transform', () => {
    const validation = new WtValidation(engine);
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'sum', payload: { rule: 'a * b' } });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
    expect(history.undo()).toBe(true);
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: (state) => state });
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.sum).toBe(6);
    expect(history.undo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.sum).toBe(3);
    expect(history.redo()).toBe(true);
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: (state) => state });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'a',
      payload: { validations: [{ rule: 'value > 4', message: 'Too small' }] },
    });
    expect(validation.getValidationStatus().ready).toBe(false);
    expect(history.undo()).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(true);
    expect(engine.getSchema().sum?.rule).toBe('a * b');
  });

  it('keeps snapshots returned by a migration unchanged when rebasing later deltas', () => {
    const e = new WtEngine();
    e.compile({ a: { value: 1 } });
    const h = new EngineHistory(e, { maxDepth: 1 });
    h.attach();
    const edit = (payload: number) => e.dispatch({ type: CommandType.SetValue, path: 'a', payload });
    edit(2);
    const migrate = vi.fn((snapshot: ExportedEngineState) => snapshot);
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

  it('uses the new schema for migrated checkpoints and subsequent metadata edits', () => {
    engine.compile({ a: { value: 1 }, total: { rule: 'a * 2' } }, { schemaVersion: '1' });
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'total', payload: { rule: 'a * 3' } });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    history.detach();
    engine.compile({ a: { value: 2 }, total: { rule: 'a * 4' } }, { schemaVersion: '2' });
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...state, schemaVersion: '2' }),
    });
    const stop = history.subscribe(() => {});
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.total).toBe(4);
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'total', payload: { rule: 'a * 5' } });
    expect(history.undo()).toBe(true);
    expect(engine.getSchema().total?.rule).toBe('a * 4');
    expect(engine.exportState().values.total).toBe(4);
    stop();
  });

  it('keeps uncheckpointed edits and redo out of manual subscription resync', () => {
    history.detach();
    history = new EngineHistory(engine, { autoCheckpoint: false });
    history.checkpoint();
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    history.checkpoint();
    expect(history.undo()).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
    const stop = history.subscribe(() => {});
    expect(history.depth()).toEqual({ undo: 0, redo: 1 });
    expect(engine.exportState().values.a).toBe(3);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toBe(2);
    stop();
  });

  it('keeps both stacks and restores subscriptions after a failed migration compile', () => {
    for (const payload of [2, 3]) engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
    history.undo();
    const before = history.getSnapshot();
    expect(() =>
      history.migrate({ kind: MigrationPolicyKind.Clear }, () => {
        engine.compile({ bad: { rule: 'missing + 1' } });
      }),
    ).toThrow(ErrorCode.CompileUndefinedIdentifier);
    expect(history.getSnapshot()).toBe(before);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toBe(3);
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 4 });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(3);
    engine.compile({ a: { value: 8 } });
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });
  });

  it('does not append untransformed live rows during a same-compilation migration', () => {
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 1 } } } },
      a: { value: 0 },
    });
    engine.appendItem('items');
    for (const payload of [1, 2]) engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
    history.undo();
    const before = history.depth();
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => {
        delete state.values['items[0].price'];
        state.rowKeys = { items: [] };
        if (state.version === 2) state.order = { items: [] };
        return state;
      },
    });
    expect(history.depth()).toEqual(before);
    expect(history.redo()).toBe(true);
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(engine.exportState().values.a).toBe(2);
    expect(history.undo()).toBe(true);
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(engine.exportState().values.a).toBe(1);
  });

  it('normalizes absent metadata before comparing history declarations', () => {
    const field = { value: 1 };
    Object.defineProperty(field, FieldMetadataKey.Rule, { value: undefined, enumerable: true });
    engine.compile({ a: field });
    expect(Object.hasOwn(engine.getSchema().a ?? {}, FieldMetadataKey.Rule)).toBe(false);
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'a', payload: { rule: undefined } });
    expect(history.canUndo()).toBe(false);
  });

  it('restores root declarations from manual checkpoints', () => {
    history.detach();
    history = new EngineHistory(engine, { autoCheckpoint: false });
    history.attach();
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'fee',
      payload: { value: '7.25', precision: PrecisionMode.Decimal },
    });
    history.checkpoint();
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'fee', payload: { rule: 'a + b' } });
    history.checkpoint();
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.fee).toBe('7.25');
    expect(history.undo()).toBe(true);
    expect(engine.explain('fee').exists).toBe(false);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.fee).toBe('7.25');
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.fee).toBe('3');
  });

  it('preserves migrated redo when only computed values or evaluation errors change', () => {
    engine.compile({ a: { value: 1 }, removed: { value: 'old' }, broken: { rule: 'a / 0' } }, { schemaVersion: '1' });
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

  it('clears migrated redo when the recompiled live state diverges from the migrated tip', () => {
    engine.compile({ a: { value: 1 } }, { schemaVersion: '1' });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
    expect(history.undo()).toBe(true);
    history.migrate(
      {
        kind: MigrationPolicyKind.Transform,
        transform: (state) => ({ ...renamePath(state, 'a', 'b'), schemaVersion: '2' }),
      },
      () => engine.compile({ b: { value: 99 } }, { schemaVersion: '2' }),
    );

    expect(history.canRedo()).toBe(false);
    expect(history.depth()).toEqual({ undo: 2, redo: 0 });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.b).toBe(2);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.b).toBe(1);
    expect(history.redo()).toBe(true);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.b).toBe(99);
    expect(history.redo()).toBe(false);
  });
});
