import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior, type WtSchema } from '../src/core/model';
import { WtValidation } from '../src/validation/wt-validation';

describe('Incremental hot paths and two-tier savepoints', () => {
  it('reverts outer value delta and inner structural append when outer batch throws after inner commit', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const schema: WtSchema = {
      A: { value: 0 },
      doubledA: { rule: 'A * 2' },
      items: {
        collection: {
          itemSchema: {
            price: {
              value: 0,
              validations: [{ rule: ValidationRuleName.Required, message: 'Price is required' }],
            },
            taxed: { rule: 'price * 1.1' },
          },
        },
      },
      total: { rule: 'SUM(items[*].taxed) + doubledA' },
    };

    engine.compile(schema);
    expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 0 });

    expect(() => {
      engine.batch((outerDispatch) => {
        outerDispatch({
          type: CommandType.SetValue,
          path: 'A',
          payload: 1,
          origin: CommandOrigin.User,
        });

        // Inner frame performs structural AppendItem + overwrites A, then commits into outer frame.
        engine.batch((innerDispatch) => {
          innerDispatch({
            type: CommandType.AppendItem,
            path: 'items',
            payload: { price: 50 },
          });
          innerDispatch({
            type: CommandType.SetValue,
            path: 'A',
            payload: 2,
            origin: CommandOrigin.User,
          });
        });

        expect(engine.getCollectionRows('items')).toHaveLength(1);
        throw new Error('Outer batch aborted');
      });
    }).toThrow('Outer batch aborted');

    // A must revert to pre-outer-frame value 0 (not 1 and not 2).
    expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('doubledA')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 0 });

    // All inner structural paths must be cleanly rolled back.
    expect(engine.getBlackboard().get('items[0].price')).toBeUndefined();
    expect(engine.getBlackboard().get('items[0].taxed')).toBeUndefined();
    expect(engine.getSchema()['items[0].price']).toBeUndefined();
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(engine.explain('items[0].price').exists).toBe(false);

    // Subsequent append still starts cleanly from index 0 and rowKey #1.
    engine.appendItem('items', { price: 10 });
    expect(engine.getCollectionRows('items')).toEqual([{ key: 'items#1', index: 0 }]);
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 11 });
    expect(validation.validateField('items[0].price').valid).toBe(true);

    validation.destroy();
    engine.destroy();
  });

  it('isolates inner structural rollback (RemoveItem + PatchMetadata) without disturbing outer frame', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      base: { value: 10 },
      items: {
        collection: {
          itemSchema: {
            amount: {
              value: 5,
              validations: [{ rule: 'value > 0', message: 'Must be positive' }],
            },
          },
        },
      },
      sum: { rule: 'SUM(items[*].amount) + base' },
    });

    engine.appendItem('items', { amount: 20 });
    const rowKeyBefore = engine.getCollectionRowKey('items', 0);
    expect(rowKeyBefore).toBeDefined();

    engine.batch((outerDispatch) => {
      outerDispatch({
        type: CommandType.SetValue,
        path: 'base',
        payload: 15,
        origin: CommandOrigin.User,
      });

      expect(() => {
        engine.batch((innerDispatch) => {
          innerDispatch({
            type: CommandType.RemoveItem,
            path: 'items',
            index: 0,
          });
          innerDispatch({
            type: CommandType.PatchMetadata,
            path: 'base',
            payload: { rule: '' },
            origin: CommandOrigin.System,
          });
        });
      }).toThrow();

      // Inner remove and bad patch rolled back cleanly; outer edit survives.
      expect(engine.getCollectionRowKey('items', 0)).toBe(rowKeyBefore);
    });

    expect(engine.getBlackboard().get('base')).toEqual({ kind: 'value', value: 15 });
    expect(engine.getBlackboard().get('items[0].amount')).toEqual({ kind: 'value', value: 20 });
    expect(engine.getBlackboard().get('sum')).toEqual({ kind: 'value', value: 35 });
    expect(engine.getCollectionRowKey('items', 0)).toBe(rowKeyBefore);
    expect(validation.validateFieldValue('items[0].amount', -5).valid).toBe(false);

    validation.destroy();
    engine.destroy();
  });

  it('indexes Omit and Reset visibility across compile, PatchMetadata, AppendItem, and RemoveItem', () => {
    const engine = new WtEngine();
    engine.compile({
      flag: { value: true },
      derivedFlag: { rule: 'flag' },
      omittedVal: {
        value: 10,
        visibility: { rule: 'derivedFlag', onHide: HiddenValueBehavior.Omit },
      },
      resetVal: {
        value: 25,
        visibility: { rule: 'derivedFlag', onHide: HiddenValueBehavior.Reset },
      },
      total: { rule: 'COALESCE(omittedVal, 0) + COALESCE(resetVal, 0)' },
      items: {
        collection: {
          itemSchema: {
            v: {
              value: 7,
              visibility: { rule: 'flag', onHide: HiddenValueBehavior.Omit },
            },
          },
        },
      },
      itemsTotal: { rule: 'SUM(items[*].v)' },
    });

    engine.appendItem('items', { v: 7 });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 35 });
    expect(engine.getBlackboard().get('itemsTotal')).toEqual({ kind: 'value', value: 7 });

    // Flipping flag invalidates cached Omit visibility through derivedFlag and resets resetVal.
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'flag',
      payload: false,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('omittedVal')).toEqual({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('resetVal')).toEqual({ kind: 'value', value: null });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('itemsTotal')).toEqual({ kind: 'value', value: 0 });

    // PatchMetadata switching omittedVal to Preserve immediately updates index and recomputes total.
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'omittedVal',
      payload: {
        visibility: { rule: 'derivedFlag', onHide: HiddenValueBehavior.Preserve },
      },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 10 });

    // Removing collection item removes it from visibility index without errors on subsequent flips.
    engine.removeItem('items', 0);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'flag',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('itemsTotal')).toEqual({ kind: 'value', value: 0 });

    engine.destroy();
  });

  it('uses graph reverse index in explain() for scalar and collection wildcard dependents', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: 2 },
      b: { rule: 'a + 1' },
      'items[0].price': { value: 10 },
      items: { collection: { itemSchema: { price: { value: 0 } } } },
      total: { rule: 'SUM(items[*].price) + b' },
    });

    expect(engine.explain('a').dependents).toEqual(['b']);
    expect(engine.explain('b').dependents).toEqual(['total']);
    expect(engine.explain('items[0].price').dependents).toEqual(['total']);

    engine.appendItem('items', { price: 20 });
    expect(engine.explain('items[1].price').dependents).toEqual(['total']);
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 33 });

    engine.destroy();
  });

  it('notifies subscribers on appendItem and removeItem for value-less itemSchema rows', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            note: {},
          },
        },
      },
      emptyItems: {
        collection: {
          itemSchema: {},
        },
      },
    });

    const received: Array<{ changes: number; deleted: number; errors: number }> = [];
    const unsubscribe = engine.subscribe((cs) => {
      received.push({
        changes: Object.keys(cs.changes).length,
        deleted: cs.deletedPaths.length,
        errors: Object.keys(cs.errors).length,
      });
    });

    // Value-less field itemSchema: appendItem writes no blackboard values yet must notify
    engine.appendItem('items');
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ changes: 0, deleted: 0, errors: 0 });
    expect(engine.getCollectionRows('items')).toHaveLength(1);

    engine.removeItem('items', 0);
    expect(received).toHaveLength(2);
    expect(engine.getCollectionRows('items')).toHaveLength(0);

    // Completely empty itemSchema: neither appendItem nor removeItem touches blackboard paths
    engine.appendItem('emptyItems');
    expect(received).toHaveLength(3);
    expect(received[2]).toEqual({ changes: 0, deleted: 0, errors: 0 });
    expect(engine.getCollectionRows('emptyItems')).toHaveLength(1);

    engine.removeItem('emptyItems', 0);
    expect(received).toHaveLength(4);
    expect(received[3]).toEqual({ changes: 0, deleted: 0, errors: 0 });
    expect(engine.getCollectionRows('emptyItems')).toHaveLength(0);

    // Appending and removing the same empty row in one batch is a net no-op
    engine.batch((dispatch) => {
      dispatch({
        type: CommandType.AppendItem,
        path: 'emptyItems',
        payload: {},
        origin: CommandOrigin.User,
      });
      dispatch({
        type: CommandType.RemoveItem,
        path: 'emptyItems',
        index: 0,
        origin: CommandOrigin.User,
      });
    });
    expect(received).toHaveLength(4);

    unsubscribe();
    engine.destroy();
  });
});
