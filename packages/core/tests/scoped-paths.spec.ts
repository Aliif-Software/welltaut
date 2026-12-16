import { describe, expect, it } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  PrecisionMode,
  ResetScope,
  SchemaLintCode,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  lintSchema,
  renamePath,
  SchemaTransform,
  parseCanonicalPath,
  createCanonicalPath,
  type WtSchema,
} from '../src';
import {
  normalizeToWildcard,
  parseFieldPath,
  parseTemplatePath,
  templateRows,
  trailingCollection,
} from '../src/core/path';

describe('scoped field paths', () => {
  it.each([
    'rates[USD].amount',
    'rates[01].amount',
    'rates[0]',
    'items[*].amount',
    'items[-1].price',
    'items[1.5].price',
    'items[9007199254740992].price',
    'items[0][1].x',
    'items[0].matrix[0][1]',
    '.a',
    'a.',
    'a..b',
    'items[].price',
    'items[1.price',
    'items].price',
    '[1].price',
    'groups[2].items[0]',
  ])('rejects invalid declarations and atomic patches at %s', (path) => {
    const engine = new WtEngine();
    engine.compile({ rates: { collection: { itemSchema: { amount: {} } } }, base: { value: 1 } });
    const before = engine.exportState();
    const schema = { [path]: { value: 42 } };
    expect(lintSchema(schema).issues).toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.InvalidPath, path }),
    );
    expect(() => engine.compile(schema)).toThrow(
      expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }),
    );
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({ type: CommandType.SetValue, path: 'base', payload: 2 });
        dispatch({ type: CommandType.PatchMetadata, path, payload: { value: 42 } });
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(engine.exportState()).toEqual(before);
    expect(engine.getSchema()).not.toHaveProperty([path]);
    engine.destroy();
  });

  it('rejects embedded indices inside a template instead of inventing an extra row scope', () => {
    const schema = {
      rows: { collection: { itemSchema: { 'tax[1].amount': { rule: '$index' } } } },
    };
    expect(lintSchema(schema).issues).toContainEqual(
      expect.objectContaining({
        code: SchemaLintCode.InvalidPath,
        path: 'rows[*].tax[1].amount',
      }),
    );
    expect(() => new WtEngine().compile(schema)).toThrow(ErrorCode.CompileInvalidMetadata);
  });

  it('round trips canonical template paths and rejects invalid spellings before conversion', () => {
    const transform = new SchemaTransform();
    const path = 'orders[0].items[*].amount';
    const parts = ['orders', 0, 'items', '*', 'amount'];
    expect(createCanonicalPath(parts)).toBe(path);
    expect(parseCanonicalPath(path)).toEqual(parts);
    expect(transform.canonicalize('orders.0.items.3.amount')).toBe('orders[0].items[3].amount');
    for (const invalid of ['items[01].tag', 'a..z', 'a[', 'a[-2]', 'a[9007199254740992]']) {
      expect(transform.validatePath(invalid)).toBe(false);
      expect(() => parseCanonicalPath(invalid)).toThrow(
        expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }),
      );
    }
    expect(() => transform.canonicalize('items.01.tag')).toThrow();
    expect(() => createCanonicalPath(['items', -1])).toThrow();
  });

  it('preserves terminal array subscripts when normalizing collection rows', () => {
    const concrete = 'items[0].matrix[0][1]';
    const template = 'items[*].matrix[0][1]';
    expect(normalizeToWildcard(concrete)).toBe(template);
    expect(templateRows(template)).toEqual([
      { collectionPath: 'items', start: 5, end: 8, index: '*' },
    ]);
    expect(parseCanonicalPath(template)).toEqual(['items', '*', 'matrix', 0, 1]);
    expect(createCanonicalPath(['items', 0, 'matrix', 0, 1])).toBe(concrete);
    expect(new SchemaTransform().canonicalize('items.0.matrix.0.1')).toBe(concrete);
    expect(parseFieldPath(concrete)).toBeUndefined();
    expect(trailingCollection(concrete)).toBeUndefined();
  });

  it.each([
    'matrix[0][1].field',
    'matrix[0][01]',
    'matrix[0][-1]',
    'matrix[0][9007199254740992]',
    'matrix[0][*]',
    'matrix[*][1]',
    'matrix[0][]',
    'matrix[0]x[1]',
  ])('rejects malformed or nonterminal subscript chains in %s', (path) => {
    expect(parseTemplatePath(path)).toBeUndefined();
  });

  it('keeps similarly named fields independent of row subtree operations', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const validations = [{ rule: ValidationRuleName.Required, message: 'Required' }];
    const rates = { collection: { itemSchema: { amount: { value: 5, validations } } } };
    engine.compile({ rates, ratesUSD: { value: 42, validations } });
    engine.appendItem('rates', { amount: 11 });
    engine.dispatch({ type: CommandType.SetValue, path: 'ratesUSD', payload: 99 });
    expect(validation.validateSubtree('rates').map(({ path }) => path)).toEqual([
      'rates[0].amount',
    ]);
    const renamed = renamePath(engine.exportState(), 'rates', 'quotes');
    expect(renamed.values).toEqual({ 'quotes[0].amount': 11, ratesUSD: 99 });
    engine.dispatch({
      type: CommandType.Reset,
      path: 'rates',
      payload: { scope: ResetScope.Subtree },
    });
    expect(engine.exportState().values).toEqual({ 'rates[0].amount': 5, ratesUSD: 99 });
    engine.destroy();
  });

  it('treats terminal indices as array access in calculations, visibility and validation', () => {
    const schema = {
      val: { value: [3, 2] },
      result: { rule: 'val[0] + val[1]' },
      note: {
        value: 'saved',
        visibility: { rule: 'val[0] > 4', onHide: HiddenValueBehavior.Preserve },
      },
      limit: { value: 4, validations: [{ rule: 'value > val[0]', message: 'Exceeded' }] },
    };
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    expect(lintSchema(schema).ok).toBe(true);
    engine.compile(schema);
    expect(engine.exportState().values.result).toBe(5);
    expect(engine.isFieldVisible('note')).toBe(false);
    expect(validation.validateField('limit').valid).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'val', payload: [7, 2] });
    expect(engine.exportState().values.result).toBe(9);
    expect(engine.isFieldVisible('note')).toBe(true);
    expect(validation.validateField('limit').valid).toBe(false);
    engine.destroy();
  });

  it('binds row parent aliases to root fields in calculations, visibility and validation across edits', () => {
    const schema: WtSchema = {
      base: { value: 2 },
      rates: { value: [3] },
      lines: { collection: { itemSchema: { cost: { value: 4 } } } },
      entries: {
        collection: {
          itemSchema: {
            total: { rule: '$parent.base * $parent.rates[0] + SUM($parent.lines[*].cost)' },
            note: {
              value: 'saved',
              visibility: { rule: '$parent.base > 1', onHide: HiddenValueBehavior.Preserve },
            },
            limit: {
              value: 8,
              validations: [{ rule: 'value >= total && $parent.base > 0', message: 'Over budget' }],
            },
          },
        },
      },
    };
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    expect(lintSchema(schema).ok).toBe(true);
    engine.compile(schema);
    engine.appendItem('entries');
    expect(engine.exportState().values['entries[0].total']).toBe(6);
    expect(engine.isFieldVisible('entries[0].note')).toBe(true);
    expect(validation.validateField('entries[0].limit').valid).toBe(true);
    engine.appendItem('lines');
    expect(engine.exportState().values['entries[0].total']).toBe(10);
    expect(validation.validateField('entries[0].limit').valid).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: 'base', payload: 1 });
    expect(engine.exportState().values['entries[0].total']).toBe(7);
    expect(engine.isFieldVisible('entries[0].note')).toBe(false);
    expect(engine.getVisibilityError('entries[0].note')).toBeUndefined();
    expect(validation.validateField('entries[0].limit').valid).toBe(true);
    engine.destroy();
  });

  it('keeps the validation owner separate from a same-named child collection', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const path = 'items[0].price';
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            price: {
              value: 10,
              validations: [
                { rule: 'value > items[0].price', message: 'Below child' },
                { rule: 'price > SUM(items[*].price)', message: 'Below total' },
              ],
            },
            items: { collection: { itemSchema: { price: { value: 4 } } } },
          },
        },
      },
    });
    engine.appendItem('items');
    engine.appendItem('items[0].items');
    expect(validation.validateField(path).valid).toBe(true);
    expect(validation.validateFieldValue(path, 3).errors).toHaveLength(2);
    expect(validation.validateFieldValue(path, 5).valid).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'items[0].items[0].price', payload: 12 });
    expect(validation.validateField(path).errors).toHaveLength(2);
    expect(validation.validateFieldValue(path, 13).valid).toBe(true);
    engine.destroy();
  });

  it.each(['val', 'tax.price'])('keeps %s in the enclosing row scope', (name) => {
    const path = `orders[2].lines[4].${name}`;
    const schema: WtSchema = {
      'orders[2].rate': { value: 3 },
      'orders[2].lines[4].qty': { value: 2 },
      [path]: {
        rule: '$parent.rate * qty + $index + $parent.index',
        visibility: { rule: '$item.index == 4', onHide: HiddenValueBehavior.Preserve },
        validations: [{ rule: 'value == 12 && $index == 4', message: 'Wrong row' }],
      },
    };
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    expect(lintSchema(schema).ok).toBe(true);
    engine.compile(schema);
    expect(engine.exportState().values[path]).toBe(12);
    expect(engine.isFieldVisible(path)).toBe(true);
    expect(validation.validateField(path).valid).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'orders[2].rate', payload: 4 });
    expect(engine.exportState().values[path]).toBe(14);
    expect(validation.validateField(path).valid).toBe(false);
    engine.destroy();
  });

  it('resolves a flat nested collection with an inferred parent', () => {
    const engine = new WtEngine();
    const schema = {
      'orders[0].items': { collection: { itemSchema: { price: { value: 4 } } } },
      total: { rule: 'SUM(orders[0].items[*].price)' },
    };
    expect(lintSchema(schema).ok).toBe(true);
    engine.compile(schema);
    engine.appendItem('orders[0].items');
    expect(engine.exportState().values.total).toBe(4);
    engine.destroy();
  });

  it('excludes similarly named prices from wildcard totals, precision and dependencies', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const schema: WtSchema = {
      items: { collection: { itemSchema: { price: { value: 2 } } } },
      'itemsLegacy.price': { value: '50', precision: PrecisionMode.Decimal },
      total: { rule: 'SUM(items[*].price) / 2' },
      limit: {
        value: 3,
        validations: [{ rule: 'value >= SUM(items[*].price)', message: 'Too much' }],
      },
    };
    expect(lintSchema(schema).issues).not.toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.UnroundedDecimalDivision, path: 'total' }),
    );
    engine.compile(schema);
    expect(engine.exportState().values.total).toBe(0);
    expect(engine.explain('itemsLegacy.price').dependents).not.toContain('total');
    engine.appendItem('items');
    expect(engine.exportState().values.total).toBe(1);
    expect(validation.validateField('limit').valid).toBe(true);
    engine.appendItem('items');
    expect(engine.exportState().values.total).toBe(2);
    expect(validation.validateField('limit').valid).toBe(false);
    engine.destroy();
  });

  it('indexes the wildcard result independently of other reads of the same column', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const schema = {
      rows: { collection: { itemSchema: { price: {}, matrix: {} } } },
      first: { rule: 'rows[*].price[0]' },
      secondCell: { rule: 'rows[*].matrix[0][0][1]' },
      mixed: { rule: 'rows[*].price[0] + SUM(rows[*].price)' },
      limit: {
        value: 4,
        visibility: { rule: 'rows[*].price[0] > 0', onHide: HiddenValueBehavior.Preserve },
        validations: [{ rule: 'value >= rows[*].price[0]', message: 'Too much' }],
      },
    };
    expect(lintSchema(schema).ok).toBe(true);
    engine.compile(schema);
    expect(engine.exportState().errors.first?.code).toBe(ErrorCode.EvalOutOfBounds);
    engine.appendItem('rows', { price: 2, matrix: [[1, 3]] });
    engine.appendItem('rows', { price: 5, matrix: [[4, 6]] });
    expect(engine.exportState().values).toMatchObject({ first: 2, secondCell: 3, mixed: 9 });
    expect(engine.isFieldVisible('limit')).toBe(true);
    expect(validation.validateField('limit').valid).toBe(true);
    engine.removeItem('rows', 0);
    expect(engine.exportState().values).toMatchObject({ first: 5, secondCell: 6, mixed: 10 });
    expect(validation.validateField('limit').valid).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: 'rows[1].price', payload: 0 });
    expect(engine.exportState().values.first).toBe(0);
    expect(engine.isFieldVisible('limit')).toBe(false);
    engine.destroy();
  });

  it('binds value for indexed array validation rules and trailing wildcard invalidation', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      nums: {
        value: [5, 10],
        validations: [{ rule: 'value[0] > 0', message: 'First item must be positive' }],
      },
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { price: { value: 1 } } } },
          },
        },
      },
    });
    expect(validation.validateField('nums').valid).toBe(true);
    expect(validation.validateFieldValue('nums', [-1, 10]).valid).toBe(false);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'nums',
      payload: [0, 10],
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('nums').valid).toBe(false);

    engine.appendItem('groups');
    engine.appendItem('groups[0].items', { price: 10 });
    let checkedPrice = 0;
    validation.registerValidator('hasPositiveGroup', (_value, ctx) => {
      const node = ctx.engine.getBlackboard().get('groups[0].items[0].price');
      checkedPrice = node?.kind === 'value' && typeof node.value === 'number' ? node.value : 0;
      return checkedPrice > 5;
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].items',
      payload: {
        validations: [{ rule: 'hasPositiveGroup', message: 'Positive item required' }],
      },
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('groups[0].items').valid).toBe(true);
    expect(checkedPrice).toBe(10);
    engine.destroy();
  });
});
