import { describe, it, expect } from 'vitest';

import { CommandType, ErrorCode, MigrationPolicyKind } from '../src/constants';
import { CollectionRowRegistry } from '../src/core/collection-runtime';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { WtValidation } from '../src/validation/wt-validation';

describe('state-io helpers', () => {
  it('imports sparse rows without deleting defaults that were never committed', () => {
    const engine = new WtEngine();
    const deleted: string[] = [];
    engine.registerPlugin({
      name: 'observe-deletes',
      init() {},
      onDestroy() {},
      deriveCommands(command) {
        if (command.type === CommandType.Delete) deleted.push(command.path);
        return [];
      },
    });
    const itemSchema = {
      price: { value: 5 },
      note: { value: 'new' },
      total: { rule: 'price * 2' },
    };
    engine.compile({ items: { collection: { itemSchema } } });
    const note = 'items[4].note';
    const state = { version: 1 as const, values: { 'items[4].price': 7 }, errors: {} };
    const options = { applyDefaults: false };

    const first = engine.importState(state, options);
    expect(first.deletedPaths).toEqual([]);
    expect(deleted).toEqual([]);
    expect(engine.exportState().values).toEqual({ ...state.values, 'items[4].total': 14 });

    engine.dispatch({ type: CommandType.Reset, path: note });
    expect(engine.exportState().values[note]).toBe('new');
    expect(engine.importState(state, options).deletedPaths).toEqual([note]);
    expect(engine.importState(state, options).deletedPaths).toEqual([]);
    expect(deleted).toEqual([note]);
    engine.destroy();
  });

  it('omits defaults while completing a partial parent and a new nested row on import', () => {
    const engine = new WtEngine();
    const items = { collection: { itemSchema: { note: { value: 'new' }, price: { value: 5 } } } };
    engine.compile({
      orders: { collection: { itemSchema: { items, shipped: { value: false } } } },
      'orders[1].edited': { value: true },
    });
    const price = 'orders[1].items[3].price';
    const state = { version: 1 as const, values: { [price]: 7 }, errors: {} };
    const change = engine.importState(state, { applyDefaults: false });
    expect(change.deletedPaths).toEqual(['orders[1].edited']);
    expect(engine.exportState().values).toEqual(state.values);

    engine.importState(state);
    expect(engine.exportState().values).toEqual({
      ...state.values,
      'orders[1].edited': true,
      'orders[1].shipped': false,
      'orders[1].items[3].note': 'new',
    });
    engine.destroy();
  });

  it('restores rows and keys under a flat parent on import and migrated redo', () => {
    const collection = 'orders[0].items';
    const schema = { [collection]: { collection: { itemSchema: { price: { value: 0 } } } } };
    const engine = new WtEngine();
    engine.compile(schema);
    const before = engine.exportState();
    const history = new EngineHistory(engine);
    history.attach();
    engine.appendItem(collection, { price: 4 });
    const after = engine.exportState();
    expect(after.values).toEqual({ 'orders[0].items[0].price': 4 });
    expect(after.rowKeys?.[collection]).toHaveLength(1);

    const copy = new WtEngine();
    copy.compile(schema);
    copy.importState(after);
    expect(copy.exportState()).toEqual(after);
    copy.destroy();

    const migrate = () =>
      history.migrate({ kind: MigrationPolicyKind.Transform, transform: (state) => state }, () =>
        engine.compile(schema),
      );
    expect(history.undo()).toBe(true);
    migrate();
    expect(engine.exportState()).toEqual(before);
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(after);

    // An empty recompile with a live row creates a distinct checkpoint.
    migrate();
    expect(history.undo()).toBe(true);
    expect(engine.exportState()).toEqual(after);
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(before);
    history.detach();
    engine.destroy();
  });

  it('restores a flat collection when an unrelated scalar shares its prefix', () => {
    const engine = new WtEngine();
    const path = 'orders[0].items';
    const schema = {
      orders: { value: [8] },
      [path]: { collection: { itemSchema: {} } },
    };
    engine.compile(schema);
    engine.appendItem(path);
    const saved = engine.exportState();
    engine.compile(schema);
    engine.importState(saved);
    expect(engine.exportState()).toEqual(saved);
    engine.destroy();
  });

  it('round trips the last safe row key through import and redo before rejecting overflow', () => {
    const schema = { lines: { collection: { itemSchema: { price: { value: 0 } } } } };
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState({
      version: 1,
      values: { 'lines[0].price': 3 },
      errors: {},
      rowKeys: { lines: [{ key: `lines#${Number.MAX_SAFE_INTEGER - 1}`, index: 0 }] },
    });
    const history = new EngineHistory(engine);
    history.attach();
    engine.appendItem('lines', { price: 4 });
    const state = engine.exportState();
    expect(engine.getCollectionRowKey('lines', 1)).toBe(`lines#${Number.MAX_SAFE_INTEGER}`);
    const copy = new WtEngine();
    copy.compile(schema);
    copy.importState(state);
    expect(copy.exportState()).toEqual(state);
    copy.destroy();

    expect(history.undo()).toBe(true);
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(state);
    expect(() => engine.appendItem('lines')).toThrow(
      expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }),
    );
    expect(engine.exportState()).toEqual(state);
    history.detach();
    engine.destroy();
  });

  it('patches template and ad-hoc fields under a dotted collection sharing its prefix', () => {
    const engine = new WtEngine();
    const collection = 'rates.USD.items';
    const price = `${collection}[0].price`;
    const note = `${collection}[0].note`;
    engine.compile({
      rates: { collection: { itemSchema: { amount: {} } } },
      [collection]: { collection: { itemSchema: { price: { value: 3 }, units: { value: 2 } } } },
    });
    engine.dispatch({ type: CommandType.PatchMetadata, path: price, payload: { value: 12 } });
    const key = engine.getCollectionRowKey(collection, 0);
    expect(key).toBeDefined();
    engine.dispatch({ type: CommandType.PatchMetadata, path: note, payload: { value: 'saved' } });
    expect(engine.exportState().values).toEqual({
      [price]: 12,
      [note]: 'saved',
      [`${collection}[0].units`]: 2,
    });
    expect(engine.getCollectionRows(collection)).toEqual([{ index: 0, key }]);
    expect(engine.getCollectionRows('rates')).toEqual([]);
    for (const path of ['rates[EUR].items[0].price', 'rates.USD.items[01].note']) {
      expect(() => engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { value: 1 } })).toThrow(
        expect.objectContaining({ code: ErrorCode.InvalidCommand }),
      );
    }
    engine.removeItem(collection, 0);
    expect(engine.exportState().values).toEqual({});
    engine.destroy();
  });

  it('keeps unavailable standalone indexed status independent of row keys', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ items: { collection: { itemSchema: { price: { value: 1 } } } } });
    engine.appendItem('items');
    expect(engine.getCollectionRowKey('items', 0)).toBeDefined();
    const { issues } = validation.getValidationStatus(['items[0]']);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ path: 'items[0]', kind: 'unavailable' });
    expect(issues[0]).not.toHaveProperty('rowKey');
    engine.destroy();
  });

  it.each([false, true])('removes ad-hoc dotted fields with their parent row (import %s)', (restore) => {
    const engine = new WtEngine();
    const items = { collection: { itemSchema: { price: { value: 1 } } } };
    engine.compile({ orders: { collection: { itemSchema: { items } } } });
    engine.appendItem('orders');
    engine.appendItem('orders[0].items');
    const path = 'orders[0].items.note';
    engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { value: 'note' } });
    if (restore) engine.importState(engine.exportState());
    expect(engine.exportState().values[path]).toBe('note');
    engine.removeItem('orders[0].items', 0);
    expect(engine.exportState().values[path]).toBe('note');
    expect(engine.removeItem('orders', 0).deletedPaths).toContain(path);
    expect(engine.getSchema()[path]).toBeUndefined();
    expect(engine.getBlackboard().get(path)).toBeUndefined();
    engine.destroy();
  });

  it('reconciles ad-hoc fields only under canonical row prefixes', () => {
    const rows = new CollectionRowRegistry();
    rows.reconcileAll({
      items: { collection: { itemSchema: { price: {} } } },
      'items[01].note': { value: 'literal' },
      'items[1].note': { value: 'row' },
    });
    expect(rows.hasAdHocPatchedPaths('items[01].')).toBe(false);
    expect(rows.hasAdHocPatchedPaths('items[1].')).toBe(true);
  });

  it('ignores an entire malformed nested path before inferring rows from values or errors', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            rate: { value: 100 },
            items: { collection: { itemSchema: { price: {} } } },
          },
        },
      },
      total: { rule: 'SUM(groups[*].rate)' },
    });
    const before = engine.exportState();
    engine.importState({
      version: 1,
      values: { '[0].price': 4, 'groups[0].[1].price': 5 },
      errors: {},
    });
    expect(engine.getCollectionRows('groups')).toEqual([]);
    expect(engine.exportState()).toEqual(before);
    engine.importState({
      version: 1,
      values: {
        'groups[0].items[*].price': 5,
        'groups[1].items[01].price': 6,
        'groups[2].items[-1].price': 7,
        'groups[4].items[*]': 8,
        'groups[5].items[01]': 9,
        'groups[6].items[1x': 10,
        'groups[7].items[0].': 11,
        'groups[8]..items[1].price': 12,
        'groups[9].items[1]..price': 13,
        'groups[10].items[1].price.': 14,
        '.groups[11].items[1].price': 15,
      },
      errors: {
        'groups[3].items[bad].price': { code: ErrorCode.EvalTypeMismatch, message: 'old' },
      },
    });
    expect(engine.exportState()).toEqual(before);
    expect(engine.getCollectionRows('groups')).toEqual([]);
    engine.importState({ version: 1, values: { 'groups[4].items[3].price': 9 }, errors: {} });
    expect(engine.exportState().values).toEqual({
      'groups[4].rate': 100,
      'groups[4].items[3].price': 9,
      total: 100,
    });
    engine.destroy();
  });

  it('restores missing template fields in a row already registered by metadata', () => {
    const engine = new WtEngine({ maxCollectionRows: 1 });
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 0 }, line: { rule: 'price * 2' } } } },
      total: { rule: 'SUM(items[*].line)' },
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[4].note',
      payload: { value: 'keep' },
    });
    const rowKeys = engine.exportCollectionRows();
    engine.importState({ version: 1, values: { 'items[4].price': 12 }, errors: {}, rowKeys });
    expect(engine.exportState().values).toEqual({
      'items[4].price': 12,
      'items[4].note': 'keep',
      'items[4].line': 24,
      total: 24,
    });
    expect(engine.exportCollectionRows()).toEqual(rowKeys);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[4].line',
      payload: { rule: 'price * 3' },
    });
    engine.importState({ version: 1, values: { 'items[4].price': 5 }, errors: {}, rowKeys });
    expect(engine.exportState().values.total).toBe(15);
    engine.destroy();
  });
});
