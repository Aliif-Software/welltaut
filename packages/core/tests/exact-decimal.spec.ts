import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  canonicalDecimal,
  applyMigrations,
  type AuthoringSchema,
  type ExportedEngineState,
  SchemaTransform,
  CommandType,
  EngineLimit,
  ErrorCode,
  FunctionName,
  lintSchema,
  SchemaLintCode,
  HiddenValueBehavior,
  migrateLegacyDecimalState,
  renamePath,
  normalizeNumericText,
  parseNumericDraft,
  PrecisionMode,
  WtEngine,
  FunctionRegistry,
  ArityKind,
  WtValidation,
  roundFixed,
  EngineHistory,
} from '../src';
import { roundDefinition } from '../src/core/builtins';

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
    expect(() => engine.importState(legacy)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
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
    const check = () =>
      expect(engine.exportState().values).toMatchObject({ total: '0.3', equal: true });
    check();
    engine.appendItem('items');
    check();
    engine.removeItem('items', 0);
    check();
  });

  it('refreshes calculations, visibility and validation on precision changes without rows', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const expression = 'SUM(items[*].line) + 0.1 + 0.2';
    engine.compile({
      rate: { value: 0 },
      items: { collection: { itemSchema: { line: { rule: 'rate * 2' } } } },
      total: { rule: expression },
      equal: { rule: 'total == 0.3' },
      note: {
        value: 'text',
        visibility: { rule: `${expression} == 0.3`, onHide: HiddenValueBehavior.Preserve },
      },
      check: { value: 1, validations: [{ rule: `${expression} == 0.3`, message: 'Inexact' }] },
    });
    const check = (exact: boolean) => {
      expect(engine.exportState().values).toMatchObject({
        total: exact ? '0.3' : 0.1 + 0.2,
        equal: exact,
      });
      expect(engine.isFieldVisible('note')).toBe(exact);
      expect(validation.validateField('check').valid).toBe(exact);
    };
    check(false);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rate',
      payload: { precision, value: '0' },
    });
    check(true);
    engine.appendItem('items');
    check(true);
    engine.removeItem('items', 0);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rate',
      payload: { precision: PrecisionMode.Standard, value: 0 },
    });
    check(false);
  });

  it('refreshes an empty column when another collection gains or loses a Decimal row', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const expression = 'SUM(items[*].line) + 0.1 + 0.2';
    engine.compile({
      groups: {
        collection: {
          itemSchema: { fees: { collection: { itemSchema: { rate: { value: 0 } } } } },
        },
      },
      'groups[0].fees': { collection: { itemSchema: { rate: { precision, value: '0' } } } },
      items: { collection: { itemSchema: { line: { rule: 'SUM(groups[*].fees[*].rate)' } } } },
      total: { rule: expression },
      note: {
        visibility: { rule: `${expression} == 0.3`, onHide: HiddenValueBehavior.Preserve },
      },
      check: { validations: [{ rule: `${expression} == 0.3`, message: 'Inexact' }] },
    });
    const check = (exact: boolean) => {
      expect(engine.exportState().values.total).toBe(exact ? '0.3' : 0.1 + 0.2);
      expect(engine.isFieldVisible('note')).toBe(exact);
      expect(validation.validateField('check').valid).toBe(exact);
    };
    check(false);
    engine.appendItem('groups[0].fees');
    check(true);
    const saved = engine.exportState();
    engine.removeItem('groups[0].fees', 0);
    check(false);
    engine.importState(saved);
    check(true);
    engine.destroy();
  });

  it('restores precision after deleting the last patched row used by an empty template', () => {
    const engine = new WtEngine();
    engine.compile({
      rates: { collection: { itemSchema: { amount: { value: 0 } } } },
      items: { collection: { itemSchema: { line: { rule: 'SUM(rates[*].amount)' } } } },
      total: { rule: 'SUM(items[*].line) + 0.1 + 0.2' },
    });
    const history = new EngineHistory(engine);
    history.attach();
    engine.appendItem('rates');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rates[0].amount',
      payload: { precision, value: '0' },
    });
    expect(engine.exportState().values.total).toBe('0.3');
    engine.removeItem('rates', 0);
    expect(engine.exportState().values.total).toBe(0.1 + 0.2);
    history.undo();
    expect(engine.exportState().values.total).toBe('0.3');
    history.redo();
    expect(engine.exportState().values.total).toBe(0.1 + 0.2);
    engine.destroy();
  });

  it('refreshes a validation-only wildcard just when its precision changes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      rate: { value: '0' },
      other: { value: '0' },
      items: { collection: { itemSchema: { line: { rule: 'rate * 2' } } } },
      check: {
        value: 1,
        validations: [
          {
            rule: 'SUM(items[*].line) + 0.1 + 0.2 == 0.3',
            message: 'Inexact',
          },
        ],
      },
    });
    expect(validation.validateField('check').valid).toBe(false);
    const before = validation.getValidationStatusRevision();
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'other', payload: { precision } });
    expect(validation.getValidationStatusRevision()).toBe(before);
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'rate', payload: { precision } });
    expect(validation.getValidationStatusRevision()).toBeGreaterThan(before);
    expect(validation.validateField('check').valid).toBe(true);
    engine.destroy();
  });

  it('refreshes validation when removing a patched concrete row referenced directly', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      items: { collection: { itemSchema: { rate: {} } } },
      groups: {
        collection: {
          itemSchema: { items: { collection: { itemSchema: { rate: {} } } } },
        },
      },
      alwaysNull: { rule: 'IF(false, items[0].rate, null)' },
      nestedNull: { rule: 'IF(false, groups[0].items[0].rate, null)' },
      check: {
        value: 0,
        validations: [{ rule: 'COALESCE(alwaysNull, 0) + 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
      directCheck: {
        value: 0,
        validations: [
          { rule: 'IF(false, items[0].rate, 0) + 0.1 + 0.2 == 0.3', message: 'Inexact' },
        ],
      },
      nestedCheck: {
        value: 0,
        validations: [{ rule: 'COALESCE(nestedNull, 0) + 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
    });

    engine.appendItem('items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].rate',
      payload: { precision },
    });
    engine.appendItem('groups');
    engine.appendItem('groups[0].items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].items[0].rate',
      payload: { precision },
    });
    expect(validation.validateField('check').valid).toBe(true);
    expect(validation.validateField('directCheck').valid).toBe(true);
    expect(validation.validateField('nestedCheck').valid).toBe(true);

    const revBeforeItemRemove = validation.getValidationStatusRevision();
    engine.removeItem('items', 0);
    expect(validation.getValidationStatusRevision()).toBeGreaterThan(revBeforeItemRemove);
    expect(validation.validateField('check').valid).toBe(false);
    expect(validation.validateField('directCheck').valid).toBe(false);

    const revBeforeGroupRemove = validation.getValidationStatusRevision();
    engine.removeItem('groups', 0);
    expect(validation.getValidationStatusRevision()).toBeGreaterThan(revBeforeGroupRemove);
    expect(validation.validateField('nestedCheck').valid).toBe(false);
    engine.destroy();
  });

  it('refreshes an empty partial wildcard when a patched parent rule inherits Decimal', () => {
    const engine = new WtEngine();
    engine.compile({
      exact: { precision, value: '0' },
      groups: {
        collection: {
          itemSchema: {
            rate: { value: 0 },
            items: { collection: { itemSchema: { line: { rule: '$parent.rate * 2' } } } },
          },
        },
      },
      first: { rule: 'SUM(groups[0].items[*].line) + 0.1 + 0.2' },
      second: { rule: 'SUM(groups[1].items[*].line) + 0.1 + 0.2' },
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[1].items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].rate',
      payload: { rule: 'exact * 2' },
    });
    expect(engine.exportState().values).toMatchObject({ first: '0.3', second: 0.1 + 0.2 });
  });

  it('follows nested template scopes, parent and root dependencies and Standard opt-outs', () => {
    const engine = new WtEngine();
    engine.compile({
      rate: { value: '0', precision },
      groups: {
        collection: {
          itemSchema: {
            base: { value: '0', precision },
            children: {
              collection: {
                itemSchema: {
                  local: { rule: '$parent.base * 2' },
                  entries: { collection: { itemSchema: { cost: { rule: '$parent2.base * 2' } } } },
                  fromRoot: { rule: 'rate + 1' },
                  optOut: { rule: 'local', precision: PrecisionMode.Standard },
                },
              },
            },
            subtotal: { rule: 'SUM(children[*].local)' },
          },
        },
      },
      all: { rule: 'SUM(groups[*].subtotal) + 0.1 + 0.2' },
      rootTotal: { rule: 'SUM(groups[*].children[*].fromRoot)' },
      nestedTotal: { rule: 'SUM(groups[*].children[*].entries[*].cost) + 0.1 + 0.2' },
      standard: { rule: 'SUM(groups[*].children[*].optOut)' },
      first: { rule: 'SUM(groups[0].children[*].local) + 0.1 + 0.2' },
    });
    expect(engine.exportState().values).toMatchObject({
      all: '0.3',
      rootTotal: '0',
      standard: 0,
      first: '0.3',
      nestedTotal: '0.3',
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[1].children');
    expect(engine.exportState().values.first).toBe('0.3');
  });

  it('distinguishes invalid syntax and oversized coefficients while allowing leading zeros', () => {
    const limits = { maxInputDigits: 2, maxScale: 1 };
    expect(() =>
      canonicalDecimal('not-a-valid-decimal-string-at-all-exceeding-limit', limits),
    ).toThrow(expect.objectContaining({ code: ErrorCode.EvalTypeMismatch }));
    expect(() => canonicalDecimal('9'.repeat(500), limits)).toThrow(
      expect.objectContaining({ code: ErrorCode.EvalNumericOverflow }),
    );
    expect(canonicalDecimal('000000000000001', limits)).toBe('1');
  });

  it('upgrades the complete 0.1.0 invoice with sparse nested keys and canonical amounts', async () => {
    const { legacy, schema, expectedValues, expectedV2 } = JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../apps/shared/legacy-invoice-state.fixture.json'),
        'utf8',
      ),
    ) as {
      legacy: ExportedEngineState;
      schema: AuthoringSchema;
      expectedValues: ExportedEngineState['values'];
      expectedV2: Pick<
        Extract<ExportedEngineState, { version: 2 }>,
        'version' | 'order' | 'presentContainers'
      >;
    };
    const options = { defaultPrecision: precision };
    const { coreSchema, schemaVersion } = new SchemaTransform().transform(schema);
    const { state } = applyMigrations(legacy, coreSchema, schemaVersion, [
      {
        from: '2.0',
        to: schemaVersion,
        migrate: (saved, target) => migrateLegacyDecimalState(saved, target, options),
      },
    ]);
    const engine = new WtEngine(options);
    const validation = new WtValidation(engine);
    engine.compile(schema);
    engine.importState(state);
    expect(engine.exportState()).toEqual({
      ...legacy,
      ...expectedV2,
      schemaVersion,
      values: expectedValues,
    });
    expect(engine.exportState().values.total).toBe('1878.85');
    expect((await validation.getValidationSummary()).ready).toBe(true);
    expect(legacy.values['items[0].unitPrice']).toBe(125.55);
    engine.destroy();
  });

  it('ignores legacy values omitted from the nearest nested template', () => {
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  amount: { precision },
                  extras: { collection: { itemSchema: { amount: { precision } } } },
                },
              },
            },
          },
        },
      },
      'groups[7].items': { collection: { itemSchema: { kept: { precision } } } },
    };
    const legacy = {
      version: 1 as const,
      errors: {},
      values: {
        'groups[7].items[2].amount': 'retired',
        'groups[7].items[2].extras[4].amount': 'retired',
        'groups[7].items[2].kept': 12.5,
        'groups[8].items[0].amount': 2.5,
      },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(migrated.values).toEqual({
      ...legacy.values,
      'groups[7].items[2].kept': '12.5',
      'groups[8].items[0].amount': '2.5',
    });
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.exportState().values).toEqual({
      'groups[7].items[2].kept': '12.5',
      'groups[8].items[0].amount': '2.5',
    });
  });

  it('skips a concrete nested Decimal template with no remaining parent collection', () => {
    const schema = {
      groups: { collection: { itemSchema: { name: {} } } },
      'groups[0].removed[1].fees': { collection: { itemSchema: { amount: { precision } } } },
      'groups[0].removed[1].empty': { collection: { itemSchema: {} } },
    };
    const legacy = {
      version: 1 as const,
      values: { 'groups[0].removed[1].fees[0].amount': 'retired' },
      rowKeys: { 'groups[0].removed[1].empty': [{ index: 0, key: 'removed-key' }] },
      errors: {},
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(migrated).toEqual(legacy);
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.getCollectionRows('groups[0].removed[1].fees')).toEqual([]);
    expect(engine.getCollectionRows('groups[0].removed[1].empty')).toEqual([]);
    expect(engine.exportState().values).toEqual({});
  });

  it('migrates explicitly declared indexed inputs even without a collection template', () => {
    const schema = { 'items[1].price': { precision } };
    const legacy = {
      version: 1 as const,
      values: { 'items[1].price': 7.25 },
      errors: {},
      rowKeys: {},
    };
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrateLegacyDecimalState(legacy, schema));
    expect(engine.exportState().values).toEqual({ 'items[1].price': '7.25' });
    expect(engine.getCollectionRows('items')).toEqual([]);
    engine.destroy();
  });

  it('keeps terminating quotients exact beyond the configured division scale', () => {
    const engine = new WtEngine({ decimal: { divisionScale: 2 } });
    engine.compile({
      added: { precision, rule: '1.2345 + 3 / 3' },
      multiplied: { precision, rule: '0.0025 * (1 / 2)' },
      converted: { precision, rule: '1e-36 + 3 / 3' },
      smallAverage: { precision, rule: 'AVG(1e-36, 1e-36)' },
      repeating: { precision, rule: '1 / 3' },
      cancelled: { precision, rule: '(1 / 3) * (3 / 2)' },
    });
    expect(engine.getBlackboard().get('added')).toMatchObject({ value: '2.2345' });
    expect(engine.getBlackboard().get('multiplied')).toMatchObject({ value: '0.00125' });
    expect(engine.getBlackboard().get('converted')).toMatchObject({
      value: '1.' + '0'.repeat(35) + '1',
    });
    expect(engine.getBlackboard().get('smallAverage')).toMatchObject({
      value: '0.' + '0'.repeat(35) + '1',
    });
    expect(engine.getBlackboard().get('repeating')).toMatchObject({ value: '0.33' });
    expect(engine.getBlackboard().get('cancelled')).toMatchObject({ value: '0.5' });
  });

  it('gives integer-returning builtins the intermediate result bound', () => {
    const engine = new WtEngine({ decimal: { maxInputDigits: 4 } });
    engine.compile({ difference: { precision, rule: "DATE_DIFF('2026-01-01', '1990-01-01')" } });
    expect(engine.getBlackboard().get('difference')).toMatchObject({ value: '13149' });

    const bounded = new WtEngine({ decimal: { maxInputDigits: 2, maxIntermediateDigits: 2 } });
    bounded.compile({
      text: { value: 'x'.repeat(100) },
      values: { value: Array.from({ length: 100 }, () => 1) },
      length: { precision, rule: 'LEN(text)' },
      count: { precision, rule: 'COUNT(values)' },
      selected: { precision, rule: 'COUNT_IF(values, true)' },
      dependent: { precision, rule: 'length + 1' },
    });
    for (const path of ['length', 'count', 'selected', 'dependent']) {
      expect(bounded.getBlackboard().get(path)).toMatchObject({
        error: { code: ErrorCode.EvalNumericOverflow },
      });
    }
  });

  it('retains bounded AVG headroom until rounding with zero fractional scale', () => {
    const engine = new WtEngine({
      decimal: { maxInputDigits: 4, maxIntermediateDigits: 4, maxScale: 0 },
    });
    engine.compile({
      halfUp: { precision, rule: "ROUND(AVG(9999, 9998), 0, 'half-up')" },
      halfEven: { precision, rule: "ROUND(AVG(9999, 9998), 0, 'half-even')" },
      mixedSign: { precision, rule: 'AVG(9999, -9998)' },
    });
    expect(engine.getBlackboard().get('halfUp')).toMatchObject({ value: '9999' });
    expect(engine.getBlackboard().get('halfEven')).toMatchObject({ value: '9998' });
    expect(engine.getBlackboard().get('mixedSign')).toMatchObject({ value: '1' });
  });

  it('keeps AVG headroom through materialization, ROUND, and SQRT at positive scales', () => {
    const engine = new WtEngine({
      decimal: { maxInputDigits: 4, maxIntermediateDigits: 4, maxScale: 1, divisionScale: 1 },
    });
    engine.compile({
      rows: { collection: { itemSchema: { amount: { precision } } } },
      average: { rule: 'AVG(rows[*].amount)' },
      rounded: { rule: 'ROUND(AVG(rows[*].amount), 1)' },
      squareRoot: { rule: 'SQRT(AVG(rows[*].amount))' },
      rootRounded: { rule: 'ROUND(SQRT(AVG(rows[*].amount)), 1)' },
    });
    engine.batch((dispatch) => {
      for (let index = 0; index < 101; index += 1) {
        dispatch({
          type: CommandType.AppendItem,
          path: 'rows',
          payload: { amount: index === 100 ? '999.7' : '999.9' },
        });
      }
    });
    const board = engine.getBlackboard();
    expect(board.get('average')).toMatchObject({ value: '999.9' });
    expect(board.get('rounded')).toMatchObject({ value: '999.9' });
    expect(board.get('squareRoot')).toMatchObject({ value: '31.6' });
    expect(board.get('rootRounded')).toMatchObject({ value: '31.6' });
  });

  it('keeps computed text overrides as text when the stored result is null', () => {
    const engine = new WtEngine({ defaultPrecision: precision });
    const validation = new WtValidation(engine);
    engine.compile({
      total: { precision, value: '50' },
      badge: {
        rule: "IF(total > 100, 'VIP', null)",
        validations: [{ rule: "LEN(value) == 3 && value == 'VIP'", message: 'Invalid badge' }],
      },
    });
    expect(engine.getBlackboard().get('badge')).toMatchObject({ value: null });
    expect(validation.validateFieldValue('badge', 'VIP').valid).toBe(true);
    expect(validation.validateFieldValue('badge', 'OTHER').valid).toBe(false);
  });

  it('types validation overrides when the stored decimal result is absent, errored or an array', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const validations = [{ rule: 'value < 20', message: 'Outside bounds' }];
    engine.compile({
      input: { precision, value: '1' },
      nullable: { precision, rule: 'IF(true, null, input)', validations },
      errored: { rule: 'input / 0', validations },
      rows: { collection: { itemSchema: { amount: { precision } } } },
      array: {
        rule: 'rows[*].amount',
        validations: [{ rule: 'SUM(value) < 20', message: 'Outside bounds' }],
      },
    });
    engine.appendItem('rows', { amount: '4' });
    expect(validation.validateFieldValue('nullable', '10').valid).toBe(true);
    expect(validation.validateFieldValue('errored', '10').valid).toBe(true);
    expect(validation.validateFieldValue('array', ['10']).valid).toBe(true);
  });

  it('does not fuse a custom SQRT registered by the caller', () => {
    const registry = new FunctionRegistry();
    registry.register(roundDefinition);
    registry.registerFunction(FunctionName.Sqrt, { kind: ArityKind.Exact, count: 1 }, () => 7);
    const engine = new WtEngine({ registry });
    engine.compile({ result: { precision, rule: 'ROUND(SQRT(4), 0)' } });
    expect(engine.getBlackboard().get('result')).toMatchObject({ value: '7' });
  });

  it('preserves computed decimal types when a recompile fails and clears tags when a rule is removed', () => {
    const engine = new WtEngine();
    const schema = {
      input: { precision, value: '2' },
      delta: { precision, value: '4' },
      subtotal: { rule: 'input + 1' },
      total: { rule: 'subtotal + delta' },
    };
    engine.compile(schema);
    expect(() => engine.compile({ cycle: { rule: 'cycle + 1' } })).toThrow();
    engine.dispatch({ type: CommandType.SetValue, path: 'delta', payload: '5' });
    expect(engine.getBlackboard().get('total')).toMatchObject({ value: '8' });

    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'subtotal',
      payload: { rule: undefined, precision: PrecisionMode.Standard },
    });
    const fresh = new WtEngine();
    fresh.compile({ ...schema, subtotal: { value: '3', precision: PrecisionMode.Standard } });
    fresh.importState(engine.exportState());
    expect(engine.getBlackboard().get('total')).toEqual(fresh.getBlackboard().get('total'));
    expect(engine.getBlackboard().get('total')).toMatchObject({
      error: { code: ErrorCode.EvalTypeMismatch },
    });
  });

  it('rounds square roots once, preserves operand errors, and accepts negative scales', () => {
    const engine = new WtEngine({ decimal: { maxScale: 3, divisionScale: 2 } });
    engine.compile({
      empty: { value: null, precision },
      order: { rule: "ROUND(empty / 3, 2, 'bad')" },
      root: { rule: 'ROUND(SQRT(1.552), 1)', precision },
      impact: { rule: 'ROUND(SQRT(22500), -2)', precision },
      negativeScale: { rule: 'ROUND(1234, -3)', precision },
      invalidScale: { rule: 'ROUND(1234, 4)', precision },
    });
    const board = engine.getBlackboard();
    expect(board.get('order')).toMatchObject({ error: { code: ErrorCode.EvalNullOperand } });
    expect(board.get('root')).toMatchObject({ value: '1.2' });
    expect(board.get('impact')).toMatchObject({ value: '200' });
    expect(board.get('negativeScale')).toMatchObject({ value: '1000' });
    expect(board.get('invalidScale')).toMatchObject({
      error: { code: ErrorCode.EvalInvalidArgument },
    });

    const wider = new WtEngine();
    wider.compile({ power: { rule: 'POWER(0.1, -40)', precision } });
    expect(wider.getBlackboard().get('power')).toMatchObject({ value: '1' + '0'.repeat(40) });
  });

  it('keeps positive fractional powers exact until rounding or cancellation', () => {
    const engine = new WtEngine({ defaultPrecision: precision });
    const exponent = EngineLimit.MaxDecimalScale + 1;
    const power = FunctionName.Power;
    const round = FunctionName.Round;
    engine.compile({
      half: { rule: `${round}(${power}(0.5, ${exponent}), 2)` },
      tenth: { rule: `${round}(${power}(0.1, ${exponent}), 2)` },
      reciprocal: { rule: `${round}(${power}(2, -${exponent}), 2)` },
      cancelled: { rule: `${power}(0.1, ${exponent}) * ${power}(10, ${exponent})` },
    });
    const board = engine.getBlackboard();
    for (const path of ['half', 'tenth', 'reciprocal']) {
      expect(board.get(path)).toMatchObject({ value: '0' });
    }
    expect(board.get('cancelled')).toMatchObject({ value: '1' });
  });

  it('bounds the reduced power numerator and denominator while preserving signs', () => {
    const engine = new WtEngine({
      defaultPrecision: precision,
      decimal: { maxInputDigits: 2, maxIntermediateDigits: 2, maxScale: 2, divisionScale: 0 },
    });
    const power = FunctionName.Power;
    const round = FunctionName.Round;
    engine.compile({
      negative: { rule: `${round}(${power}(-0.5, 3), 2)` },
      reduced: { rule: `${power}(0.5, 9) * 8 * 8 * 8` },
      atLimit: { rule: `${round}(${power}(0.1, 5), 2)` },
      denominator: { rule: `${round}(${power}(0.1, 6), 2)` },
      numerator: { rule: `${power}(9.9, 4) / ${power}(9.9, 4)` },
    });
    const board = engine.getBlackboard();
    expect(board.get('negative')).toMatchObject({ value: '-0.13' });
    expect(board.get('reduced')).toMatchObject({ value: '1' });
    expect(board.get('atLimit')).toMatchObject({ value: '0' });
    for (const path of ['denominator', 'numerator']) {
      expect(board.get(path)).toMatchObject({ error: { code: ErrorCode.EvalNumericOverflow } });
    }
  });

  it('applies input limits to validation overrides and keeps the type of computed decimal values', () => {
    const engine = new WtEngine({ decimal: { maxInputDigits: 6 } });
    const validation = new WtValidation(engine);
    const validations = [{ rule: 'value < 20', message: 'Too many' }];
    engine.compile({
      input: { precision, value: '1', validations },
      computed: { rule: 'input + 1', validations },
    });
    expect(validation.validateFieldValue('input', 10).valid).toBe(false);
    expect(validation.validateFieldValue('input', '1234567').valid).toBe(false);
    expect(validation.validateFieldValue('input', '10.00').valid).toBe(true);
    expect(validation.validateFieldValue('computed', '10').valid).toBe(true);
    expect(roundFixed('0.' + '0'.repeat(999) + '1', 2)).toBe('0.00');
  });

  it('retains literals, aggregates and products through comparisons', () => {
    const engine = new WtEngine({ decimal: { divisionScale: 2 } });
    engine.compile({
      estate: { precision, value: '900000000' },
      requested: { precision, value: '400000000' },
      consentRequired: { rule: 'requested * 3 > estate' },
      mean: { precision, rule: `${FunctionName.Avg}(600000000, 600000000)` },
      distinct: { precision, rule: '100000000000000000001 != 100000000000000000000' },
      recovered: { precision, rule: '1e30 + 1e-18 - 1e30' },
      remainder: { precision, rule: `${FunctionName.Mod}(0.3, 0.1)` },
      directlyRounded: { precision, rule: `${FunctionName.Round}(1249 / 1000, 1)` },
      text: { value: '100' },
      badOperand: { precision, rule: 'text + 2' },
      goodOperand: { precision, rule: `${FunctionName.Decimal}(text) + 2` },
      escapedToText: { precision, rule: `${FunctionName.Text}(requested)` },
      concatenated: { rule: `${FunctionName.Concat}(escapedToText, ' units')` },
      oversizedPower: { precision, rule: `${FunctionName.Power}(9, 999999)` },
      oversizedLiteral: { precision, rule: '1e50000 + 1e-50000' },
    });
    const board = engine.getBlackboard();
    expect(board.get('consentRequired')).toMatchObject({ value: true });
    expect(board.get('mean')).toMatchObject({ value: '600000000' });
    expect(board.get('distinct')).toMatchObject({ value: true });
    expect(board.get('recovered')).toMatchObject({ value: '0.000000000000000001' });
    expect(board.get('remainder')).toMatchObject({ value: '0' });
    expect(board.get('directlyRounded')).toMatchObject({ value: '1.2' });
    expect(board.get('badOperand')).toMatchObject({ error: { code: ErrorCode.EvalTypeMismatch } });
    expect(board.get('goodOperand')).toMatchObject({ value: '102' });
    expect(board.get('concatenated')).toMatchObject({ value: '400000000 units' });
    expect(board.get('oversizedPower')).toMatchObject({
      error: { code: ErrorCode.EvalNumericOverflow },
    });
    expect(board.get('oversizedLiteral')).toMatchObject({
      error: { code: ErrorCode.EvalNumericOverflow },
    });
  });

  it('reports use of the default division scale in explicitly decimal rules', () => {
    const lint = lintSchema({
      unrounded: { precision, rule: '1 / 3' },
      rounded: { precision, rule: `${FunctionName.Round}(1 / 3, 2)` },
      mean: { precision, rule: `${FunctionName.Avg}(1, 3)` },
      standard: { precision: PrecisionMode.Standard, rule: '1 / 3' },
    });
    expect(
      lint.issues
        .filter((issue) => issue.code === SchemaLintCode.UnroundedDecimalDivision)
        .map((issue) => issue.path),
    ).toEqual(['unrounded', 'mean']);
  });

  it('rounds exact quotients only at explicit rounding or the output boundary', () => {
    const engine = new WtEngine({ decimal: { divisionScale: 2 } });
    engine.compile({
      floor: { precision, rule: `${FunctionName.Floor}(999 / 1000)` },
      ceil: { precision, rule: `${FunctionName.Ceil}(1 / 1000)` },
      mean: { precision, rule: `${FunctionName.Round}(${FunctionName.Avg}(1.24, 1.25), 1)` },
      nested: {
        precision,
        rule: `${FunctionName.Round}(${FunctionName.If}(true, 1249 / 1000, 0) + 0, 1)`,
      },
      comparison: { precision, rule: '999 / 1000 < 1' },
      total: { precision, rule: '(1 / 3) + (1 / 3) + (1 / 3)' },
    });
    const board = engine.getBlackboard();
    expect(board.get('floor')).toMatchObject({ value: '0' });
    expect(board.get('ceil')).toMatchObject({ value: '1' });
    expect(board.get('mean')).toMatchObject({ value: '1.2' });
    expect(board.get('nested')).toMatchObject({ value: '1.2' });
    expect(board.get('comparison')).toMatchObject({ value: true });
    expect(board.get('total')).toMatchObject({ value: '1' });
  });

  it('averages and cancels large terms without depending on row order', () => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: '9'.repeat(64), precision },
      square: { rule: 'input * input' },
      average: { rule: `${FunctionName.Avg}(square, square)` },
      forward: { rule: `${FunctionName.Sum}(square, square, -square)` },
      reversed: { rule: `${FunctionName.Sum}(square, -square, square)` },
      tooLarge: { rule: `${FunctionName.Sum}(square, square)` },
      items: { collection: { itemSchema: { amount: { precision } } } },
      filtered: { rule: `${FunctionName.SumIf}(items[*].amount, $item != 0)` },
    });
    const board = engine.getBlackboard();
    const exact = (BigInt('9'.repeat(64)) ** 2n).toString();
    for (const path of ['average', 'forward', 'reversed']) {
      expect(board.get(path)).toMatchObject({ value: exact });
    }
    expect(board.get('tooLarge')).toMatchObject({ error: { code: ErrorCode.EvalNumericOverflow } });

    engine.batch((dispatch) => {
      for (const amount of [exact, exact, '-' + exact]) {
        // Declare large terms as computed row amounts, since writable decimals have a smaller input limit.
        dispatch({ type: CommandType.AppendItem, path: 'items', payload: { amount: '1' } });
        const index = engine.getCollectionRows('items').length - 1;
        dispatch({
          type: CommandType.PatchMetadata,
          path: `items[${index}].amount`,
          payload: { rule: amount.startsWith('-') ? '-square' : 'square' },
        });
      }
    });
    expect(board.get('filtered')).toMatchObject({ value: exact });
  });

  it('keeps unary arithmetic and membership in the exact type domain', () => {
    const engine = new WtEngine();
    engine.compile({
      qty: { value: 2, precision: PrecisionMode.Standard },
      balance: { value: '2', precision },
      unary: { rule: '-qty', precision },
      binary: { rule: '0 - qty', precision },
      items: { collection: { itemSchema: { amount: { precision } } } },
      hasDecimal: { rule: `${FunctionName.Contains}(items[*].amount, balance)` },
      hasText: { rule: `${FunctionName.Contains}(items[*].amount, '2')` },
      count: { rule: `${FunctionName.Count}(items[*].amount)`, precision },
    });
    engine.appendItem('items', { amount: '2.00' });
    const board = engine.getBlackboard();
    expect(board.get('unary')).toMatchObject({ value: '-2' });
    expect(board.get('binary')).toMatchObject({ value: '-2' });
    expect(board.get('hasDecimal')).toMatchObject({ value: true });
    expect(board.get('hasText')).toMatchObject({ value: false });
    expect(board.get('count')).toMatchObject({ value: '1' });
  });

  it('compares an exact threshold and preserves equivalent split valuations', () => {
    const engine = new WtEngine();
    engine.compile({
      balance: { precision, value: '85' },
      price: { precision, value: '1.001' },
      threshold: { rule: 'price * 85' },
      eligible: { rule: 'balance >= threshold' },
      rows: { collection: { itemSchema: { amount: { precision } } } },
      valuation: { rule: `${FunctionName.Sum}(rows[*].amount)` },
    });
    engine.batch((dispatch) => {
      for (let i = 0; i < 20; i++) {
        dispatch({ type: CommandType.AppendItem, path: 'rows', payload: { amount: '0.49' } });
      }
    });
    expect(engine.getBlackboard().get('threshold')).toMatchObject({ value: '85.085' });
    expect(engine.getBlackboard().get('eligible')).toMatchObject({ value: false });
    expect(engine.getBlackboard().get('valuation')).toMatchObject({ value: '9.8' });
  });

  it.each([0, 2, 3])(
    'uses portable estate formulas above the legacy ceiling at scale %d',
    (scale) => {
      const engine = new WtEngine();
      engine.compile({
        assets: { collection: { itemSchema: { amount: { precision } } } },
        digits: { value: scale, precision: PrecisionMode.Standard },
        debt: { value: '0.12', precision },
        requested: { value: '8000000000000.01', precision },
        gross: { rule: `${FunctionName.Sum}(assets[*].amount)` },
        net: { rule: `${FunctionName.Round}(gross - debt, digits)` },
        consentRequired: { rule: 'net > 0 && requested * 3 > net' },
      });
      for (let i = 0; i < 3; i++) engine.appendItem('assets', { amount: '8000000000000' });
      expect(engine.getBlackboard().get('gross')).toMatchObject({ value: '24000000000000' });
      expect(engine.getBlackboard().get('net')).toMatchObject({
        value: scale === 0 ? '24000000000000' : '23999999999999.88',
      });
      expect(engine.getBlackboard().get('consentRequired')).toMatchObject({ value: true });
    },
  );

  it('normalizes writes before history comparison and rejects invalid batches atomically', () => {
    const engine = new WtEngine();
    engine.compile({ cash: { precision, value: '100.00' }, note: { value: 'original' } });
    const history = new EngineHistory(engine);
    const before = engine.exportState();
    const noOp = engine.dispatch({ type: CommandType.SetValue, path: 'cash', payload: '100.000' });
    expect(noOp.changes).toEqual({});
    expect(history.canUndo()).toBe(false);
    expect(() =>
      engine.execute([
        { type: CommandType.SetValue, path: 'note', payload: 'edited' },
        { type: CommandType.SetValue, path: 'cash', payload: 10 },
      ]),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(engine.exportState()).toEqual(before);
    const oversized = '1'.repeat(10_000);
    expect(() =>
      engine.dispatch({ type: CommandType.SetValue, path: 'cash', payload: oversized }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
  });

  it('rejects malformed defaults in empty collection templates without replacing the active schema', () => {
    const engine = new WtEngine();
    engine.compile({ amount: { precision, value: '5' } });
    expect(() =>
      engine.compile({
        rows: { collection: { itemSchema: { amount: { precision, value: 5 } } } },
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }));
    expect(engine.getBlackboard().get('amount')).toMatchObject({ value: '5' });
  });

  it('round trips canonical values when the configured scale exceeds the coefficient digit limit', () => {
    const options = { decimal: { maxInputDigits: 16, maxIntermediateDigits: 32, maxScale: 80 } };
    const schema = { input: { precision, value: '1e-80' }, equal: { rule: 'input == 1e-80' } };
    const engine = new WtEngine(options);
    engine.compile(schema);
    expect(engine.getBlackboard().get('equal')).toMatchObject({ value: true });

    const restored = new WtEngine(options);
    restored.compile(schema);
    restored.importState(JSON.parse(JSON.stringify(engine.exportState())));
    expect(restored.getBlackboard().get('equal')).toMatchObject({ value: true });
    expect(restored.exportState().values).toEqual(engine.exportState().values);
  });

  it('migrates sparse legacy rows and retains hidden decimal input values', () => {
    const engine = new WtEngine();
    const schema = {
      rows: {
        collection: {
          itemSchema: {
            amount: { precision, visibility: { rule: 'false', onHide: HiddenValueBehavior.Omit } },
            label: { value: '' },
          },
        },
      },
    };
    engine.compile(schema, { schemaVersion: '3' });
    const legacy = {
      version: 1 as const,
      schemaVersion: '2',
      values: { 'rows[7].amount': 12.34, 'rows[7].label': '1.20' },
      errors: {},
      rowKeys: { rows: [{ index: 7, key: 'stable-row' }] },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    engine.importState({ ...migrated, schemaVersion: '3' });
    expect(engine.getCollectionRows('rows')).toEqual(legacy.rowKeys.rows);
    expect(engine.exportState().values).toEqual({
      'rows[7].amount': '12.34',
      'rows[7].label': '1.20',
    });
    expect(legacy.values['rows[7].amount']).toBe(12.34);
  });

  it('restores legacy values using the nearest concrete collection template', () => {
    const engine = new WtEngine();
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { amount: { value: 0 } } } },
          },
        },
      },
      'groups[7].items': {
        collection: { itemSchema: { amount: { precision, value: '0' } } },
      },
    };
    engine.compile(schema, { schemaVersion: '3' });
    const exactPath = 'groups[7].items[2].amount';
    const standardPath = 'groups[2].items[4].amount';
    const legacy = {
      version: 1 as const,
      schemaVersion: '2',
      values: { [exactPath]: 12.34, [standardPath]: 4.25 },
      errors: {},
      rowKeys: {
        groups: [
          { index: 2, key: 'standard-group' },
          { index: 7, key: 'decimal-group' },
        ],
        'groups[7].items': [{ index: 2, key: 'decimal-item' }],
        'groups[2].items': [{ index: 4, key: 'standard-item' }],
      },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    engine.importState({ ...migrated, schemaVersion: '3' });
    expect(engine.exportState().values).toEqual({ [exactPath]: '12.34', [standardPath]: 4.25 });
    expect(engine.exportState().rowKeys).toEqual(legacy.rowKeys);
  });

  it('agrees with integer minor-unit arithmetic across row permutations', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: '0', precision },
      b: { value: '0', precision },
      sum: { rule: 'a + b' },
    });
    const asDecimal = (value: bigint) => canonicalDecimal(`${value}e-3`);
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 45n), max: 10n ** 45n }),
        fc.bigInt({ min: -(10n ** 45n), max: 10n ** 45n }),
        (a, b) => {
          for (const [left, right] of [
            [a, b],
            [b, a],
          ] as const) {
            engine.execute([
              { type: CommandType.SetValue, path: 'a', payload: asDecimal(left) },
              { type: CommandType.SetValue, path: 'b', payload: asDecimal(right) },
            ]);
            expect(engine.getBlackboard().get('sum')).toMatchObject({ value: asDecimal(a + b) });
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  it('classifies numeric drafts after normalizing and trimming surrounding whitespace', () => {
    expect(parseNumericDraft('   ')).toEqual({ kind: 'empty', value: null });
    expect(parseNumericDraft(' 42 ')).toEqual({ kind: 'value', value: 42 });
    expect(parseNumericDraft(' - ')).toEqual({ kind: 'incomplete' });
    expect(
      parseNumericDraft(' ۱۲,۵۰ ', {
        exact: true,
        normalize: (text) => normalizeNumericText(text, ','),
      }),
    ).toEqual({ kind: 'value', value: '12.5' });
  });

  it('distinguishes empty, incomplete, invalid integer and localized decimal drafts', () => {
    expect(parseNumericDraft('', { exact: true })).toEqual({ kind: 'empty', value: null });
    expect(parseNumericDraft('-', { exact: true })).toEqual({ kind: 'incomplete' });
    expect(parseNumericDraft('39.9', { integer: true })).toEqual({ kind: 'invalid' });
    expect(parseNumericDraft('1e50000', { exact: true })).toEqual({ kind: 'invalid' });
    expect(
      parseNumericDraft('۱۲,۵۰', {
        exact: true,
        normalize: (raw) => normalizeNumericText(raw, ','),
      }),
    ).toEqual({ kind: 'value', value: '12.5' });
  });
});
