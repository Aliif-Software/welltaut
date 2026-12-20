import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { migrateHistoryToEngine, rebindOwnedHistory } from '../src/adapter';
import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  MigrationPolicyKind,
} from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { getEngineInternalHost } from '../src/core/engine-internal';
import { EngineHistory } from '../src/core/history';
import {
  applyMigrations,
  ensureDefault,
  migrateLegacyDecimalState,
  renamePath,
} from '../src/core/migration';
import {
  type ExportedEngineState,
  type EngineStateV1,
  ArityKind,
  FunctionName,
  HiddenValueBehavior,
  PrecisionMode,
} from '../src/core/model';
import { existingCollectionIndices } from '../src/core/state-io';
import { WtValidation } from '../src/validation/wt-validation';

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

  it.each([false, true])(
    'rejects an unknown rebind mode without changing the owner or history (migrating %s)',
    (migrating) => {
      const next = new WtEngine();
      next.compile({ a: { value: 9 } });
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
      const rebind = () => {
        Reflect.apply(rebindOwnedHistory, undefined, [history, next, 'unknown']);
      };
      const attempt = migrating
        ? () => history.migrate({ kind: MigrationPolicyKind.Clear }, rebind)
        : rebind;

      expect(attempt).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
      expect(history.undo()).toBe(true);
      expect(engine.exportState().values.a).toBe(1);
      expect(next.exportState().values.a).toBe(9);
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
      expect(history.depth()).toEqual({ undo: 1, redo: 0 });
      next.destroy();
    },
  );

  it.each([false, true])(
    'keeps both stacks when an adapter rebinds during migration (retry %s)',
    (retry) => {
      for (const payload of [2, 3]) {
        engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
      }
      expect(history.undo()).toBe(true);
      const next = new WtEngine();
      next.compile({ amount: { value: 2 } }, { schemaVersion: '2' });
      const policy = {
        kind: MigrationPolicyKind.Transform,
        transform: (state: ExportedEngineState) => ({
          ...renamePath(state, 'a', 'amount'),
          schemaVersion: '2',
        }),
      } as const;
      const listener = vi.fn();
      let unsubscribe = history.subscribe(listener);
      const migrate = () =>
        migrateHistoryToEngine(history, policy, () => {
          rebindOwnedHistory(history, next, 'replace');
          unsubscribe();
          unsubscribe = history.subscribe(listener);
          if (retry) throw new Error('after swap');
          return next;
        });
      if (retry) {
        expect(migrate).toThrow('after swap');
        expect(history.depth()).toEqual({ undo: 0, redo: 0 });
        history.migrate(policy);
      } else {
        migrate();
      }
      expect(listener).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(history.depth()).toEqual({ undo: 1, redo: 1 });
      expect(history.redo()).toBe(true);
      expect(next.exportState().values.amount).toBe(3);
      expect(history.undo()).toBe(true);
      expect(history.undo()).toBe(true);
      expect(next.exportState().values.amount).toBe(1);
      next.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 4 });
      expect(history.depth()).toEqual({ undo: 1, redo: 0 });
      unsubscribe();
      rebindOwnedHistory(history, engine, 'replace');
      expect(history.depth()).toEqual({ undo: 0, redo: 0 });
      next.destroy();
    },
  );

  it('uses the new baseline when the first subscriber mounts during migration', () => {
    const fresh = new EngineHistory(engine);
    const transform = vi.fn((state: ExportedEngineState) => state);
    let unsubscribe: (() => void) | undefined;
    fresh.migrate({ kind: MigrationPolicyKind.Transform, transform }, () => {
      engine.compile({ amount: { value: 5 } });
      unsubscribe = fresh.subscribe(vi.fn());
    });
    expect(transform).not.toHaveBeenCalled();
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 7 });
    expect(fresh.undo()).toBe(true);
    expect(engine.exportState().values.amount).toBe(5);
    unsubscribe?.();
  });

  it('stops recording when the final subscriber unmounts during migration', () => {
    const shared = new EngineHistory(engine);
    const unsubscribe = shared.subscribe(vi.fn());
    shared.migrate({ kind: MigrationPolicyKind.Clear }, () => {
      unsubscribe();
      engine.compile({ amount: { value: 5 } });
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 7 });
    expect(shared.canUndo()).toBe(false);
  });

  it('keeps nested wildcard arrays and the first failing row in numeric order through replacement and replay', () => {
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { price: {}, line: { rule: '1 / price' } } } },
          },
        },
      },
      prices: { rule: 'groups[*].items[*].price' },
      total: { rule: 'SUM(groups[*].items[*].line)' },
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    const first = 'groups[0].items';
    const second = 'groups[1].items';
    engine.appendItem(first, { price: 1 });
    engine.appendItem(second, { price: 2 });
    const before = engine.exportState();
    const replace = (price: number) =>
      engine.batch(() => {
        engine.removeItem(first, 0);
        engine.appendItem(first, { price });
      });
    replace(3);
    expect(engine.exportState().values.prices).toEqual([3, 2]);
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(before);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.prices).toEqual([3, 2]);

    engine.dispatch({ type: CommandType.SetValue, path: 'groups[1].items[0].price', payload: 0 });
    replace(0);
    const bothFailed = engine.exportState();
    expect(bothFailed.errors.total?.dependencyPath).toBe('groups[0].items[0].line');
    expect(history.undo()).toBe(true);
    expect(engine.exportState().errors.total?.dependencyPath).toBe('groups[1].items[0].line');
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(bothFailed);
  });

  it('does not reuse deleted inputs or diagnostics when a batch replaces a row at its old index', () => {
    const validation = new WtValidation(engine);
    const price = 'rows[0].price';
    const note = 'rows[0].note';
    const extra = 'rows[0].extra';
    engine.compile({
      rows: {
        collection: {
          itemSchema: {
            price: {
              precision: PrecisionMode.Decimal,
              validations: [{ rule: 'value > 0', message: 'Missing price' }],
            },
            note: { value: 'new' },
            extra: {},
            line: { rule: 'price * 2' },
          },
        },
      },
      total: { rule: 'SUM(rows[*].line)' },
    });
    engine.appendItem('rows', { price: '7.25', note: 'old' });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: note,
      payload: { visibility: { rule: '1 / 0 == 1', onHide: HiddenValueBehavior.Preserve } },
    });
    engine.dispatch({ type: CommandType.PatchMetadata, path: extra, payload: { rule: '1 / 0' } });
    const original = engine.exportState();
    const commands = [
      { type: CommandType.RemoveItem, path: 'rows', index: 0 },
      { type: CommandType.AppendItem, path: 'rows' },
    ] as const;
    const preview = engine.preview([...commands]);
    expect(engine.exportState()).toEqual(original);
    const change = engine.execute([...commands]);
    const replacement = engine.exportState();
    const key = engine.getCollectionRowKey('rows', 0);
    expect(key).not.toBe(original.rowKeys?.rows?.[0]?.key);
    for (const result of [preview, change]) {
      expect(result.deletedPaths).toEqual(expect.arrayContaining([price, extra]));
      expect(result.changes).toEqual({ [note]: 'new' });
      expect(result.visibilityErrorChanges?.[note]).toBeNull();
      expect(result.errors['rows[0].line']?.rowKey).toBe(key);
    }
    expect(engine.getVisibilityError(note)).toBeUndefined();
    expect(validation.validateField(price).valid).toBe(false);
    expect(replacement.values).toEqual({ [note]: 'new' });
    expect(replacement.errors[extra]).toBeUndefined();
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(original);
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(replacement);
    const restored = new WtEngine();
    restored.compile(engine.getSchema());
    restored.importState(replacement, { applyDefaults: false });
    expect(restored.exportState()).toEqual(replacement);
    restored.destroy();
  });

  it('restores patched row calculations and validators together on undo', async () => {
    const validation = new WtValidation(engine);
    engine.compile({
      rows: {
        collection: {
          itemSchema: {
            price: { value: '5', precision: PrecisionMode.Decimal },
            line: { rule: 'price * 2' },
          },
        },
      },
      total: { rule: 'SUM(rows[*].line)' },
    });
    engine.appendItem('rows');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rows[0].price',
      payload: { validations: [{ rule: 'value < 4', message: 'Over the limit' }] },
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rows[0].line',
      payload: { rule: 'price * 3' },
    });
    const before = engine.exportState();
    expect(before.values.total).toBe('15');
    engine.removeItem('rows', 0);
    expect(validation.getValidationStatus().ready).toBe(true);
    const listener = vi.fn();
    engine.subscribe(listener);
    expect(history.undo()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(engine.exportState()).toEqual(before);
    expect(await validation.getValidationSummary()).toMatchObject({
      ready: false,
      errorsByPath: { 'rows[0].price': ['Over the limit'] },
    });
    expect(history.redo()).toBe(true);
    expect(engine.getCollectionRows('rows')).toEqual([]);
    expect(history.undo()).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'rows[0].price', payload: '3' });
    expect(engine.exportState().values.total).toBe('9');
    expect(validation.getValidationStatus().ready).toBe(true);
  });

  it('retains added fields and their Decimal defaults across delta eviction and row removal', () => {
    history.detach();
    engine.compile({ rows: { collection: { itemSchema: { name: { value: 'row' } } } } });
    engine.appendItem('rows');
    history = new EngineHistory(engine, { maxDepth: 2 });
    history.attach();
    const path = 'rows[0].fee';
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path,
      payload: { precision: PrecisionMode.Decimal, value: '0' },
    });
    for (const payload of ['2', '7.25'])
      engine.dispatch({ type: CommandType.SetValue, path, payload });
    engine.removeItem('rows', 0);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values[path]).toBe('7.25');
    expect(engine.getSchema()[path]).toEqual({ precision: PrecisionMode.Decimal, value: '0' });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values[path]).toBe('2');
    expect(history.redo()).toBe(true);
    expect(history.redo()).toBe(true);
    expect(engine.explain(path).exists).toBe(false);
    expect(history.undo()).toBe(true);
    engine.removeItem('rows', 0);
    expect(engine.explain(path).exists).toBe(false);
  });

  it('owns nested fields patched before either row exists and replays their exact keys', () => {
    engine.compile({
      groups: {
        collection: { itemSchema: { items: { collection: { itemSchema: { name: {} } } } } },
      },
    });
    const path = 'groups[3].items[5].fee';
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path,
      payload: { precision: PrecisionMode.Decimal, value: '7.25' },
    });
    const saved = engine.exportState();
    expect(engine.getCollectionRowKey('groups[3].items', 5)).toBeDefined();
    engine.removeItem('groups', 3);
    expect(engine.getSchema()[path]).toBeUndefined();
    expect(engine.getBlackboard().get(path)).toBeUndefined();
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(saved);
    expect(history.redo()).toBe(true);
    expect(engine.getCollectionRows('groups[3].items')).toEqual([]);
    expect(engine.getBlackboard().get(path)).toBeUndefined();
  });

  it('rolls back a sparse patch when its nested row exceeds the total row limit', () => {
    const limited = new WtEngine({ maxTotalCollectionRows: 1 });
    limited.compile({
      groups: { collection: { itemSchema: { items: { collection: { itemSchema: {} } } } } },
    });
    const before = limited.getSchema();
    expect(() =>
      limited.dispatch({
        type: CommandType.PatchMetadata,
        path: 'groups[3].items[5].fee',
        payload: { value: 1 },
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }));
    expect(limited.getSchema()).toEqual(before);
    expect(limited.getCollectionRows('groups')).toEqual([]);
    expect(limited.getCollectionRows('groups[3].items')).toEqual([]);
    limited.destroy();
  });

  it('does not invent nested collection keys for ad-hoc bracketed fields on undo', () => {
    engine.compile({ groups: { collection: { itemSchema: { name: {} } } } });
    engine.appendItem('groups');
    const path = 'groups[0].extra[0].fee';
    engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { value: '7.25' } });
    const before = engine.exportState();
    engine.removeItem('groups', 0);
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(before);
    expect(engine.getCollectionRows('groups[0].extra')).toEqual([]);
  });

  it('tracks silent and detached metadata changes without duplicate checkpoints', () => {
    const validation = new WtValidation(engine);
    const payload = { validations: [{ rule: 'value > 10', message: 'Too low' }] };
    const patch = { type: CommandType.PatchMetadata, path: 'a', payload } as const;
    engine.dispatch(patch);
    engine.dispatch(patch);
    expect(history.depth().undo).toBe(1);
    expect(history.undo()).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(true);
    expect(history.redo()).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(false);
    history.detach();
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'a',
      payload: { validations: undefined },
    });
    const stop = history.subscribe(() => {});
    expect(history.undo()).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(false);
    stop();
  });

  it('snapshots observers for each field removed during history replay', () => {
    engine.execute([
      { type: CommandType.PatchMetadata, path: 'first', payload: { value: 1 } },
      { type: CommandType.PatchMetadata, path: 'second', payload: { value: 2 } },
    ]);
    const host = getEngineInternalHost(engine);
    const removed = vi.fn();
    const added = vi.fn();
    const stop = host.attachLifecycleObserver({
      onFieldRemoved: () => {
        stop();
        detach();
        host.attachLifecycleObserver({ onFieldRemoved: added });
      },
    });
    const detach = host.attachLifecycleObserver({ onFieldRemoved: removed });
    expect(history.undo()).toBe(true);
    expect(removed).toHaveBeenCalledExactlyOnceWith('first');
    expect(added).toHaveBeenCalledExactlyOnceWith('second');
  });

  it.each([true, false])(
    'replays saved inputs without deriving over later edits (source first: %s)',
    (sourceFirst) => {
      const e = new WtEngine();
      const derive = vi.fn();
      e.registerPlugin({
        name: 'mirror',
        init() {},
        onDestroy() {},
        deriveCommands(command) {
          derive();
          return command.type === CommandType.SetValue && command.path === 'source'
            ? [{ type: CommandType.SetValue, path: 'copy', payload: command.payload }]
            : [];
        },
      });
      const inputs = sourceFirst
        ? { source: { value: 1 }, copy: { value: 0 } }
        : { copy: { value: 0 }, source: { value: 1 } };
      e.compile({ ...inputs, other: { value: 0 }, total: { rule: 'source + copy + other' } });
      const h = new EngineHistory(e);
      h.attach();
      const write = (path: string, payload: number) =>
        e.dispatch({ type: CommandType.SetValue, path, payload });
      write('source', 2);
      expect(e.exportState().values.copy).toBe(2);
      write('copy', 9);
      const saved = e.exportState();
      write('other', 1);
      const edited = e.exportState();
      derive.mockClear();
      expect(h.undo()).toBe(true);
      expect(e.exportState()).toEqual(saved);
      expect(h.redo()).toBe(true);
      expect(e.exportState()).toEqual(edited);
      expect(derive).not.toHaveBeenCalled();
      e.importState(saved);
      expect(derive).toHaveBeenCalled();
      e.destroy();
    },
  );

  it('rolls back schema, row bindings and validation when checkpoint replay throws', () => {
    const e = new WtEngine();
    const validation = new WtValidation(e);
    let reject = false;
    const check = 'CHECK_TOTAL';
    e.registerFunction(check, { kind: ArityKind.Exact, count: 1 }, ([total]) => {
      if (reject) throw new Error('Rejected import');
      return total ?? null;
    });
    e.compile({
      rows: { collection: { itemSchema: { amount: { value: 1 } } } },
      total: { rule: `${check}(${FunctionName.Sum}(rows[*].amount))` },
    });
    const h = new EngineHistory(e);
    h.attach();
    e.appendItem('rows');
    e.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rows[0].extra',
      payload: { value: 0, validations: [{ rule: 'value > 0', message: 'Invalid' }] },
    });
    e.removeItem('rows', 0);
    const before = e.exportState();
    const depth = h.depth();
    reject = true;
    expect(() => h.undo()).toThrow('Rejected import');
    expect(h.depth()).toEqual(depth);
    expect(e.exportState()).toEqual(before);
    expect(e.explain('rows[0].extra').exists).toBe(false);
    expect(validation.getValidationStatus().ready).toBe(true);
    reject = false;
    expect(h.undo()).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(false);
    e.destroy();
  });

  it('binds nested calculation errors to restored keys before import and undo notifications', () => {
    const validation = new WtValidation(engine);
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  divisor: { value: 1 },
                  result: { rule: '10 / divisor' },
                  constant: { rule: '1 / 0' },
                },
              },
            },
          },
        },
      },
    });
    const collection = 'groups[0].items';
    engine.appendItem('groups');
    engine.appendItem(collection, { divisor: 0 });
    const saved = engine.exportState();
    const key = engine.getCollectionRowKey(collection, 0);
    expect(key).toBeDefined();
    const checkErrors = (changes: ReturnType<WtEngine['importState']>) => {
      expect(engine.getCollectionRowKey(collection, 0)).toBe(key);
      for (const path of ['groups[0].items[0].result', 'groups[0].items[0].constant']) {
        expect(engine.getBlackboard().get(path)).toMatchObject({
          kind: 'error',
          error: { rowKey: key },
        });
        expect(changes.errors[path]?.rowKey).toBe(key);
        expect(
          validation.getValidationStatus().issues.find((issue) => issue.path === path),
        ).toMatchObject({
          rowKey: key,
          error: { rowKey: key },
        });
      }
    };
    engine.removeItem('groups', 0);
    engine.appendItem('groups');
    engine.appendItem(collection);
    checkErrors(engine.importState(saved));
    engine.removeItem('groups', 0);
    checkErrors(engine.importState(saved));
    engine.removeItem('groups', 0);
    const commits: ReturnType<WtEngine['importState']>[] = [];
    engine.subscribe((cs) => commits.push(cs));
    expect(history.undo()).toBe(true);
    expect(commits).toHaveLength(1);
    const restored = commits[0];
    if (!restored) throw new Error('Expected one history commit');
    checkErrors(restored);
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
    const edit = (payload: number) =>
      e.dispatch({ type: CommandType.SetValue, path: 'a', payload });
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
    for (const payload of [2, 3])
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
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
    for (const payload of [1, 2])
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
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
      engine.compile(
        { a: { value: 2 }, ...(change === 'a removed collection' ? {} : rows) },
        { schemaVersion: '2' },
      );
      const liveRows = engine.getCollectionRows('items');
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (state) => {
          const legacy = legacySnapshot(state, '2');
          if (change === 'reordered row keys')
            legacy.rowKeys = { items: [...(state.rowKeys?.items ?? [])].reverse() };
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
