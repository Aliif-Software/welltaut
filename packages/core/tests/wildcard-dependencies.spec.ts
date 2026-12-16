import { describe, expect, it } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  WtEngine,
  WtProtocolError,
} from '../src';

describe('wildcard dependencies', () => {
  it('rewires dynamic wildcard edges when PATCH_METADATA updates a rule', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 10 } } } },
      total: { rule: 'SUM(items[*].price)' },
    });
    engine.appendItem('items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'total',
      payload: { rule: 'SUM(items[*].price) * 2' },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 20 });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].price',
      payload: 20,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 40 });
  });

  it('wires incoming wildcard edges when PATCH_METADATA adds an ad-hoc concrete path and cleans it up on RemoveItem', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 10 }, extra: { value: 0 } } } },
      extraSum: { rule: 'SUM(items[*].extra)' },
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].extra',
      payload: { value: 5 },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('extraSum')).toEqual({ kind: 'value', value: 5 });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].extra',
      payload: 15,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('extraSum')).toEqual({ kind: 'value', value: 15 });

    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].note',
      payload: { value: 'custom' },
      origin: CommandOrigin.System,
    });
    engine.removeItem('items', 0);
    expect(Object.hasOwn(engine.getSchema(), 'items[0].note')).toBe(false);
    expect(engine.getBlackboard().get('items[0].note')).toBeUndefined();
    expect(engine.getBlackboard().get('extraSum')).toEqual({ kind: 'value', value: 0 });
  });

  it('wires dynamic wildcard edges owned by newly appended rows', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            price: { value: 10 },
            share: { rule: 'price / SUM(items[*].price)' },
          },
        },
      },
    });
    engine.appendItem('items');
    engine.appendItem('items');
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].price',
      payload: 30,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].share')).toEqual({ kind: 'value', value: 0.75 });
    expect(engine.getBlackboard().get('items[1].share')).toEqual({ kind: 'value', value: 0.25 });
  });

  it('preserves wildcard edges in both directions after preview([RemoveItem]) and rolled-back RemoveItem', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            price: { value: 10 },
            share: { rule: 'price / SUM(items[*].price)' },
          },
        },
      },
    });
    engine.appendItem('items');
    engine.appendItem('items');
    engine.preview([
      { type: CommandType.RemoveItem, path: 'items', index: 0, origin: CommandOrigin.User },
    ]);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[1].price',
      payload: 30,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].share')).toEqual({ kind: 'value', value: 0.25 });
    expect(engine.getBlackboard().get('items[1].share')).toEqual({ kind: 'value', value: 0.75 });
  });

  it('rejects wildcard visibility cycles at compile() time via dynamic edges', () => {
    const engine = new WtEngine();
    try {
      engine.compile({
        items: { collection: { itemSchema: { price: { value: 10 } } } },
        'items[0].price': {
          value: 10,
          visibility: { rule: 'flag', onHide: HiddenValueBehavior.Omit },
        },
        flag: {
          value: true,
          visibility: { rule: 'SUM(items[*].price) > 0', onHide: HiddenValueBehavior.Omit },
        },
      });
      expect.unreachable('Expected CompileCycleDetected');
    } catch (error) {
      expect(error).toBeInstanceOf(WtProtocolError);
      expect((error as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
    }
  });
});
