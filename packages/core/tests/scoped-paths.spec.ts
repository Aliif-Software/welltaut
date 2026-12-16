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
  type WtSchema,
} from '../src';

describe('scoped field paths', () => {
  it.each(['rates[USD].amount', 'rates[01].amount', 'rates[0]'])(
    'leaves %s independent when validating, resetting or renaming rates',
    (literal) => {
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      const validations = [{ rule: ValidationRuleName.Required, message: 'Required' }];
      const rates = { collection: { itemSchema: { amount: { value: 5, validations } } } };
      const field = { value: 42, validations };
      engine.compile({ rates, [literal]: field });
      engine.appendItem('rates', { amount: 11 });
      engine.dispatch({ type: CommandType.SetValue, path: literal, payload: 99 });
      expect(validation.validateSubtree('rates').map(({ path }) => path)).toEqual([
        'rates[0].amount',
      ]);

      const renamed = renamePath(engine.exportState(), 'rates', 'quotes');
      engine.dispatch({
        type: CommandType.Reset,
        path: 'rates',
        payload: { scope: ResetScope.Subtree },
      });
      expect(engine.exportState().values).toEqual({ 'rates[0].amount': 5, [literal]: 99 });
      engine.compile({ quotes: rates, [literal]: field });
      engine.importState(renamed);
      expect(engine.exportState().values).toEqual({ 'quotes[0].amount': 11, [literal]: 99 });
      engine.destroy();
    },
  );

  it.each([false, true])(
    'reads an exact indexed name in calculations, visibility and validation (array present %s)',
    (withArray) => {
      const schema = {
        ...(withArray ? { val: { value: [9, 2] }, second: { rule: 'val[1]' } } : {}),
        'val[0]': { value: 3 },
        result: { rule: 'val[0] + 1' },
        note: {
          value: 'saved',
          visibility: { rule: 'val[0] > 4', onHide: HiddenValueBehavior.Preserve },
        },
        limit: {
          value: 4,
          validations: [{ rule: 'value > val[0]', message: 'Exceeded' }],
        },
      };
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      expect(lintSchema(schema).ok).toBe(true);
      engine.compile(schema);
      expect(engine.exportState().values.result).toBe(4);
      expect(engine.getVisibilityError('note')).toBeUndefined();
      expect(engine.isFieldVisible('note')).toBe(false);
      expect(validation.validateField('limit').valid).toBe(true);
      engine.dispatch({ type: CommandType.SetValue, path: 'val[0]', payload: 7 });
      expect(engine.exportState().values.result).toBe(8);
      expect(engine.isFieldVisible('note')).toBe(true);
      expect(validation.validateField('limit').valid).toBe(false);
      if (withArray) expect(engine.exportState().values.second).toBe(2);
      engine.destroy();
    },
  );

  it('keeps an unset exact path independent of a populated array at its base', () => {
    const engine = new WtEngine();
    const path = 'val[0]';
    engine.compile({
      val: { value: [9, 2] },
      [path]: {},
      result: { rule: 'val[0] + val[1]' },
    });
    const missing = { code: ErrorCode.EvalUndefinedRuntimeValue, dependencyPath: path };
    expect(engine.exportState().errors.result).toMatchObject(missing);
    engine.dispatch({ type: CommandType.SetValue, path, payload: 4 });
    expect(engine.exportState().values.result).toBe(6);
    engine.dispatch({ type: CommandType.Delete, path });
    expect(engine.exportState().errors.result).toMatchObject(missing);
    engine.dispatch({ type: CommandType.SetValue, path: 'val', payload: [8, 3] });
    expect(engine.exportState().errors.result).toMatchObject(missing);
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

  it.each(['val[0]', 'tax[01].price'])('keeps %s in the enclosing row scope', (name) => {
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

  it.each(['val[0]', 'tax[01].price'])('does not create an index scope for %s', (name) => {
    const schema = { [name]: { rule: '$index' } };
    expect(lintSchema(schema).issues).toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.UndefinedDependency, path: name }),
    );
    const engine = new WtEngine();
    expect(() => engine.compile(schema)).toThrow(ErrorCode.CompileUndefinedIdentifier);
    engine.destroy();
  });

  it('excludes literal padded prices from wildcard totals, precision and dependencies', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const schema: WtSchema = {
      items: { collection: { itemSchema: { price: { value: 2 } } } },
      'items[01].price': { value: '50', precision: PrecisionMode.Decimal },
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
    expect(engine.explain('items[01].price').dependents).not.toContain('total');
    engine.appendItem('items');
    expect(engine.exportState().values.total).toBe(1);
    expect(validation.validateField('limit').valid).toBe(true);
    engine.appendItem('items');
    expect(engine.exportState().values.total).toBe(2);
    expect(validation.validateField('limit').valid).toBe(false);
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
