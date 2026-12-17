import { describe, it, expect } from 'vitest';

import { CommandType, ErrorCode, MigrationPolicyKind } from '../src/constants';
import { CollectionRowRegistry } from '../src/core/collection-runtime';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { HiddenValueBehavior } from '../src/core/model';
import {
  buildExportedState,
  buildFieldExplanation,
  existingCollectionIndices,
  findDependents,
  neededCollectionMaxIndex,
  presentCollectionIndices,
} from '../src/core/state-io';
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
      expect(() =>
        engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { value: 1 } }),
      ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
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

  it.each([false, true])(
    'removes ad-hoc dotted fields with their parent row (import %s)',
    (restore) => {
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
    },
  );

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

  it('rebinds patched calculations, visibility and validation to a restored sibling', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const path = 'items[4].extra';
    const price = 'items[4].price';
    engine.compile({
      price: { value: 100 },
      items: { collection: { itemSchema: { price: { value: 12 } } } },
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path,
      payload: {
        rule: 'price * 3',
        visibility: { rule: 'price > 0', onHide: HiddenValueBehavior.Preserve },
        validations: [{ rule: 'price > 50', message: 'Price must exceed 50' }],
      },
    });
    expect(engine.exportState().values[path]).toBe(300);
    expect(validation.getValidationStatus().ready).toBe(true);
    const rowKeys = engine.exportCollectionRows();
    // The imported price matches the default, so no subsequent value change can repair the graph.
    engine.importState({ version: 1, values: { price: 100, [price]: 12 }, errors: {}, rowKeys });
    expect(engine.explain(path).dependencies).toEqual([price]);
    expect(engine.exportState().values[path]).toBe(36);
    expect(validation.getValidationStatus().ready).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: 'price', payload: 1 });
    expect(engine.exportState().values[path]).toBe(36);
    engine.dispatch({ type: CommandType.SetValue, path: price, payload: 60 });
    expect(engine.exportState().values[path]).toBe(180);
    expect(validation.getValidationStatus().ready).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: price, payload: 0 });
    expect(engine.isFieldVisible(path)).toBe(false);
    expect(engine.exportCollectionRows()).toEqual(rowKeys);
    engine.destroy();
  });

  it('rebinds validation alone for every partial row restored in the same import', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      price: { value: 100 },
      items: { collection: { itemSchema: { price: { value: 12 } } } },
    });
    const paths = ['items[1].extra', 'items[3].extra'];
    for (const path of paths) {
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path,
        payload: { validations: [{ rule: 'price > 50', message: 'Price must exceed 50' }] },
      });
    }
    expect(validation.getValidationStatus().ready).toBe(true);
    engine.importState(engine.exportState());
    expect(Object.keys(validation.getValidationStatus().errorsByPath).sort()).toEqual(paths);
    engine.dispatch({ type: CommandType.SetValue, path: 'items[3].price', payload: 60 });
    expect(Object.keys(validation.getValidationStatus().errorsByPath)).toEqual(['items[1].extra']);
    engine.destroy();
  });

  it('restores the original bindings if importing a missing sibling creates a cycle', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const path = 'items[0].extra';
    engine.compile({
      price: { value: 100 },
      extra: { value: 5 },
      items: { collection: { itemSchema: { price: { rule: 'extra + 1' } } } },
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path,
      payload: {
        rule: 'price * 3',
        validations: [{ rule: 'price > 50', message: 'Price must exceed 50' }],
      },
    });
    const before = engine.exportState();
    expect(() => engine.importState(before)).toThrow(
      expect.objectContaining({ code: ErrorCode.CompileCycleDetected }),
    );
    expect(engine.exportState()).toEqual(before);
    expect(engine.explain(path).dependencies).toEqual(['price']);
    engine.dispatch({ type: CommandType.SetValue, path: 'price', payload: 10 });
    expect(engine.exportState().values[path]).toBe(30);
    expect(validation.getValidationStatus().ready).toBe(false);
    engine.destroy();
  });

  it('keeps padded status queries separate from a restored row', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ items: { collection: { itemSchema: { price: {} } } } });
    engine.importState({
      ...engine.exportState(),
      rowKeys: { items: [{ key: 'saved', index: 1 }] },
      order: { items: ['saved'] },
    });
    expect(engine.getCollectionRowKey('items', 1)).toBe('saved');
    const { issues } = validation.getValidationStatus(['items[01].price']);
    expect(issues).toHaveLength(1);
    expect(issues[0]).not.toHaveProperty('rowKey');
    engine.destroy();
  });

  it('round-trips a declared dotted field alongside rows of the same collection', () => {
    const engine = new WtEngine();
    engine.compile({
      rates: { collection: { itemSchema: { amount: { value: 0 } } } },
      'rates.USD.amount': { value: 12.5 },
    });
    engine.appendItem('rates', { amount: 3 });
    const snapshot = engine.exportState();
    engine.dispatch({ type: CommandType.SetValue, path: 'rates.USD.amount', payload: 7 });
    engine.importState(snapshot);
    expect(engine.exportState()).toEqual(snapshot);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rates.USD.amount',
      payload: { value: 5 },
    });
    expect(engine.exportState().values['rates.USD.amount']).toBe(5);
    expect(engine.getCollectionRows('rates')).toHaveLength(1);
    engine.destroy();
  });

  it('infers rows only from canonical indices in unmigrated values and errors', () => {
    const engine = new WtEngine();
    engine.compile({ items: { collection: { itemSchema: { price: { value: 0 } } } } });
    engine.importState({
      version: 1,
      values: {
        'items[*].price': 'not-a-number',
        'items[01].price': 1,
        'items[-1].price': 2,
        'items[3].price': 12,
      },
      errors: { 'items[0foo].price': { code: ErrorCode.EvalTypeMismatch, message: 'Stray' } },
    });
    expect(engine.exportState().values).toEqual({ 'items[3].price': 12 });
    expect(engine.getCollectionRows('items').map(({ index }) => index)).toEqual([3]);
    engine.destroy();
  });

  it('rejects two keys for the same row index before changing existing rows', () => {
    const engine = new WtEngine();
    engine.compile({ items: { collection: { itemSchema: { price: {} } } } });
    engine.appendItem('items', { price: 8 });
    const before = engine.exportState();
    expect(() =>
      engine.importState({
        version: 1,
        values: {},
        errors: {},
        rowKeys: {
          items: [
            { key: 'first', index: 2 },
            { key: 'second', index: 2 },
          ],
        },
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(engine.exportState()).toEqual(before);
    engine.destroy();
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid numeric row key index %s before restoring rows',
    (index) => {
      const engine = new WtEngine();
      engine.compile({ items: { collection: { itemSchema: {} } } });
      expect(() =>
        engine.importState({
          version: 1,
          values: {},
          errors: {},
          rowKeys: { items: [{ key: 'saved', index }] },
        }),
      ).toThrow(expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }));
      expect(engine.getCollectionRows('items')).toEqual([]);
      engine.destroy();
    },
  );

  it('requires a complete canonical row segment when finding materialized schema indices', () => {
    const schema = {
      'items[01].tag': {},
      'items[0foo].bar': {},
      'items[0]': {},
      'items[10].price': {},
      'items[2].price': {},
      'items[2].tag': {},
    };
    expect(existingCollectionIndices(schema, 'items')).toEqual([2, 10]);
    expect(existingCollectionIndices({ 'items[0].tag': {} }, 'items')).toEqual([0]);
  });

  it('materializes the real row despite similarly named declared fields', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 0 } } } },
      'items01.tag': { value: 'label' },
      'items0foo.bar': { value: 'text' },
      items0: { value: 'name' },
    });
    expect(engine.getCollectionRows('items')).toEqual([]);
    const snapshot = engine.exportState();
    engine.importState({
      version: 1,
      errors: {},
      values: { ...snapshot.values, 'items[0].price': 4 },
    });
    expect(engine.getCollectionRows('items').map(({ index }) => index)).toEqual([0]);
    expect(engine.exportState().values).toEqual({ ...snapshot.values, 'items[0].price': 4 });
    engine.destroy();
  });

  it('preserves unkeyed ad-hoc fields without disabling flat row inference for legacy snapshots', () => {
    const engine = new WtEngine();
    const restored = new WtEngine();
    engine.compile({ base: { value: 1 } });
    expect(engine.exportState().rowKeys).toEqual({});
    const path = 'prices[2].rate';
    engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { rule: '1 / 0' } });
    const state = engine.exportState();
    expect(state.errors[path]?.rowKey).toBeUndefined();
    restored.compile(engine.getSchema());
    restored.importState(state, { applyDefaults: false });
    expect(restored.getCollectionRows('prices')).toEqual([]);
    expect(restored.exportState()).toEqual(state);
    const legacy = { version: 1 as const, values: state.values, errors: state.errors };
    restored.importState(legacy);
    const key = restored.getCollectionRowKey('prices', 2);
    expect(key).toBeDefined();
    expect(restored.exportState().errors[path]?.rowKey).toBe(key);
    restored.destroy();
    engine.destroy();
  });

  it('orders sparse wildcard values by numeric index regardless of declaration order', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { value: {} } } },
      'items[10].value': { value: 10 },
      'items[2].value': { value: 2 },
      values: { rule: 'items[*].value' },
    });
    expect(engine.exportState().values.values).toEqual([2, 10]);
    engine.destroy();
  });

  it('refreshes calculation and visibility errors when only the imported key changes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            total: { rule: '1 / 0' },
            note: {
              value: 'held',
              visibility: { rule: '1 / 0 > 0', onHide: HiddenValueBehavior.Preserve },
            },
          },
        },
      },
    });
    engine.appendItem('items');
    const key = 'saved-key';
    const change = engine.importState({
      ...engine.exportState(),
      rowKeys: { items: [{ key, index: 0 }] },
      order: { items: [key] },
    });
    expect(engine.getCollectionRowKey('items', 0)).toBe(key);
    expect(change.errors['items[0].total']?.rowKey).toBe(key);
    expect(change.visibilityErrorChanges?.['items[0].note']?.rowKey).toBe(key);
    expect(engine.getBlackboard().get('items[0].total')).toMatchObject({ error: { rowKey: key } });
    const issues = validation.getValidationStatus().issues;
    expect(issues).toHaveLength(2);
    for (const issue of issues)
      expect(issue).toMatchObject({ rowKey: key, error: { rowKey: key } });
    engine.destroy();
  });

  it('buildExportedState separates values and errors', () => {
    const state = buildExportedState({
      a: { kind: 'value', value: 1 },
      b: {
        kind: 'error',
        error: { code: ErrorCode.EvalTypeMismatch, message: 'bad' },
      },
    });
    expect(state.version).toBe(2);
    expect(state.values).toEqual({ a: 1 });
    expect(state.errors['b']?.message).toBe('bad');
  });

  it('neededCollectionMaxIndex finds highest index per collection', () => {
    const map = neededCollectionMaxIndex({
      version: 1,
      values: {
        'items[0].q': 1,
        'items[2].q': 1,
        'other[1].x': 1,
        scalar: 3,
      },
      errors: {},
    });
    expect(map.get('items')).toBe(2);
    expect(map.get('other')).toBe(1);
  });

  it('presentCollectionIndices groups indices', () => {
    const map = presentCollectionIndices({
      version: 1,
      values: { 'items[0].a': 1, 'items[0].b': 2, 'items[1].a': 3 },
      errors: {},
    });
    expect(map.get('items')).toEqual(new Set([0, 1]));
  });

  it('findDependents matches wildcard-normalized paths without false sibling matches', () => {
    const deps = findDependents('items[0].total', [
      { path: 'subtotal', dependencies: ['items[*].total'] },
      { path: 'items[0].tax', dependencies: ['items[0].total'] },
      { path: 'items[1].tax', dependencies: ['items[1].total'] },
      { path: 'other', dependencies: ['price'] },
    ]);
    expect(deps).toEqual(['subtotal', 'items[0].tax']);
  });

  it('buildExportedState deep-clones array values', () => {
    const rawArray = [1, 2, 3];
    const state = buildExportedState({
      tags: { kind: 'value', value: rawArray },
    });
    (state.values['tags'] as number[]).push(4);
    expect(rawArray).toEqual([1, 2, 3]);
  });

  it('neededCollectionMaxIndex and presentCollectionIndices inspect both values and errors', () => {
    const state = {
      version: 1 as const,
      values: { 'items[0].a': 1 },
      errors: {
        'items[3].b': { code: ErrorCode.EvalDivisionByZero, message: 'div0' },
      },
    };
    expect(neededCollectionMaxIndex(state).get('items')).toBe(3);
    expect(presentCollectionIndices(state).get('items')).toEqual(new Set([0, 3]));
  });

  it('buildFieldExplanation fills optional fields', () => {
    const exp = buildFieldExplanation({
      path: 'total',
      field: {
        rule: 'a + b',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'a > 0' },
        validations: [{ rule: 'required', message: 'req' }],
      },
      dependencies: ['a', 'b'],
      dependents: ['grand'],
      node: { kind: 'value', value: 3 },
      visible: true,
    });
    expect(exp.rule).toBe('a + b');
    expect(exp.visibilityRule).toBe('a > 0');
    expect(exp.value).toBe(3);
    expect(exp.validations).toHaveLength(1);
  });
});
