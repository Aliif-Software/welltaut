import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  WtEngine,
  WtValidation,
  ensureDefault,
  renamePath,
  type EngineStateV1,
  type EngineStateV2,
} from '../src';
import { StateVersion } from '../src/core/state-version';

const city = 'address.city';
const tax = 'computed.tax';
const items = 'invoice.items';
const tags = 'invoice.items[0].meta.tags';
const note = 'invoice.items[0].meta.note';
const schema = {
  [city]: { value: 'Oslo' },
  [tax]: { rule: '7' },
  'address.location.lat': {},
  [items]: {
    collection: {
      itemSchema: {
        'meta.tags': { collection: { itemSchema: {} } },
        'meta.note': { visibility: { rule: '$position == 0', onHide: HiddenValueBehavior.Reset } },
      },
    },
  },
};
const options = { positionBindings: true };
function setup() {
  const engine = new WtEngine();
  engine.compile(schema, options);
  return engine;
}
const empty: EngineStateV2 = {
  version: 2,
  rowKeys: { [items]: [] },
  order: { [items]: [] },
  presentContainers: [],
  values: {},
  errors: {},
};

describe('container membership', () => {
  it('separates registry existence, stored null, defaults and computed-only groups', () => {
    const engine = setup();
    const present = () => engine.exportState().presentContainers;
    expect(present()).toEqual(['address', 'invoice', items]);
    engine.importState(empty, { applyDefaults: true });
    expect(present()).toEqual(['address']);
    engine.importState(empty);
    expect(engine.explain(tax).value).toBe(7);
    expect(engine.exportState()).toEqual({ ...empty, values: { [tax]: 7 } });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: items,
      payload: { visibility: { rule: 'true', onHide: HiddenValueBehavior.Preserve } },
    });
    expect(present()).toEqual([]);
    engine.dispatch({ type: CommandType.SetValue, path: city, payload: null });
    expect(present()).toEqual(['address']);
    expect(engine.exportState().values[city]).toBeNull();
    engine.dispatch({ type: CommandType.Delete, path: city });
    expect(present()).toEqual(['address']);
    expect(engine.exportState().values).not.toHaveProperty([city]);
    engine.importState(empty);
    engine.dispatch({ type: CommandType.Reset, path: city });
    expect(present()).toEqual(['address']);
    engine.dispatch({ type: CommandType.PatchMetadata, path: tax, payload: { rule: undefined } });
    expect(engine.explain(tax).value).toBe(7);
    expect(present()).toEqual(['address', 'computed']);
    engine.importState({ version: 1, values: {}, errors: {} }, { applyDefaults: false });
    expect(present()).toEqual(['invoice', items]);
  });

  it('journals empty parents, nested retirement and reuse through moves and history', () => {
    const engine = setup();
    engine.importState({ ...empty, presentContainers: ['address', 'address.location'] });
    const before = engine.exportState();
    const history = new EngineHistory(engine);
    history.attach();
    const events = vi.fn();
    engine.subscribe(events);
    engine.importState(empty);
    expect(events).toHaveBeenCalledTimes(1);
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(before);
    const first = () => engine.getCollectionRowKey(items, 0);
    engine.appendItem(items, { 'meta.note': 'ok' });
    const id = first();
    const one = engine.exportState();
    expect(one.presentContainers).toEqual([
      'address',
      'address.location',
      'invoice',
      items,
      'invoice.items[0].meta',
      tags,
    ]);
    engine.appendItem(items);
    const both = engine.exportState();
    const move = {
      type: CommandType.MoveItem,
      path: items,
      rowKey: id ?? '',
      toPosition: 1,
    } as const;
    engine.preview([move]);
    expect(engine.exportState()).toEqual(both);
    engine.dispatch(move);
    expect(engine.exportState().values[note]).toBeNull();
    expect(engine.exportState().presentContainers).toEqual(both.presentContainers);
    history.undo();
    expect(engine.exportState()).toEqual(both);
    history.redo();
    expect(engine.exportState().values[note]).toBeNull();
    engine.removeItem(items, 1);
    const snapshot = engine.exportState();
    expect(() =>
      engine.batch(() => {
        engine.removeItem(items, 0);
        engine.appendItem(items);
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(engine.exportState()).toEqual(snapshot);
    engine.removeItem(items, 0);
    expect(engine.exportState().presentContainers).toEqual(['address', 'address.location', 'invoice', items]);
    history.undo();
    expect(engine.exportState()).toEqual(snapshot);
    history.redo();
    engine.appendItem(items);
    expect(first()).not.toBe(id);
    expect(engine.exportState().presentContainers).toEqual(one.presentContainers);
    expect(engine.exportState().values[note]).toBeUndefined();
    expect(engine.getPresentationRows(tags)).toEqual([]);
  });

  it('rejects invalid presence or identity before a pruning command can reach plugins', () => {
    const engine = new WtEngine();
    const deriveCommands = vi.fn(() => []);
    engine.registerPlugin({ name: 'observe', init() {}, onDestroy() {}, deriveCommands });
    const validation = new WtValidation(engine);
    engine.compile(schema, options);
    engine.appendItem(items);
    validation.setDraft(city, { text: '?', message: 'City' });
    const initial = engine.exportState();
    const listing = engine.getPresentationRows(items);
    const revision = engine.getSchemaRevision();
    const status = validation.getValidationStatusRevision();
    const listener = vi.fn();
    engine.subscribe(listener);
    deriveCommands.mockClear();
    const malformed = [
      { ...empty, presentContainers: ['address.location'] },
      { ...empty, presentContainers: ['invoice', items, 'invoice.items[0].meta'] },
      { ...empty, values: { [city]: null } },
      { ...empty, rowKeys: {}, order: {} },
      { ...empty, values: { '__proto__.bad': 1 } },
      { ...empty, values: { 'invoice.items[01].bad': 1 } },
      { ...empty, values: { 'unregistered[9].bad': 1 } },
      {
        ...empty,
        order: { [items]: Array<string>(1) },
        rowKeys: { [items]: [{ index: 0, key: 'k' }] },
      },
    ];
    for (const bad of malformed) {
      expect(() => engine.importState(bad)).toThrowError(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
      expect(deriveCommands).not.toHaveBeenCalled();
      expect(engine.getPresentationRows(items)).toBe(listing);
      expect(engine.getSchemaRevision()).toBe(revision);
      expect(validation.getValidationStatusRevision()).toBe(status);
      expect(validation.getDrafts().get(city)?.text).toBe('?');
      expect(listener).not.toHaveBeenCalled();
      expect(engine.exportState()).toEqual(initial);
    }
  });

  it('prevents V2 migrations from combining a scalar with another node at the same path', () => {
    const engine = new WtEngine();
    engine.compile({
      old: { value: 2 },
      failed: { rule: '1 / 0' },
      rows: { collection: { itemSchema: {} } },
    });
    const state = engine.exportState();
    expect(state.errors.failed?.code).toBe(ErrorCode.EvalDivisionByZero);
    for (const path of ['failed', 'rows', 'nested..item', '__proto__.x']) {
      for (const change of [() => renamePath(state, 'old', path), () => ensureDefault(state, path, 1)]) {
        expect(change).toThrowError(expect.objectContaining({ code: ErrorCode.MigrationError }));
      }
    }
    expect(() => renamePath(state, 'rows', 'failed')).toThrowError(
      expect.objectContaining({ code: ErrorCode.MigrationError }),
    );
    expect(state).toEqual(engine.exportState());
  });

  it('migrates ancestors and rejects conflicting or unsafe V2 targets atomically', () => {
    const engine = setup();
    engine.appendItem(items);
    const state = engine.exportState();
    const moved = renamePath(state, 'invoice', 'doc.nested');
    expect(moved.version === 2 && moved.presentContainers).toEqual([
      'address',
      'doc',
      'doc.nested',
      'doc.nested.items',
      'doc.nested.items[0].meta',
      'doc.nested.items[0].meta.tags',
    ]);
    const withDefault = ensureDefault(state, 'address.location.lat', 0);
    expect(withDefault.version === 2 && withDefault.presentContainers).toContain('address.location');
    for (const path of ['computed.tax', 'invalid..name', '__proto__.x']) {
      expect(() => renamePath(state, city, path)).toThrowError(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
    }
    expect(engine.exportState()).toEqual(state);
  });

  it('rejects V1 migrations that merge incompatible object, collection, and scalar shapes', () => {
    const withKeys: EngineStateV1 = {
      version: StateVersion.Legacy,
      schemaVersion: '1',
      values: { 'a.x': 1, 'items[0].price': '2.5' },
      errors: {},
      rowKeys: { items: [{ key: 'items#1', index: 0 }] },
    };
    const withoutKeys: EngineStateV1 = {
      version: StateVersion.Legacy,
      schemaVersion: '1',
      values: { 'a.x': 1, 'items[0].price': '2.5' },
      errors: {},
    };
    for (const state of [withKeys, withoutKeys]) {
      expect(() => renamePath(state, 'items', 'a')).toThrowError(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
      expect(() => renamePath(state, 'a', 'items')).toThrowError(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
      expect(() => ensureDefault(state, 'a', 1)).toThrowError(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
      expect(() => ensureDefault(state, 'a.x.y', 1)).toThrowError(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
      expect(() => ensureDefault(state, 'items', 1)).toThrowError(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
    }
    expect(renamePath(withKeys, 'a.x', 'a.y').values).toEqual({ 'a.y': 1, 'items[0].price': '2.5' });
  });
});
