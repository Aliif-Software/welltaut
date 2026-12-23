import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  MigrationPolicyKind,
  WtEngine,
  ensureDefault,
  migrateLegacyDecimalState,
  renamePath,
  type EngineStateV1,
  type EngineStateV2,
} from '../src';

const legacy: EngineStateV1 = {
  version: 1,
  values: { 'items[4].name': 'held' },
  errors: {},
  rowKeys: {
    items: [
      { index: 4, key: 'B' },
      { index: 0, key: 'A' },
    ],
    'items[4].tags': [{ index: 3, key: 'T' }],
  },
};
const schema = {
  'address.city': { value: 'x' },
  'other.optional': {},
  items: {
    collection: {
      itemSchema: {
        name: { value: 'new' },
        rank: { rule: '$position' },
        tags: { collection: { itemSchema: {} } },
      },
    },
  },
};
function create() {
  const engine = new WtEngine();
  engine.compile(schema, { positionBindings: true });
  return engine;
}

describe('ordered state', () => {
  it('reads legacy sparse keys in numeric order and writes all concrete collections, including empty lists', () => {
    const engine = create();
    engine.importState(legacy);
    expect(engine.exportState()).toEqual({
      version: 2,
      values: {
        'address.city': 'x',
        'items[0].name': 'new',
        'items[4].name': 'held',
        'items[0].rank': 0,
        'items[4].rank': 1,
      },
      errors: {},
      rowKeys: {
        items: [
          { key: 'A', index: 0 },
          { key: 'B', index: 4 },
        ],
        'items[0].tags': [],
        'items[4].tags': [{ key: 'T', index: 3 }],
      },
      order: { items: ['A', 'B'], 'items[0].tags': [], 'items[4].tags': ['T'] },
      presentContainers: ['address', 'items', 'items[0].tags', 'items[4].tags'],
    });
    engine.moveItemByKey('items', 'B', 0);
    engine.dispatch({ type: CommandType.Delete, path: 'items[0].name' });
    engine.dispatch({ type: CommandType.Delete, path: 'address.city' });
    const snapshot = engine.exportState();
    expect(snapshot.order.items).toEqual(['B', 'A']);
    const restored = create();
    restored.importState({ ...snapshot, values: { ...snapshot.values, 'items[4].rank': 77 } });
    expect(restored.exportState()).toEqual(snapshot);
    expect(restored.explain('items[4].rank').value).toBe(0);
    restored.importState(snapshot, { applyDefaults: true });
    expect(restored.explain('items[0].name').value).toBe('new');
    restored.importState(legacy);
    expect(restored.exportState().order.items).toEqual(['A', 'B']);
  });

  it('rejects each corrupt map or impossible presence before any write', () => {
    const engine = create();
    engine.importState(legacy);
    engine.moveItemByKey('items', 'B', 0);
    const before = engine.exportState();
    const listener = vi.fn();
    engine.subscribe(listener);
    const history = new EngineHistory(engine);
    history.attach();
    function reject(patch: Partial<EngineStateV2>, reason = 'stateOrder') {
      expect(() => engine.importState({ ...before, ...patch })).toThrowError(
        expect.objectContaining({
          code: ErrorCode.InvalidCommand,
          details: expect.objectContaining({ reason }),
        }),
      );
      expect(engine.exportState()).toEqual(before);
    }
    for (const items of [['B'], ['B', 'B'], ['A', 'C'], ['A', 'B', 'B']]) reject({ order: { ...before.order, items } });
    reject({ order: {} });
    reject({ order: { ...before.order, unknown: [] } });
    for (const items of [
      [
        { key: 'B', index: 4 },
        { key: 'A', index: 0 },
      ],
      [
        { key: 'A', index: 0 },
        { key: 'A', index: 4 },
      ],
      [
        { key: 'A', index: 0 },
        { key: 'B', index: 0 },
      ],
      [
        { key: ' ', index: 0 },
        { key: 'B', index: 4 },
      ],
    ])
      reject({ rowKeys: { ...before.rowKeys, items } });
    reject({
      rowKeys: { ...before.rowKeys, 'items[5].tags': [] },
      order: { ...before.order, 'items[5].tags': [] },
    });
    reject({
      rowKeys: { ...before.rowKeys, unknown: [] },
      order: { ...before.order, unknown: [] },
    });
    reject({ values: { ...before.values, 'items[9].name': null } });
    reject({ values: { ...before.values, items: 'not a collection' } });
    const reserved = 'private#9007199254740992';
    reject({
      rowKeys: {
        ...before.rowKeys,
        items: [
          { index: 0, key: reserved },
          { index: 4, key: 'B' },
        ],
      },
      order: { ...before.order, items: [reserved, 'B'] },
    });
    const getter = vi.fn(() => 'A');
    reject({
      order: { ...before.order, items: Object.defineProperty(['B', 'A'], 1, { get: getter }) },
    });
    reject({
      values: {
        ...before.values,
        'items[0].name': [[Object.defineProperty(['A'], 0, { get: getter })]],
      },
    });
    expect(getter).not.toHaveBeenCalled();
    reject({ rowKeys: { items: before.rowKeys.items ?? [] }, order: { items: ['B', 'A'] } });
    for (const presentContainers of [
      [],
      ['items', 'items'],
      ['x'],
      [...before.presentContainers, 'other.optional'],
      ['items', 'address'],
      [...before.presentContainers, 'items[4]'],
    ])
      reject({ presentContainers }, 'statePresence');
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });
    expect(listener).not.toHaveBeenCalled();
  });

  it('round-trips a partial concrete row without inventing its unmaterialized children', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            name: {},
            derived: { rule: '2' },
            tags: { collection: { itemSchema: {} } },
          },
        },
      },
      'items[3].name': { value: 'partial' },
    });
    const state = engine.exportState();
    expect(state.order).toEqual({ items: [expect.any(String)] });
    engine.importState(state);
    expect(engine.exportState()).toEqual(state);
    expect(engine.explain('items[3].derived').exists).toBe(false);
    expect(() => engine.importState({ ...state, values: { ...state.values, 'items[3].derived': 2 } })).toThrow();

    const fresh = new WtEngine();
    fresh.compile({ items: schema.items }, { positionBindings: true });
    // This target has no partial declaration. A newly materialized row needs the child map.
    expect(() => fresh.importState(state)).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({ reason: 'stateOrder', path: 'items[3].tags' }),
      }),
    );
    const complete = {
      ...state,
      rowKeys: { ...state.rowKeys, 'items[3].tags': [] },
      order: { ...state.order, 'items[3].tags': [] },
      values: { ...state.values, 'items[3].derived': 2 },
    };
    engine.importState(complete);
    expect(engine.exportState()).toEqual(complete);
    expect(() => engine.importState(state)).toThrow();
    expect(engine.exportState()).toEqual(complete);
  });

  it('restores inferred flat roots below an unregistered ancestor but still rejects foreign paths', () => {
    const engine = new WtEngine();
    engine.compile({ 'sections[2].items[4].x': { value: 2 } });
    const state = engine.exportState();
    expect(Object.keys(state.rowKeys)).toEqual(['sections[2].items']);
    engine.importState(state);
    expect(engine.exportState()).toEqual(state);
    expect(() => engine.importState({ ...state, values: { 'sections[3].items[4].x': 9 } })).toThrow();
  });

  it('rejects an extra ancestor registry even when the numeric prefix occurs in a flat declaration', () => {
    const engine = new WtEngine();
    engine.compile({ 'sections[2].items[4].x': { value: 2 } });
    const state = engine.exportState();
    expect(() =>
      engine.importState({
        ...state,
        rowKeys: { ...state.rowKeys, sections: [{ index: 2, key: 'unexpected' }] },
        order: { ...state.order, sections: ['unexpected'] },
      }),
    ).toThrowError(expect.objectContaining({ details: expect.objectContaining({ reason: 'stateOrder' }) }));
    expect(engine.exportState()).toEqual(state);
  });

  it('includes a nonempty child registry even when only its leaf was declared concretely', () => {
    const engine = new WtEngine();
    const child = 'sections[2].items';
    engine.compile({
      sections: {
        collection: { itemSchema: { items: { collection: { itemSchema: { x: {} } } } } },
      },
      [`${child}[4].x`]: { value: 2 },
    });
    const state = engine.exportState();
    expect(state.presentContainers).toEqual(['sections', child]);
    engine.importState(state);
    expect(engine.exportState()).toEqual(state);
    expect(() => engine.importState({ ...state, presentContainers: ['sections'] })).toThrowError(
      expect.objectContaining({ details: expect.objectContaining({ reason: 'statePresence' }) }),
    );
  });

  it('restores a declared child list below an unkeyed prefix into a fresh compile', () => {
    const engine = new WtEngine();
    const path = 'sections[2].items';
    const declared = { [path]: { collection: { itemSchema: { x: { value: 3 } } } } };
    engine.compile(declared);
    engine.importState({
      version: 1,
      values: {},
      errors: {},
      rowKeys: { [path]: [{ key: 'A', index: 4 }] },
    });
    const state = engine.exportState();
    const fresh = new WtEngine();
    fresh.compile(declared);
    fresh.importState(state);
    expect(fresh.exportState()).toEqual(state);
    expect(fresh.getCollectionRows('sections')).toEqual([]);
  });

  it('preserves both inferred keys and unkeyed ad hoc siblings on a flat prefix', () => {
    const engine = new WtEngine();
    engine.compile({ 'items[3].x': { value: 3 } });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[4].x',
      payload: { rule: '42' },
    });
    const state = engine.exportState();
    expect(state.rowKeys.items).toHaveLength(1);
    expect(state.values['items[4].x']).toBe(42);
    const fresh = new WtEngine();
    fresh.compile(engine.getSchema());
    for (const target of [engine, fresh]) {
      target.importState(state);
      expect(target.exportState()).toEqual(state);
      expect(target.getCollectionRowKey('items', 4)).toBeUndefined();
      expect(() => target.importState({ ...state, values: { 'items[5].x': 1 } })).toThrow();
      expect(() => target.importState({ ...state, rowKeys: { items: [] }, order: { items: [] } })).toThrow();
      expect(target.exportState()).toEqual(state);
    }
  });

  it('binds surviving ranks after a grouped prune, on rollback, and between plugin derivations', () => {
    for (const observed of [false, true]) {
      const engine = new WtEngine();
      const seen: number[] = [];
      const rank = 'items[0].rank';
      if (observed)
        engine.registerPlugin({
          name: 'staged-ranks',
          init() {},
          onDestroy() {},
          deriveCommands(command, view) {
            if (command.type === CommandType.RemoveItem) {
              const node = view.getValue(rank);
              if (node?.kind === 'value' && typeof node.value === 'number') seen.push(node.value);
            }
            return [];
          },
        });
      engine.compile(
        { items: { collection: { itemSchema: { rank: { rule: '$position' } } } } },
        { positionBindings: true },
      );
      const items = ['A', 'B', 'C', 'D'].map((key, index) => ({ key, index }));
      const source = {
        ...engine.exportState(),
        rowKeys: { items },
        order: { items: ['D', 'C', 'B', 'A'] },
      };
      engine.importState(source);
      const before = engine.exportState();
      const snapshot = engine.getPresentationRows('items');
      const target = {
        ...source,
        rowKeys: { items: items.slice(0, 2) },
        order: { items: ['B', 'A'] },
      };
      expect(() =>
        engine.batch(() => {
          engine.importState(target);
          expect(engine.explain(rank).value).toBe(1);
          throw new Error('undo import');
        }),
      ).toThrow('undo import');
      expect(engine.explain(rank).value).toBe(3);
      expect(engine.getPresentationRows('items')).toBe(snapshot);
      expect(engine.exportState()).toEqual(before);
      engine.importState(target);
      expect(engine.explain(rank).value).toBe(1);
      expect(seen).toEqual(observed ? [2, 1, 2, 1] : []);
      engine.moveItemByKey('items', 'A', 0);
      expect(engine.explain(rank).value).toBe(0);
      engine.destroy();
    }
  });

  it('keeps empty parents, rolls back presence and migrates the corresponding paths together', () => {
    const engine = create();
    const initial = engine.exportState();
    expect(initial.presentContainers).toEqual(['address', 'items']);
    const set = { type: CommandType.SetValue, path: 'other.optional', payload: null } as const;
    engine.preview([set]);
    expect(engine.exportState()).toEqual(initial);
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(set);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(engine.exportState()).toEqual(initial);
    engine.execute([set, { type: CommandType.Delete, path: set.path }]);
    expect(engine.exportState().presentContainers).toContain('other');
    engine.importState(legacy);
    engine.moveItemByKey('items', 'B', 0);
    const state = engine.exportState();
    const renamed = renamePath(state, 'items', 'entries');
    const restored = new WtEngine();
    const { items, ...rest } = schema;
    restored.compile({ ...rest, entries: items }, { positionBindings: true });
    restored.importState(renamed);
    expect(restored.exportState()).toEqual(renamed);
    expect(restored.exportState().order.entries).toEqual(['B', 'A']);
    expect(engine.exportState()).toEqual(state);
  });

  it('rejects absent template object containers for partial flat rows and present-container migration collisions', () => {
    const partialSchema = {
      orders: {
        collection: {
          itemSchema: {
            name: {},
            'meta.tag': {},
            items: { collection: { itemSchema: { sku: {} } } },
          },
        },
      },
      'orders[0].name': { value: 'keep' },
    };
    const engine = new WtEngine();
    engine.compile(partialSchema);
    const invalidPartial: EngineStateV2 = {
      version: 2,
      values: { 'orders[0].name': 'keep' },
      errors: {},
      rowKeys: { orders: [{ key: 'o0', index: 0 }] },
      order: { orders: ['o0'] },
      presentContainers: ['orders', 'orders[0].meta'],
    };
    expect(() => engine.importState(invalidPartial)).toThrow(
      expect.objectContaining({
        code: ErrorCode.InvalidCommand,
        details: expect.objectContaining({ reason: 'statePresence', path: 'orders[0].meta' }),
      }),
    );

    const v2: EngineStateV2 = {
      version: 2,
      values: { old: 1 },
      errors: {},
      rowKeys: { items: [] },
      order: { items: [] },
      presentContainers: ['dest', 'items'],
    };
    const migrationError = expect.objectContaining({ code: ErrorCode.MigrationError });
    expect(() => renamePath(v2, 'old', 'dest')).toThrow(migrationError);
    expect(() => ensureDefault(v2, 'dest', 2)).toThrow(migrationError);

    const malformed: EngineStateV2 = {
      version: 2,
      values: {},
      errors: {},
      rowKeys: { 'bad[01]': [{ key: 'k', index: 0 }] },
      order: { 'bad[01]': ['k'] },
      presentContainers: ['bad[01]', 'bad[01].sub', 'orphan[01].sub'],
    };
    const cleaned = migrateLegacyDecimalState(malformed, { x: { value: 1 } });
    expect(cleaned.rowKeys).toEqual({});
    if (cleaned.version === 2) {
      expect(cleaned.order).toEqual({});
      expect(cleaned.presentContainers).toEqual([]);
    }

    class SubArray extends Array<string> {}
    const subclassed = new SubArray('bad');
    expect(() =>
      engine.importState({
        version: 2,
        values: {},
        errors: {},
        rowKeys: {},
        order: {},
        presentContainers: subclassed as unknown as readonly string[],
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));

    const histEngine = new WtEngine();
    histEngine.compile({ 'meta.note': {} });
    const history = new EngineHistory(histEngine);
    const stop = history.subscribe(() => {});
    histEngine.dispatch({ type: CommandType.SetValue, path: 'meta.note', payload: 'hi' });
    histEngine.dispatch({ type: CommandType.Delete, path: 'meta.note' });
    stop();
    const v1Base: EngineStateV1 = { version: 1, values: {}, errors: {} };
    history.migrate({ kind: MigrationPolicyKind.Transform, transform: () => v1Base });
    const stop2 = history.subscribe(() => {});
    expect(history.canUndo()).toBe(true);
    stop2();
    histEngine.destroy();
    engine.destroy();
  });
});

it('accepts an explicitly undefined optional pattern problem but rejects unknown reasons', () => {
  const engine = new WtEngine();
  engine.compile({ bad: { rule: '1 / 0' } });
  const state = engine.exportState();
  const error = state.errors.bad;
  if (!error) throw new Error('Expected a calculation error');
  Object.defineProperty(error, 'patternProblem', { enumerable: true, writable: true, value: undefined });
  expect(() => engine.importState(state)).not.toThrow();
  Object.assign(error, { patternProblem: 'unknown' });
  expect(() => engine.importState(state)).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
  engine.destroy();
});
