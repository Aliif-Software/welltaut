import { describe, expect, it, vi } from 'vitest';

import {
  type ActionCommand,
  CommandType,
  EngineHistory,
  MigrationPolicyKind,
  WtEngine,
} from '../src';

const edit = (payload: number) => ({ type: CommandType.SetValue, path: 'x', payload }) as const;
const append = { type: CommandType.AppendItem, path: 'items' } as const;
const remove = { type: CommandType.RemoveItem, path: 'items', index: 0 } as const;
const patch: ActionCommand = {
  type: CommandType.PatchMetadata,
  path: 'x',
  payload: { validations: [{ rule: 'false', message: 'changed' }] },
};

function setup() {
  const engine = new WtEngine();
  engine.compile({
    x: { value: 0 },
    'optional.note': {},
    items: {
      collection: {
        itemSchema: {
          price: { value: 5 },
          parts: { collection: { itemSchema: { cost: { value: 2 } } } },
        },
      },
    },
  });
  return { engine, history: new EngineHistory(engine) };
}

describe('committed snapshots', () => {
  it.each(['batch', 'preview'])('round-trips an export during a %s removal', (where) => {
    const { engine } = setup();
    engine.appendItem('items');
    engine.appendItem('items[0].parts');
    const before = engine.exportState();
    const capture = () => {
      expect(engine.getCollectionRows('items')).toHaveLength(0);
      return engine.exportState();
    };
    let saved = before;
    if (where === 'batch') {
      engine.batch((send) => {
        send(remove);
        saved = capture();
      });
      expect(engine.getCollectionRows('items')).toHaveLength(0);
    } else {
      saved = engine.withPreview([remove], capture);
      expect(engine.getCollectionRows('items')).toHaveLength(1);
    }
    expect(saved).toEqual(before);
    engine.importState(saved);
    expect(engine.exportState()).toEqual(before);
    engine.destroy();
  });

  it('keeps nested moves, metadata, container presence and row reuse out of committed snapshots', () => {
    const { engine, history } = setup();
    engine.appendItem('items');
    engine.appendItem('items');
    const key = engine.getCollectionRowKey('items', 1);
    if (!key) throw new Error('Missing second row');
    const beforeRows = engine.exportCollectionRows();
    const before = engine.exportState();
    const schema = engine.getSchema();
    engine.batch((send) => {
      send({ type: CommandType.MoveItem, path: 'items', rowKey: key, toPosition: 0 });
      send({ type: CommandType.SetValue, path: 'optional.note', payload: 'draft' });
      expect(engine.exportState()).toEqual(before);
      engine.batch((nested) => {
        nested({ ...remove, index: 1 });
        nested(append);
        nested(patch);
        nested(edit(9));
        expect(engine.exportState()).toEqual(before);
        expect(engine.exportCollectionRows()).toEqual(beforeRows);
        history.attach();
      });
      expect(engine.exportState()).toEqual(before);
      expect(engine.explain('x').value).toBe(9);
    });
    const after = engine.exportState();
    expect(after.values.x).toBe(9);
    expect(after.presentContainers).toContain('optional');
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(before);
    expect(engine.getSchema()).toEqual(schema);
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(after);
    engine.destroy();
  });

  describe.each(['subscribe', 'attach', 'checkpoint', 'clear', 'migrate'] as const)(
    'history.%s during a batch',
    (operation) => {
      it.each([append, remove])('keeps an aborted $type out of undo', (command) => {
        const { engine, history } = setup();
        if (command.type === CommandType.RemoveItem) engine.appendItem('items');
        if (operation !== 'subscribe') history.attach();
        const state = engine.exportState();
        const schema = engine.getSchema();
        expect(() =>
          engine.batch((send) => {
            send(command);
            if (operation === 'subscribe') history.subscribe(() => {});
            else if (operation === 'migrate') history.migrate({ kind: MigrationPolicyKind.Clear });
            else history[operation]();
            throw new Error('abort');
          }),
        ).toThrow('abort');
        expect(engine.exportState()).toEqual(state);
        engine.dispatch(edit(1));
        expect(history.undo()).toBe(true);
        expect(engine.exportState()).toEqual(state);
        expect(engine.getSchema()).toEqual(schema);
        expect(history.redo()).toBe(true);
        expect(engine.exportState().values.x).toBe(1);
        engine.destroy();
      });
    },
  );
});

describe('history subscriptions', () => {
  it.each(['none', 'edit', 'metadata', 'replay'])(
    'reconciles a transformed checkpoint after %s while detached',
    (change) => {
      const { engine, history } = setup();
      const stop = history.subscribe(() => {});
      engine.dispatch(edit(1));
      expect(history.undo()).toBe(true);
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (state) => ({
          ...state,
          values: { ...state.values, x: Number(state.values.x) + 2 },
        }),
      });
      stop();
      if (change === 'edit') engine.dispatch(edit(4));
      if (change === 'metadata') engine.dispatch(patch);
      if (change === 'replay') {
        expect(history.redo()).toBe(true);
        expect(history.undo()).toBe(true);
      }
      const unsubscribe = history.subscribe(() => {});
      if (change === 'edit' || change === 'metadata') {
        expect(history.depth()).toEqual({ undo: 1, redo: 0 });
        expect(history.undo()).toBe(true);
        expect(engine.exportState().values.x).toBe(2);
        expect(engine.getSchema().x?.validations).toBeUndefined();
      } else {
        expect(history.depth()).toEqual({ undo: 0, redo: 1 });
        expect(engine.exportState().values.x).toBe(change === 'replay' ? 2 : 0);
        expect(history.redo()).toBe(true);
        expect(engine.exportState().values.x).toBe(3);
      }
      unsubscribe();
      engine.destroy();
    },
  );

  it.each([false, true])(
    'invalidates a detached snapshot after destroy with recompile=%s',
    (recompile) => {
      const { engine, history } = setup();
      const listener = vi.fn();
      const stop = history.subscribe(listener);
      engine.dispatch(edit(1));
      stop();
      expect(history.getSnapshot().canUndo).toBe(true);
      listener.mockClear();
      engine.destroy();
      if (recompile) engine.compile({ x: { value: 2 } });
      const snapshot = history.getSnapshot();
      expect(snapshot.depth).toEqual({ undo: 0, redo: 0 });
      expect(snapshot.canUndo).toBe(false);
      expect(history.getSnapshot()).toBe(snapshot);
      expect(listener).not.toHaveBeenCalled();
      engine.destroy();
    },
  );

  it.each(['undo', 'redo'] as const)(
    'publishes a final snapshot when destroy invalidates %s',
    (operation) => {
      const { engine, history } = setup();
      const listener = vi.fn(() => history.getSnapshot());
      const stop = history.subscribe(listener);
      engine.dispatch(edit(1));
      if (operation === 'redo') history.undo();
      const prior = history.getSnapshot();
      listener.mockClear();
      engine.destroy();
      const final = history.getSnapshot();
      expect(final).toEqual({
        version: prior.version + 1,
        canUndo: false,
        canRedo: false,
        depth: { undo: 0, redo: 0 },
      });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveReturnedWith(final);
      expect(history[operation]()).toBe(false);
      engine.compile({ x: { value: 2 } });
      expect(history.getSnapshot()).toBe(final);
      expect(history.depth()).toEqual(final.depth);
      stop();
      engine.destroy();
    },
  );
});
