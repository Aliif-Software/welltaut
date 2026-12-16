import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType, PrecisionMode, WtEngine, WtValidation } from '../src';

describe('validation dependencies', () => {
  it('invalidates cross-field custom validators, indexed array deps, RemoveItem rollback sibling deps, literal value field, and promoted decimal validation', () => {
    // Cross-field custom validator
    const e1 = new WtEngine();
    const v1 = new WtValidation(e1);
    v1.registerValidator(
      'matchesPw',
      (val, ctx) =>
        val ===
        (ctx.engine.getBlackboard().get('pw')?.kind === 'value'
          ? (ctx.engine.getBlackboard().get('pw') as { kind: 'value'; value: unknown }).value
          : undefined),
    );
    e1.compile({
      pw: { value: 'abc' },
      confirm: { value: 'abc', validations: [{ rule: 'matchesPw', message: 'mismatch' }] },
      'user.tags': { value: ['x', 'y'] },
      tagCheck: {
        value: 'ok',
        validations: [{ rule: 'user.tags[0] == "x"', message: 'must start with x' }],
      },
    });
    expect(v1.validateField('confirm').valid).toBe(true);
    e1.dispatch({
      type: CommandType.SetValue,
      path: 'pw',
      payload: 'xyz',
      origin: CommandOrigin.User,
    });
    expect(v1.validateField('confirm').valid).toBe(false);

    // Indexed array dependency invalidation (including dotted flattened array key)
    expect(v1.validateField('tagCheck').valid).toBe(true);
    e1.dispatch({
      type: CommandType.SetValue,
      path: 'user.tags',
      payload: ['z', 'y'],
      origin: CommandOrigin.User,
    });
    expect(v1.validateField('tagCheck').valid).toBe(false);

    // validateFieldValue sibling override shadowed by root field of same name
    const e2 = new WtEngine();
    const v2 = new WtValidation(e2);
    e2.compile({
      price: { value: 10 },
      max: { value: 100 },
      items: {
        collection: {
          itemSchema: {
            price: { value: 50, validations: [{ rule: 'price > 100', message: 'low' }] },
            qty: { value: 10, validations: [{ rule: 'qty <= max', message: 'exceeds max' }] },
            max: { value: 20 },
          },
        },
      },
    });
    e2.appendItem('items');
    expect(v2.validateFieldValue('items[0].price', 200).valid).toBe(true);

    // RemoveItem rollback restores sibling reverse dependency binding to items[0].max
    expect(() =>
      e2.batch((dispatch) => {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'items',
          index: 0,
          origin: CommandOrigin.User,
        });
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(v2.validateField('items[0].qty').valid).toBe(true);
    e2.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].max',
      payload: 5,
      origin: CommandOrigin.User,
    });
    expect(v2.validateField('items[0].qty').valid).toBe(false);

    // Literal schema field named 'value'
    const e3 = new WtEngine();
    const v3 = new WtValidation(e3);
    e3.compile({
      value: { value: 100, validations: [{ rule: 'value > 0', message: 'positive' }] },
      discount: { value: 200, validations: [{ rule: 'discount <= value', message: 'too high' }] },
    });
    expect(v3.validateField('value').valid).toBe(true);
    expect(v3.validateField('discount').valid).toBe(false);
    e3.dispatch({
      type: CommandType.SetValue,
      path: 'value',
      payload: 250,
      origin: CommandOrigin.User,
    });
    expect(v3.validateField('discount').valid).toBe(true);

    // Promoted decimal computed field validation using `value` alias
    const e4 = new WtEngine();
    const v4 = new WtValidation(e4);
    e4.compile({
      price: { value: '0.1', precision: PrecisionMode.Decimal },
      total: {
        rule: 'price + 0.2',
        validations: [{ rule: 'value == 0.1 + 0.2', message: 'decimal mismatch' }],
      },
    });
    expect(e4.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: '0.3' });
    expect(v4.validateField('total').valid).toBe(true);
  });
});
