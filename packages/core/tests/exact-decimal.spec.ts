import { describe, expect, it } from 'vitest';

import {
  type ExportedEngineState,
  CommandType,
  ErrorCode,
  migrateLegacyDecimalState,
  renamePath,
  PrecisionMode,
  WtEngine,
  WtValidation,
  EngineHistory,
} from '../src';

const precision = PrecisionMode.Decimal;

describe('exact decimal engine', () => {
  it.each(['rates[USD].amount', 'items[01].tag', 'val[0]', 'tax[1].amount'])(
    'requires explicit renaming of legacy item declarations such as %s',
    (name) => {
      const legacy: ExportedEngineState = {
        version: 1,
        values: { [`lines[0].${name}`]: 12.2 },
        errors: {},
      };
      const schema = { lines: { collection: { itemSchema: { [name]: { precision } } } } };
      expect(() => migrateLegacyDecimalState(legacy, schema)).toThrow(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
      const renamed = renamePath(legacy, `lines[0].${name}`, 'lines[0].amount');
      const migrated = migrateLegacyDecimalState(renamed, {
        lines: { collection: { itemSchema: { amount: { precision } } } },
      });
      expect(migrated.values).toEqual({ 'lines[0].amount': '12.2' });
      expect(legacy.values).toEqual({ [`lines[0].${name}`]: 12.2 });
    },
  );

  it('migrates values under a literal bracketed collection name from a 0.1.0 export', () => {
    const collection = 'ratesUSD.items';
    const legacy: ExportedEngineState = {
      version: 1,
      values: { 'rates[USD].items[0].price': 12.5, 'rates[USD].items[0].note': 'saved' },
      errors: {},
      rowKeys: { 'rates[USD].items': [{ key: 'rates[USD].items#1', index: 0 }] },
    };
    const schema = {
      [collection]: {
        collection: { itemSchema: { price: { precision, value: '0' }, note: { value: '' } } },
      },
    };
    const renamed = renamePath(legacy, 'rates[USD].items', collection);
    const migrated = migrateLegacyDecimalState(renamed, schema);
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.exportState()).toEqual({
      ...renamed,
      version: 2,
      order: { [collection]: ['rates[USD].items#1'] },
      presentContainers: ['ratesUSD', collection],
      values: { 'ratesUSD.items[0].price': '12.5', 'ratesUSD.items[0].note': 'saved' },
      rowKeys: { [collection]: [{ key: 'rates[USD].items#1', index: 0 }] },
    });
    expect(legacy.values['rates[USD].items[0].price']).toBe(12.5);
    engine.destroy();
  });

  it('moves a legacy collection before renaming its bracketed child fields', () => {
    const path = 'rates[USD].items[2].tax[v1].amount';
    const legacy: ExportedEngineState = {
      version: 1,
      values: { [path]: 1.25 },
      errors: { [path]: { code: ErrorCode.EvalTypeMismatch, path, message: 'Old value' } },
      rowKeys: { 'rates[USD].items': [{ key: 'stable', index: 2 }] },
    };
    const rows = renamePath(legacy, 'rates[USD].items', 'usd.items');
    const renamed = renamePath(rows, 'usd.items[2].tax[v1]', 'usd.items[2].tax');
    const migrated = migrateLegacyDecimalState(renamed, {
      'usd.items': { collection: { itemSchema: { 'tax.amount': { precision } } } },
    });
    expect(migrated.values).toEqual({ 'usd.items[2].tax.amount': '1.25' });
    expect(migrated.errors['usd.items[2].tax.amount']?.path).toBe('usd.items[2].tax.amount');
    expect(migrated.rowKeys).toEqual({ 'usd.items': [{ key: 'stable', index: 2 }] });
    expect(legacy.values[path]).toBe(1.25);
  });

  it('resolves dotted names in a nested template collection', () => {
    const name = 'tax.USD.nested1.fees';
    const fees = { collection: { itemSchema: { 'amount2.net': { precision, value: '0' } } } };
    const schema = { lines: { collection: { itemSchema: { [name]: fees } } } };
    const collection = `lines[0].${name}`;
    const path = `${collection}[0].amount2.net`;
    const engine = new WtEngine();
    engine.compile(schema);
    engine.appendItem('lines');
    engine.appendItem(collection, { 'amount2.net': '12.2' });
    const expected = engine.exportState();
    const legacy = { ...expected, values: { [path]: 12.2 } };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(migrated).toEqual(expected);
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.exportState()).toEqual(expected);
    engine.destroy();
  });

  it('preserves dotted template names, nested keys and error records during migration', () => {
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            'rates.USD.items': { collection: { itemSchema: { 'tax.v1.price': { precision } } } },
          },
        },
      },
    };
    const collection = 'groups[3].rates.USD.items';
    const path = collection + '[2].tax.v1.price';
    const legacy: ExportedEngineState = {
      version: 1,
      values: { [path]: 37.25 },
      errors: { [path]: { code: ErrorCode.EvalTypeMismatch, message: 'old' } },
      rowKeys: {
        groups: [{ key: 'parent', index: 3 }],
        [collection]: [{ key: 'saved', index: 2 }],
      },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(migrated).toEqual({ ...legacy, values: { [path]: '37.25' } });
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.exportState()).toEqual({
      ...migrated,
      version: 2,
      errors: {},
      order: { groups: ['parent'], [collection]: ['saved'] },
      presentContainers: [
        'groups',
        'groups[3].rates',
        'groups[3].rates.USD',
        collection,
        collection + '[2].tax',
        collection + '[2].tax.v1',
      ],
    });
    engine.destroy();
  });

  it('refreshes validation downstream of an empty AVG even though its value stays null', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      rate: { value: null },
      items: { collection: { itemSchema: { line: { rule: 'rate * 2' } } } },
      avgLine: { rule: 'AVG(items[*].line)' },
      check: {
        value: 1,
        validations: [{ rule: 'IS_NULL(avgLine) && 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
    });
    expect(validation.validateField('check').valid).toBe(false);
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'rate', payload: { precision } });
    expect(engine.exportState().values.avgLine).toBeNull();
    expect(validation.validateField('check').valid).toBe(true);
    engine.destroy();
  });

  it('tracks precision through a concrete reference before its row is materialized', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      globalRate: { value: null },
      groups: { collection: { itemSchema: { rate: { rule: 'globalRate' } } } },
      total: { rule: 'IF(false, groups[0].rate, 0.1 + 0.2)' },
      check: {
        value: 1,
        validations: [{ rule: 'IF(false, groups[0].rate, 0.1 + 0.2) == 0.3', message: 'Inexact' }],
      },
    });
    expect(engine.exportState().values.total).toBe(0.1 + 0.2);
    expect(validation.validateField('check').valid).toBe(false);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'globalRate',
      payload: { precision },
    });
    expect(engine.exportState().values.total).toBe('0.3');
    expect(validation.validateField('check').valid).toBe(true);
    engine.destroy();
  });

  it('promotes an empty template through an indexed sibling array', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            rates: { precision, rule: 'source' },
            line: { rule: 'IF(false, rates[0], 0)' },
          },
        },
      },
      source: { value: [0] },
      total: { rule: 'SUM(items[*].line) + 0.1 + 0.2' },
    });
    expect(engine.exportState().values.total).toBe('0.3');
    engine.appendItem('items');
    expect(engine.exportState().values.total).toBe('0.3');
    engine.destroy();
  });

  it('keeps ancestor indices Standard when a Decimal field is named index', () => {
    const engine = new WtEngine();
    const index = { precision, value: '1' };
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            index,
            items: {
              collection: {
                itemSchema: {
                  index,
                  lines: {
                    collection: {
                      itemSchema: { amount: { rule: '$parent.index + $parent2.index' } },
                    },
                  },
                },
              },
            },
          },
        },
      },
      total: { rule: 'SUM(groups[*].items[*].lines[*].amount) + 0.1 + 0.2' },
    });
    expect(engine.exportState().values.total).toBe(0.1 + 0.2);
    engine.appendItem('groups');
    engine.appendItem('groups[0].items');
    engine.appendItem('groups[0].items[0].lines');
    expect(engine.exportState().values.total).toBe(0.1 + 0.2);
    engine.destroy();
  });

  it('keeps the Decimal contract and validators on a sparse input patch through replay and import', () => {
    const schema = {
      items: {
        collection: {
          itemSchema: {
            price: {
              precision,
              value: '0',
              validations: [{ rule: 'price <= 100', message: 'Too expensive' }],
            },
            qty: { value: 2 },
            line: { rule: 'price * qty' },
          },
        },
      },
      total: { rule: 'SUM(items[*].line) + 0.1 + 0.2' },
    };
    const path = 'items[3].price';
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile(schema);
    const history = new EngineHistory(engine);
    history.attach();
    const patch = (value: string | number) =>
      engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { value } });
    expect(() => patch(150)).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(history.canUndo()).toBe(false);
    patch('150.00');
    const state = engine.exportState();
    expect(state.values).toEqual({
      [path]: '150',
      'items[3].qty': 2,
      'items[3].line': '300',
      total: '300.3',
    });
    expect(validation.getValidationStatus().ready).toBe(false);
    expect(history.undo()).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(true);
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(state);
    expect(validation.getValidationStatus().ready).toBe(false);
    const copy = new WtEngine();
    const copiedValidation = new WtValidation(copy);
    copy.compile(schema);
    copy.importState(state);
    expect(copy.exportState()).toEqual(state);
    expect(copiedValidation.getValidationStatus().ready).toBe(false);
    history.detach();
    copy.destroy();
    engine.destroy();
  });

  it('inherits nested scalar defaults and computed rules on metadata-only patches', () => {
    const engine = new WtEngine();
    const itemSchema = {
      price: { precision, value: '2.50' },
      line: { rule: 'price * $parent.qty' },
    };
    engine.compile({
      groups: {
        collection: { itemSchema: { qty: { value: 2 }, items: { collection: { itemSchema } } } },
      },
      total: { rule: 'SUM(groups[*].items[*].line) + 0.1 + 0.2' },
    });
    const row = 'groups[2].items[4]';
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: `${row}.line`,
      payload: { validations: [{ rule: 'true', message: 'Valid' }] },
    });
    expect(engine.exportState().values).toEqual({
      'groups[2].qty': 2,
      [`${row}.price`]: '2.5',
      [`${row}.line`]: '5',
      total: '5.3',
    });
    const key = engine.getCollectionRowKey('groups', 2);
    engine.dispatch({ type: CommandType.SetValue, path: 'groups[2].qty', payload: 4 });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[2].items[7].price',
      payload: { value: '1.50' },
    });
    expect(engine.getCollectionRowKey('groups', 2)).toBe(key);
    expect(engine.exportState().values.total).toBe('16.3');
    engine.destroy();
  });

  it('preserves declared dotted names while filtering undeclared wildcard rows', () => {
    const schema = {
      'rates.USD.amount': { precision },
      'meta.v1.note': { value: '' },
      'meta.v1.rows': { collection: { itemSchema: {} } },
      items: { collection: { itemSchema: { price: { precision } } } },
    };
    const legacy: ExportedEngineState = {
      version: 1,
      values: {
        'rates.USD.amount': 12.5,
        'meta.v1.note': 'keep',
        'items[*].price': 'not-a-number',
      },
      errors: { 'meta.v1.note': { code: ErrorCode.EvalTypeMismatch, message: 'Legacy error' } },
      rowKeys: { 'meta.v1.rows': [{ index: 0, key: 'saved' }] },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(migrated).toEqual({
      ...legacy,
      values: { 'rates.USD.amount': '12.5', 'meta.v1.note': 'keep' },
    });
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.exportState().values).toEqual(migrated.values);
    expect(engine.getCollectionRows('items')).toEqual([]);
    engine.destroy();
  });

  it('drops wildcard and noncanonical legacy row tokens before import without mutating the source', () => {
    const schema = { items: { collection: { itemSchema: { amount: { precision } } } } };
    const values = {
      '[0].price': 4,
      'groups[0].[1].price': 5,
      'groups[0]..items[1].price': 6,
      'groups[0].items[1]..price': 7,
      'groups[0].items[1].price.': 8,
      '.groups[0].items[1].price': 9,
      'items[*].amount': 'ignore',
      'items[01].amount': 'skip',
      'items[1].amount': 2,
    };
    const legacy: ExportedEngineState = {
      version: 1,
      values,
      errors: {
        'items[*].total': { code: ErrorCode.EvalTypeMismatch, message: 'Legacy error' },
        'items[02].total': { code: ErrorCode.EvalTypeMismatch, message: 'Legacy error' },
      },
      rowKeys: {
        items: [{ key: 'saved', index: 1 }],
        'items[*].charges': [{ key: 'invalid', index: 0 }],
      },
    };
    const before = structuredClone(legacy);
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(legacy).toEqual(before);
    expect(migrated.values).toEqual({ 'items[1].amount': '2' });
    expect(migrated.errors).toEqual({});
    expect(migrated.rowKeys).toEqual({ items: [{ key: 'saved', index: 1 }] });
    const engine = new WtEngine();
    engine.compile(schema);
    // The concrete Decimal still requires a string even when stray row tokens are ignored.
    expect(() => engine.importState(legacy)).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    engine.importState(migrated);
    expect(engine.exportState()).toEqual({
      ...migrated,
      version: 2,
      order: { items: ['saved'] },
      presentContainers: ['items'],
    });
    engine.destroy();
  });

  it('promotes empty aggregates through the computed column and its sibling dependencies', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            price: { precision, value: '0' },
            qty: { value: 1 },
            lineTotal: { rule: 'price * qty' },
          },
        },
      },
      total: { rule: 'SUM(items[*].lineTotal) + 0.1 + 0.2' },
      equal: { rule: 'total == 0.3' },
    });
    const check = () => expect(engine.exportState().values).toMatchObject({ total: '0.3', equal: true });
    check();
    engine.appendItem('items');
    check();
    engine.removeItem('items', 0);
    check();
  });
});
