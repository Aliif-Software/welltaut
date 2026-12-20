import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  MigrationPolicyKind,
  WtEngine,
  type ExportedEngineState,
  type IWtEngine,
} from '../src';

const sourceVersion = '1';
const targetVersion = '2';
const schema = { a: { value: 0 } };
const edit = (payload: number) => ({ type: CommandType.SetValue, path: 'a', payload }) as const;
const upgrade = (state: ExportedEngineState) => ({ ...state, schemaVersion: targetVersion });
const fail = () => {
  throw new Error('Failed transform');
};

// Delegate public methods without forwarding Core's private lifecycle symbols.
function publicEngine(engine: WtEngine, forwardRevision = false): IWtEngine {
  return new Proxy(engine, {
    get(target, key) {
      if (typeof key === 'symbol') return undefined;
      if (!forwardRevision && key === 'getCompileRevision') return undefined;
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('notifications during history replay', () => {
  it.each(['engine', 'history'])('keeps redo when the %s listener reconnects', (source) => {
    const engine = new WtEngine();
    engine.compile(schema);
    const history = new EngineHistory(engine);
    let armed = false;
    const remount = () => {
      if (!armed) return;
      armed = false;
      stop();
      stop = history.subscribe(() => {});
    };
    let stop = history.subscribe(source === 'history' ? remount : () => {});
    if (source === 'engine') engine.subscribe(remount);
    engine.dispatch(edit(1));
    history.undo();
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => ({ ...state, values: { a: Number(state.values.a) + 2 } }),
    });
    expect(history.redo()).toBe(true);
    armed = true;
    expect(history.undo()).toBe(true);
    expect(armed).toBe(false);
    expect(engine.exportState().values.a).toBe(2);
    expect(history.depth()).toEqual({ undo: 0, redo: 1 });
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toBe(3);
    stop();
    engine.destroy();
  });

  it('reconnects against the restored row declarations before replay returns', () => {
    const engine = new WtEngine();
    engine.compile({ ...schema, items: { collection: { itemSchema: { price: { value: 5 } } } } });
    engine.appendItem('items');
    const history = new EngineHistory(engine);
    let stop = history.subscribe(() => {});
    engine.dispatch(edit(1));
    history.undo();
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => {
        delete state.values['items[0].price'];
        state.rowKeys = { items: [] };
        if (state.version === 2) state.order = { items: [] };
        return state;
      },
    });
    const reconnect = engine.subscribe(() => {
      reconnect();
      stop();
      stop = history.subscribe(() => {});
    });
    expect(history.redo()).toBe(true);
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values).toEqual({ a: 0 });
    stop();
    engine.destroy();
  });

  describe.each(['undo', 'redo'] as const)(
    'queued edits during %s through a public wrapper',
    (replay) => {
      it.each([false, true])('keeps each edit in order (listener first=%s)', (first) => {
        const engine = publicEngine(new WtEngine(), true);
        engine.compile(schema);
        const history = new EngineHistory(engine);
        let armed = false;
        const queue = () => {
          if (!armed) return;
          armed = false;
          engine.dispatch(edit(2));
          engine.dispatch(edit(3));
        };
        if (first) engine.subscribe(queue);
        history.attach();
        if (!first) engine.subscribe(queue);
        engine.dispatch(edit(1));
        if (replay === 'redo') history.undo();
        armed = true;
        expect(history[replay]()).toBe(true);
        expect(engine.exportState().values.a).toBe(3);
        expect(history.depth()).toEqual({ undo: replay === 'undo' ? 2 : 3, redo: 0 });
        expect(history.getSnapshot().depth).toEqual(history.depth());
        expect(history.undo()).toBe(true);
        expect(engine.exportState().values.a).toBe(2);
        expect(history.undo()).toBe(true);
        expect(engine.exportState().values.a).toBe(replay === 'undo' ? 0 : 1);
        engine.destroy();
      });
    },
  );

  it('records the first queued edit even when the public import is silent', () => {
    let armed = false;
    const engine = publicEngine(
      new WtEngine({
        onTrace: () => {
          if (!armed) return;
          armed = false;
          engine.dispatch(edit(2));
        },
      }),
    );
    engine.compile(schema);
    const history = new EngineHistory(engine);
    history.attach();
    history.checkpoint();
    armed = true;
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(2);
    expect(history.depth()).toEqual({ undo: 1, redo: 0 });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(0);
    engine.destroy();
  });

  it('bounds replay checkpoints when a wrapper copies the result and a queue exceeds maxDepth', () => {
    const core = new WtEngine({ clock: () => 1, idGenerator: () => 'fixed' });
    const original = core.importState.bind(core);
    vi.spyOn(core, 'importState').mockImplementation((state, options) => ({
      ...original(state, options),
    }));
    const engine = publicEngine(core);
    engine.compile(schema);
    const history = new EngineHistory(engine, { maxDepth: 1 });
    history.attach();
    engine.dispatch(edit(1));
    expect(history.undo()).toBe(true);
    expect(history.depth()).toEqual({ undo: 0, redo: 1 });
    const stop = engine.subscribe(() => {
      stop();
      for (const value of [2, 3, 4]) engine.dispatch(edit(value));
    });
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toBe(4);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(3);
    expect(history.undo()).toBe(false);
    engine.destroy();
  });
});

describe('history migration recovery', () => {
  it('distinguishes a detached unversioned compile from metadata edits through a public wrapper', () => {
    const engine = publicEngine(new WtEngine(), true);
    engine.compile(schema);
    const history = new EngineHistory(engine);
    history.attach();
    engine.dispatch(edit(1));
    history.detach();
    const revision = engine.getCompileRevision?.();
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'a',
      payload: { validations: [{ rule: 'false', message: 'Invalid' }] },
    });
    expect(history.canUndo()).toBe(true);
    expect(engine.getCompileRevision?.()).toBe(revision);
    expect(() => engine.compile({ a: { rule: 'unknownField' } })).toThrow();
    expect(engine.getCompileRevision?.()).toBe(revision);
    engine.compile({ a: { value: 10 } });
    expect(history.canUndo()).toBe(false);
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: (state) => state });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(1);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toBe(10);
    engine.destroy();
  });

  it.each([sourceVersion, targetVersion])(
    'captures the new baseline through a public wrapper on recompile to version %s',
    (schemaVersion) => {
      const engine = publicEngine(new WtEngine());
      engine.compile(schema, { schemaVersion: sourceVersion });
      const history = new EngineHistory(engine);
      history.attach();
      engine.dispatch(edit(1));
      expect(() =>
        history.migrate({ kind: MigrationPolicyKind.Transform, transform: fail }, () =>
          engine.compile({ a: { value: 10 } }, { schemaVersion }),
        ),
      ).toThrow('Failed transform');
      const baseline = history.getSnapshot();
      expect(baseline.depth).toEqual({ undo: 0, redo: 0 });
      expect(() =>
        history.migrate({
          kind: MigrationPolicyKind.Transform,
          transform: (state) => ({ ...state, schemaVersion: 'stale' }),
        }),
      ).toThrow(ErrorCode.HistorySchemaVersionMismatch);
      expect(history.getSnapshot()).toBe(baseline);
      engine.dispatch(edit(11));
      expect(history.undo()).toBe(true);
      expect(engine.exportState().values.a).toBe(10);
      history.detach();
      engine.destroy();
    },
  );

  it.each([false, true])(
    'preserves a detached retry across resubscription (public wrapper %s)',
    (wrapped) => {
      const engine = wrapped ? publicEngine(new WtEngine()) : new WtEngine();
      engine.compile(schema, { schemaVersion: sourceVersion });
      const history = new EngineHistory(engine);
      history.attach();
      engine.dispatch(edit(1));
      history.detach();
      engine.compile(schema, { schemaVersion: targetVersion });
      expect(() =>
        history.migrate({ kind: MigrationPolicyKind.Transform, transform: (state) => state }),
      ).toThrow(ErrorCode.HistorySchemaVersionMismatch);
      expect(history.getSnapshot().depth).toEqual(history.depth());
      expect(history.getSnapshot().canUndo).toBe(false);
      const stop = history.subscribe(() => {});
      history.migrate({ kind: MigrationPolicyKind.Transform, transform: upgrade });
      expect(history.undo()).toBe(true);
      expect(engine.exportState().values.a).toBe(1);
      stop();
      engine.destroy();
    },
  );

  it.each([false, true])(
    'keeps the original stacks after malformed row metadata (retry %s)',
    (retry) => {
      const engine = new WtEngine();
      engine.compile(schema, { schemaVersion: sourceVersion });
      const history = new EngineHistory(engine);
      history.attach();
      engine.dispatch(edit(1));
      engine.dispatch(edit(2));
      history.undo();
      const recompile = () => engine.compile({ a: { value: 1 } }, { schemaVersion: targetVersion });
      if (retry) {
        expect(() =>
          history.migrate({ kind: MigrationPolicyKind.Transform, transform: fail }, recompile),
        ).toThrow('Failed transform');
      }
      const before = history.getSnapshot();
      const notify = vi.fn();
      const stop = history.subscribe(notify);
      expect(() =>
        history.migrate(
          {
            kind: MigrationPolicyKind.Transform,
            transform: (state) => {
              const next = upgrade(state);
              if (next.values.a === 1) Reflect.set(next, 'rowKeys', { items: null });
              next.values.a = 40;
              return next;
            },
          },
          retry ? undefined : recompile,
        ),
      ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
      expect(notify).toHaveBeenCalledTimes(retry ? 0 : 1);
      if (retry) expect(history.getSnapshot()).toBe(before);
      expect(history.depth()).toEqual({ undo: 0, redo: 0 });
      expect(history.getSnapshot().depth).toEqual(history.depth());
      const transform = vi.fn(upgrade);
      history.migrate({ kind: MigrationPolicyKind.Transform, transform });
      expect(transform.mock.calls.map(([state]) => state.schemaVersion)).toEqual([
        sourceVersion,
        sourceVersion,
        sourceVersion,
      ]);
      expect(history.depth()).toEqual({ undo: 1, redo: 1 });
      expect(history.undo()).toBe(true);
      expect(engine.exportState().values.a).toBe(0);
      expect(history.redo()).toBe(true);
      expect(history.redo()).toBe(true);
      expect(engine.exportState().values.a).toBe(2);
      stop();
      engine.destroy();
    },
  );

  it('retries the original checkpoints if capturing the live schema fails after transformation', () => {
    const engine = new WtEngine();
    engine.compile(schema, { schemaVersion: sourceVersion });
    const history = new EngineHistory(engine);
    history.attach();
    engine.dispatch(edit(1));
    expect(() =>
      history.migrate({ kind: MigrationPolicyKind.Transform, transform: fail }, () =>
        engine.compile({ a: { value: 1 } }, { schemaVersion: targetVersion }),
      ),
    ).toThrow('Failed transform');

    const before = history.getSnapshot();
    const capture = vi.spyOn(engine, 'getSchema').mockImplementationOnce(() => {
      throw new Error('Failed schema capture');
    });
    try {
      expect(() =>
        history.migrate({ kind: MigrationPolicyKind.Transform, transform: upgrade }),
      ).toThrow('Failed schema capture');
    } finally {
      capture.mockRestore();
    }
    expect(history.getSnapshot()).toBe(before);
    expect(history.depth()).toEqual(before.depth);
    const transform = vi.fn(upgrade);
    history.migrate({ kind: MigrationPolicyKind.Transform, transform });
    expect(transform.mock.calls.map(([state]) => state.schemaVersion)).toEqual([
      sourceVersion,
      sourceVersion,
    ]);
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(0);
    engine.destroy();
  });

  it('disables stale history if the new baseline also fails to capture', () => {
    const engine = new WtEngine();
    engine.compile(schema, { schemaVersion: sourceVersion });
    const history = new EngineHistory(engine);
    history.attach();
    engine.dispatch(edit(1));
    history.detach();
    engine.compile(schema, { schemaVersion: targetVersion });
    const capture = vi.spyOn(engine, 'getSchema').mockImplementation(() => {
      throw new Error('Cannot capture schema');
    });
    try {
      expect(() =>
        history.migrate({ kind: MigrationPolicyKind.Transform, transform: upgrade }),
      ).toThrow('Cannot capture schema');
    } finally {
      capture.mockRestore();
    }
    expect(history.getSnapshot().depth).toEqual({ undo: 0, redo: 0 });
    expect(history.undo()).toBe(false);
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: upgrade });
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toBe(1);
    engine.destroy();
  });

  it('rejects missing collection presence on redo before replacing either stack', () => {
    const engine = new WtEngine();
    engine.compile({ items: { collection: { itemSchema: {} } } });
    const history = new EngineHistory(engine);
    history.attach();
    engine.appendItem('items');
    const saved = engine.exportState();
    history.undo();
    const before = history.getSnapshot();
    expect(() =>
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (state) => {
          if (state.version === 2 && state.rowKeys.items?.length) state.presentContainers = [];
          return state;
        },
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(history.getSnapshot()).toBe(before);
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(saved);
    engine.destroy();
  });

  it('isolates nested arrays in both stacks from retained transform results', () => {
    const engine = new WtEngine();
    engine.compile({ a: { value: [[0]] } }, { schemaVersion: sourceVersion });
    const history = new EngineHistory(engine);
    history.attach();
    for (const value of [1, 2]) engine.dispatch({ ...edit(value), payload: [[value]] });
    history.undo();
    const transform = vi.fn(upgrade);
    history.migrate({ kind: MigrationPolicyKind.Transform, transform }, () =>
      engine.compile({ a: { value: [[1]] } }, { schemaVersion: targetVersion }),
    );
    for (const state of transform.mock.results) {
      if (state.type !== 'return') throw new Error('Expected a migrated checkpoint');
      const value = state.value.values.a;
      if (!Array.isArray(value) || !Array.isArray(value[0]))
        throw new Error('Expected nested input');
      value[0].push(999);
    }
    expect(history.undo()).toBe(true);
    expect(engine.exportState().values.a).toEqual([[0]]);
    expect(history.redo()).toBe(true);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().values.a).toEqual([[2]]);
    engine.destroy();
  });

  it('undoes a silent metadata edit after a transform removes a saved row', () => {
    const engine = new WtEngine();
    engine.compile({ ...schema, items: { collection: { itemSchema: { price: { value: 5 } } } } });
    engine.appendItem('items');
    const live = engine.exportState();
    const history = new EngineHistory(engine);
    history.attach();
    history.migrate({
      kind: MigrationPolicyKind.Transform,
      transform: (state) => {
        delete state.values['items[0].price'];
        state.rowKeys = { items: [] };
        if (state.version === 2) state.order = { items: [] };
        return state;
      },
    });
    expect(engine.exportState()).toEqual(live);
    expect(history.canUndo()).toBe(false);
    const validations = [{ rule: 'false', message: 'Invalid' }];
    const patch = { type: CommandType.PatchMetadata, path: 'a', payload: { validations } } as const;
    engine.dispatch(patch);
    engine.dispatch(patch);
    expect(history.depth().undo).toBe(1);
    expect(history.undo()).toBe(true);
    expect(engine.getSchema().a?.validations).toBeUndefined();
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(engine.explain('items[0].price').exists).toBe(false);
    expect(history.redo()).toBe(true);
    expect(engine.getSchema().a?.validations).toEqual(validations);
    expect(engine.exportState()).toEqual(live);
    engine.destroy();
  });

  it('materializes added rows after repeated transforms and restores their original declarations', () => {
    const engine = new WtEngine();
    engine.compile({ ...schema, items: { collection: { itemSchema: { price: { value: 5 } } } } });
    engine.appendItem('items');
    const saved = engine.exportState();
    engine.removeItem('items', 0);
    const history = new EngineHistory(engine);
    history.attach();
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: () => saved });
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: (state) => state });
    const validations = [{ rule: 'false', message: 'Invalid' }];
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'a', payload: { validations } });
    const live = engine.exportState();
    expect(history.undo()).toBe(true);
    expect(engine.getSchema().a?.validations).toBeUndefined();
    expect(engine.exportState()).toEqual(saved);
    expect(history.redo()).toBe(true);
    expect(engine.getSchema().a?.validations).toEqual(validations);
    expect(engine.exportState()).toEqual(live);
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(saved);
    engine.destroy();
  });
});
