import { describe, expect, it } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  HiddenValueBehavior,
  SchemaLintCode,
  SchemaTransform,
  WtEngine,
  WtProtocolError,
  lintSchema,
} from '../src';

describe('indexed paths', () => {
  it('resolves concrete indexed collection paths such as items[0].price and nested groups[0].items[1].price', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 10 } } } },
      'items[0].price': { value: 42 },
      firstPrice: { rule: 'items[0].price' },
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { price: { value: 0 } } } },
          },
        },
      },
      'groups[0].items': { collection: { itemSchema: { price: { value: 0 } } } },
      'groups[0].items[1].price': { value: 99 },
      nestedPick: { rule: 'groups[0].items[1].price' },
    });
    expect(engine.getBlackboard().get('firstPrice')).toEqual({ kind: 'value', value: 42 });
    expect(engine.getBlackboard().get('nestedPick')).toEqual({ kind: 'value', value: 99 });
  });

  it('supports flattened nested objects inside collections, collections inside objects, and rejects missing [*]', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { 'tax.amount': { value: 5 } } } },
      'order.items': { collection: { itemSchema: { price: { value: 12 } } } },
      taxSum: { rule: 'SUM(items[*].tax.amount)' },
      orderSum: { rule: 'SUM(order.items[*].price)' },
    });
    engine.appendItem('items', { 'tax.amount': 7 });
    engine.appendItem('items', { 'tax.amount': 3 });
    engine.appendItem('order.items', { price: 25 });
    expect(engine.getBlackboard().get('taxSum')).toEqual({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('orderSum')).toEqual({ kind: 'value', value: 25 });

    const badEngine = new WtEngine();
    expect(() =>
      badEngine.compile({
        items: { collection: { itemSchema: { price: { value: 5 } } } },
        bad: { rule: 'items.price' },
      }),
    ).toThrowError(WtProtocolError);

    const lintMissingWildcard = lintSchema({
      items: { collection: { itemSchema: { price: { value: 5 } } } },
      bad: { rule: 'items.price' },
    });
    expect(lintMissingWildcard.ok).toBe(false);
    expect(
      lintMissingWildcard.issues.some((i) => i.code === SchemaLintCode.UndefinedDependency),
    ).toBe(true);
  });

  it('preserves object-group visibility in SchemaTransform as a non-editable group node', () => {
    const transformed = new SchemaTransform().transform({
      version: '1.0',
      fields: {
        show: { type: 'checkbox', value: false },
        billing: {
          type: 'object',
          visibility: { rule: 'show == true', onHide: HiddenValueBehavior.Preserve },
          fields: {
            street: { type: 'text', value: '123 Main' },
          },
        },
      },
    });
    expect(transformed.coreSchema['billing']?.group).toBe(true);

    const engine = new WtEngine();
    engine.compile(transformed.coreSchema);
    expect(engine.isFieldVisible('billing')).toBe(false);
    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'billing',
        payload: 'x',
        origin: CommandOrigin.User,
      }),
    ).toThrowError(WtProtocolError);
    expect(() =>
      engine.dispatch({
        type: CommandType.Delete,
        path: 'billing',
        origin: CommandOrigin.User,
      }),
    ).toThrowError(WtProtocolError);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'show',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(engine.isFieldVisible('billing')).toBe(true);
    expect(Object.hasOwn(engine.exportState().values, 'billing')).toBe(false);
  });
});
