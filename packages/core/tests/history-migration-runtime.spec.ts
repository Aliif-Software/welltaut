import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { migrateHistoryToEngine, rebindOwnedHistory } from '../src/adapter';
import { CommandType, ErrorCode, MigrationPolicyKind } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { getEngineInternalHost } from '../src/core/engine-internal';
import { EngineHistory } from '../src/core/history';
import { renamePath } from '../src/core/migration';
import {
  type ExportedEngineState,
  ArityKind,
  FunctionName,
  HiddenValueBehavior,
  PrecisionMode,
} from '../src/core/model';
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

  it.each([false, true])(
    'rejects an unknown rebind mode without changing the owner or history (migrating %s)',
    (migrating) => {
      const next = new WtEngine();
      next.compile({ a: { value: 9 } });
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
      const rebind = () => {
        Reflect.apply(rebindOwnedHistory, undefined, [history, next, 'unknown']);
      };
      const attempt = migrating ? () => history.migrate({ kind: MigrationPolicyKind.Clear }, rebind) : rebind;

      expect(attempt).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
      expect(history.undo()).toBe(true);
      expect(engine.exportState().values.a).toBe(1);
      expect(next.exportState().values.a).toBe(9);
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
      expect(history.depth()).toEqual({ undo: 1, redo: 0 });
      next.destroy();
    },
  );

  it.each([false, true])('keeps both stacks when an adapter rebinds during migration (retry %s)', (retry) => {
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
  });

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
    for (const payload of ['2', '7.25']) engine.dispatch({ type: CommandType.SetValue, path, payload });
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

  it.each([true, false])('replays saved inputs without deriving over later edits (source first: %s)', (sourceFirst) => {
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
    const write = (path: string, payload: number) => e.dispatch({ type: CommandType.SetValue, path, payload });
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
  });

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
        expect(validation.getValidationStatus().issues.find((issue) => issue.path === path)).toMatchObject({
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
});
