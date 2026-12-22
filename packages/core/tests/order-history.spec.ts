import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  MigrationPolicyKind,
  WtEngine,
  WtValidation,
  renamePath,
  type MoveItemCommand,
  type EngineStateV2,
} from '../src';

const move = (rowKey: string, toPosition: number): MoveItemCommand => ({
  type: CommandType.MoveItem,
  path: 'items',
  rowKey,
  toPosition,
});
const itemSchema = {
  name: {
    value: 'kept',
    visibility: { rule: '$position == 0', onHide: HiddenValueBehavior.Reset },
  },
  rank: { rule: '$position' },
  ratio: { rule: '12 / $position' },
};
const rows = [
  { key: 'a', index: 1 },
  { key: 'b', index: 3 },
  { key: 'c', index: 7 },
];
function load(engine: WtEngine, withFields = true) {
  engine.compile(
    { items: { collection: { itemSchema: withFields ? itemSchema : {} } }, counter: { value: 0 } },
    { positionBindings: true },
  );
  engine.importState({ version: 1, rowKeys: { items: rows }, values: {}, errors: {} });
}
function keyAt(engine: WtEngine, rank: number) {
  const key = engine.getPresentationRows('items')[rank]?.key;
  if (!key) throw new Error('Missing key');
  return key;
}

describe('ordered history and command lifecycle', () => {
  it('reverses multi-move frames with derived inputs, resets and errors without deriving again', () => {
    const engine = new WtEngine();
    let count = 0;
    engine.registerPlugin({
      name: 'moves',
      init() {},
      onDestroy() {},
      deriveCommands(command) {
        if (command.type !== CommandType.MoveItem) return [];
        return [{ type: CommandType.SetValue, path: 'counter', payload: ++count }];
      },
    });
    load(engine);
    const history = new EngineHistory(engine);
    history.attach();
    const before = engine.exportState();
    const observe = vi.fn();
    engine.subscribe(observe);
    const first = history.getSnapshot();
    engine.moveItemByKey('items', 'a', 0);
    expect(count).toBe(1);
    expect(engine.explain('counter').value).toBe(1);
    expect(history.getSnapshot().version).toBe(first.version + 1);
    expect(observe.mock.calls[0]?.[0].orderChangedPaths).toBeUndefined();
    const same = engine.exportState();
    engine.batch((dispatch) => {
      dispatch(move('a', 2));
      engine.execute([move('b', 1), move('a', 1)]);
      expect(engine.explain('items[1].rank').value).toBe(1);
    });
    expect(count).toBe(4);
    const after = engine.exportState();
    expect(after.order.items).toEqual(['c', 'a', 'b']);
    expect(after.values['items[1].name']).toBeNull();
    expect(after.errors['items[7].ratio']?.rowKey).toBe('c');
    const save = vi.spyOn(engine, 'exportState');
    try {
      expect(history.undo()).toBe(true);
      expect(save).not.toHaveBeenCalled();
      expect(engine.exportState()).toEqual(same);
      history.undo();
      expect(engine.exportState()).toEqual(before);
      history.redo();
      history.redo();
      expect(engine.exportState()).toEqual(after);
      expect(count).toBe(4);
    } finally {
      save.mockRestore();
      engine.destroy();
    }
  });

  it('evicts into the baseline without exporting a snapshot per move and migrates both stacks', () => {
    const engine = new WtEngine();
    load(engine);
    const depth = 4;
    const history = new EngineHistory(engine, { maxDepth: depth });
    history.attach();
    const read = engine.exportState.bind(engine);
    const states: EngineStateV2[] = [read()];
    const save = vi.spyOn(engine, 'exportState');
    try {
      for (let i = 0; i < 21; i++) {
        engine.moveItemByKey('items', keyAt(engine, 0), 2);
        states.push(read());
      }
      expect(save).not.toHaveBeenCalled();
      expect(history.depth()).toEqual({ undo: depth, redo: 0 });
      for (let i = 1; i <= depth; i++) {
        expect(history.undo()).toBe(true);
        expect(read()).toEqual(states.at(-1 - i));
      }
      expect(history.undo()).toBe(false);
      expect(save).not.toHaveBeenCalled();
      history.redo();
      history.redo();
      const current = renamePath(read(), 'items', 'lines');
      history.migrate(
        {
          kind: MigrationPolicyKind.Transform,
          transform: (state) => renamePath(state, 'items', 'lines'),
        },
        () => {
          engine.compile({ lines: { collection: { itemSchema } }, counter: { value: 0 } }, { positionBindings: true });
          engine.importState(current);
        },
      );
      expect(read()).toEqual(current);
      expect(history.redo()).toBe(true);
      const next = states.at(-2);
      if (!next) throw new Error('Missing migrated checkpoint');
      expect(read()).toEqual(renamePath(next, 'items', 'lines'));
      history.undo();
      expect(read()).toEqual(current);
      engine.moveItemByKey('lines', engine.getPresentationRows('lines')[0]?.key ?? '', 1);
      expect(history.canRedo()).toBe(false);
    } finally {
      save.mockRestore();
      engine.destroy();
    }
  });

  it('does not reverse live moves against a separately transformed tip', () => {
    const engine = new WtEngine();
    load(engine, false);
    const history = new EngineHistory(engine);
    history.attach();
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({
        ...state,
        order: { items: ['b', 'a', 'c'] },
        values: { counter: 9 },
      }),
    });
    expect(engine.exportState().order.items).toEqual(['a', 'b', 'c']);
    expect(history.depth().undo).toBe(0);
    engine.moveItemByKey('items', 'c', 0);
    const moved = engine.exportState();
    history.undo();
    expect(engine.exportState().order.items).toEqual(['b', 'a', 'c']);
    expect(engine.explain('counter').value).toBe(9);
    history.redo();
    expect(engine.exportState()).toEqual(moved);

    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...state, schemaVersion: 'elsewhere' }),
    });
    engine.moveItemByKey('items', 'a', 0);
    const saved = history.getSnapshot();
    const current = engine.exportState();
    expect(() => history.undo()).toThrow(ErrorCode.HistorySchemaVersionMismatch);
    expect(history.getSnapshot()).toBe(saved);
    expect(engine.exportState()).toEqual(current);
  });

  it('restores transient structural commands from a full checkpoint even with no net membership change', () => {
    const engine = new WtEngine();
    load(engine, false);
    const history = new EngineHistory(engine);
    history.attach();
    const initial = engine.exportState();
    engine.batch((dispatch) => {
      engine.appendItem('items');
      dispatch(move(keyAt(engine, 3), 0));
      dispatch(move('a', 3));
      engine.removeItem('items', 8);
    });
    const after = engine.exportState();
    expect(after.order.items).toEqual(['b', 'c', 'a']);
    history.undo();
    expect(engine.exportState()).toEqual(initial);
    history.redo();
    expect(engine.exportState()).toEqual(after);
  });

  it('preserves checkpoint boundaries when detached, manual or mixed with row replacement', () => {
    const engine = new WtEngine();
    load(engine);
    const history = new EngineHistory(engine, { autoCheckpoint: false });
    history.attach();
    const initial = engine.exportState();
    engine.moveItemByKey('items', 'c', 0);
    const moved = engine.exportState();
    expect(history.canUndo()).toBe(false);
    history.checkpoint();
    engine.batch((dispatch) => {
      dispatch(move('b', 1));
      engine.removeItemByKey('items', 'c');
      engine.appendItem('items');
    });
    const mixed = engine.exportState();
    history.checkpoint();
    history.undo();
    expect(engine.exportState()).toEqual(moved);
    history.undo();
    expect(engine.exportState()).toEqual(initial);
    history.redo();
    history.redo();
    expect(engine.exportState()).toEqual(mixed);
    history.detach();
    const automatic = new EngineHistory(engine);
    const stop = automatic.subscribe(() => {});
    engine.moveItemByKey('items', 'a', 0);
    const attached = engine.exportState();
    stop();
    engine.moveItemByKey('items', 'a', 1);
    const detached = engine.exportState();
    const reconnect = automatic.subscribe(() => {});
    automatic.undo();
    expect(engine.exportState()).toEqual(attached);
    automatic.redo();
    expect(engine.exportState()).toEqual(detached);
    reconnect();
  });

  it('rejects invalid derivations atomically and queues immutable move commands in FIFO order', () => {
    const engine = new WtEngine();
    let reject = true;
    engine.registerPlugin({
      name: 'reject',
      init() {},
      onDestroy() {},
      deriveCommands(command) {
        return reject && command.type === CommandType.MoveItem ? [move('missing', 1)] : [];
      },
    });
    load(engine, false);
    const history = new EngineHistory(engine);
    history.attach();
    const initial = engine.getPresentationRows('items');
    const before = history.getSnapshot();
    const emitted: string[][] = [];
    let code: unknown;
    engine.subscribe(() => {
      emitted.push(engine.getPresentationRows('items').map(({ key }) => key));
      if (emitted.length !== 1) return;
      try {
        engine.moveItemByKey('items', 'c', 0);
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error) code = error.code;
      }
      const queued = move('b', 2);
      engine.dispatch(queued);
      queued.rowKey = 'c';
      queued.toPosition = 0;
      engine.dispatch(move('b', 0));
    });
    expect(() => engine.moveItemByKey('items', 'c', 0)).toThrow();
    expect(engine.getPresentationRows('items')).toBe(initial);
    expect(history.getSnapshot()).toBe(before);
    reject = false;
    engine.moveItemByKey('items', 'a', 2);
    expect(code).toBe(ErrorCode.ReentrantTransaction);
    expect(emitted).toEqual([
      ['b', 'c', 'a'],
      ['c', 'a', 'b'],
      ['b', 'c', 'a'],
    ]);
    expect(history.depth()).toEqual({ undo: 3, redo: 0 });
  });

  it('retains unrelated drafts and pending async checks across incremental move undo and redo', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    let resolvePending: ((result: { path: string; valid: boolean }) => void) | undefined;
    service.registerAsyncValidator(
      'counter',
      () =>
        new Promise((resolve) => {
          resolvePending = resolve;
        }),
    );
    load(engine);
    const history = new EngineHistory(engine);
    history.attach();
    engine.moveItemByKey('items', 'c', 0);
    validation.setDraft('counter', { text: '1.', message: 'Incomplete' });
    const pending = service.validateAsync('counter', 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(service.getPendingPaths()).toEqual(['counter']);
    expect(history.undo()).toBe(true);
    expect(validation.getFieldSlice('counter').draft?.text).toBe('1.');
    expect(service.getPendingPaths()).toEqual(['counter']);
    expect(history.redo()).toBe(true);
    expect(validation.getFieldSlice('counter').draft?.text).toBe('1.');
    expect(service.getPendingPaths()).toEqual(['counter']);
    resolvePending?.({ path: 'counter', valid: true });
    await pending;
    engine.destroy();
  });

  it('keeps an unrelated draft on undo after a move and net-zero edit in one batch', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    load(engine);
    const history = new EngineHistory(engine);
    history.attach();
    engine.batch((dispatch) => {
      dispatch({ type: CommandType.MoveItem, path: 'items', rowKey: 'c', toPosition: 0 });
      dispatch({ type: CommandType.SetValue, path: 'counter', payload: 5 });
      dispatch({ type: CommandType.SetValue, path: 'counter', payload: 0 });
    });
    validation.setDraft('counter', { text: '1.', message: 'Incomplete' });
    expect(history.undo()).toBe(true);
    expect(validation.getFieldSlice('counter').draft?.text).toBe('1.');
    engine.destroy();
  });

  it('keeps an unrelated draft on undo after a move and net-zero delete of an absent field', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      items: { collection: { itemSchema: { name: { value: '' } } } },
      note: {},
    });
    engine.appendItem('items', { name: 'a' });
    engine.appendItem('items', { name: 'b' });
    const rowKey = engine.getCollectionRowKey('items', 1);
    if (!rowKey) throw new Error('Missing row key');
    const history = new EngineHistory(engine);
    history.attach();
    engine.batch((dispatch) => {
      dispatch({ type: CommandType.MoveItem, path: 'items', rowKey, toPosition: 0 });
      dispatch({ type: CommandType.SetValue, path: 'note', payload: 'temp' });
      dispatch({ type: CommandType.Delete, path: 'note' });
    });
    validation.setDraft('note', { text: 'draft', message: 'Incomplete' });
    expect(history.undo()).toBe(true);
    expect(validation.getFieldSlice('note').draft?.text).toBe('draft');
    engine.destroy();
  });
});
