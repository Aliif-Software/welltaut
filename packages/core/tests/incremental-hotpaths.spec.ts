import { describe, expect, it, vi } from 'vitest';

import { CommandOrigin, CommandType, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior, type PatchMetadataCommand, type WtSchema } from '../src/core/model';
import { WtValidation } from '../src/validation/wt-validation';

describe('Incremental hot paths and two-tier savepoints', () => {
  it('keeps 400 independent validators cached when a root metadata patch declares an unrelated field', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const check = vi.fn((value) => value === true);
    validation.registerValidator('check', check);
    const field = { value: true, validations: [{ rule: 'check', message: 'Must be checked' }] };
    engine.compile(Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`field${i}`, field])));
    expect(check).toHaveBeenCalledTimes(400);
    check.mockClear();

    engine.dispatch({ type: CommandType.PatchMetadata, path: 'unrelated', payload: { value: 1 } });

    expect(validation.getValidationStatus().ready).toBe(true);
    expect(check.mock.calls.length).toBe(0);
  });

  it('imports an 800-field scalar snapshot without cloning the schema', () => {
    const engine = new WtEngine();
    engine.compile(
      Object.fromEntries(Array.from({ length: 800 }, (_, i) => [`field${i}`, { value: i }])),
    );
    const snapshot = engine.exportState();
    snapshot.values['field799'] = 900;
    const getSchema = vi.spyOn(engine, 'getSchema');

    engine.importState(snapshot);

    expect(engine.getBlackboard().get('field799')).toEqual({ kind: 'value', value: 900 });
    expect(getSchema.mock.calls.length).toBe(0);
  });

  it('updates calculations and validation when an array in a collection row changes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      rows: {
        collection: {
          itemSchema: {
            nums: { value: [2, 4] },
            first: { rule: 'nums[0]' },
            check: {
              value: true,
              validations: [{ rule: 'nums[0] > 0', message: 'Must be positive' }],
            },
          },
        },
      },
    });
    engine.appendItem('rows');
    expect(engine.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: 2 });
    expect(validation.getValidationStatus()).toMatchObject({ valid: true, ready: true });

    engine.dispatch({ type: CommandType.SetValue, path: 'rows[0].nums', payload: [-5, 4] });

    expect.soft(engine.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: -5 });
    expect(validation.getValidationStatus()).toMatchObject({
      valid: false,
      ready: false,
      errorsByPath: { 'rows[0].check': ['Must be positive'] },
    });
  });

  it('compiles and refreshes indexed formulas for root and explicitly addressed row arrays', () => {
    const engine = new WtEngine();
    engine.compile({
      nums: { value: [2, 4] },
      first: { rule: 'nums[0]' },
      rows: { collection: { itemSchema: { matrix: { value: [[1, 3]] } } } },
      cell: { rule: 'rows[0].matrix[0][1]' },
    });
    engine.appendItem('rows');
    expect(engine.getBlackboard().get('first')).toEqual({ kind: 'value', value: 2 });
    expect(engine.getBlackboard().get('cell')).toEqual({ kind: 'value', value: 3 });

    engine.dispatch({ type: CommandType.SetValue, path: 'nums', payload: [5, 4] });
    expect(engine.getBlackboard().get('first')).toEqual({ kind: 'value', value: 5 });
    engine.dispatch({ type: CommandType.SetValue, path: 'rows[0].matrix', payload: [[1, 6]] });
    expect(engine.getBlackboard().get('cell')).toEqual({ kind: 'value', value: 6 });
    engine.removeItem('rows', 0);
    expect(engine.getBlackboard().get('cell')).toMatchObject({ kind: 'error' });
  });

  it('refreshes indexed validation and visibility when metadata adds the array field', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile(
      {
        check: { value: true, validations: [{ rule: 'nums[0] > 0', message: 'Must be positive' }] },
        visible: {
          value: true,
          visibility: { rule: 'nums[0] > 0', onHide: HiddenValueBehavior.Preserve },
        },
      },
      { allowUnresolvedDependencies: true },
    );
    expect(validation.getValidationStatus().ready).toBe(false);
    expect(engine.isFieldVisible('visible')).toBe(false);

    engine.dispatch({ type: CommandType.PatchMetadata, path: 'nums', payload: { value: [2] } });

    expect(validation.getValidationStatus().ready).toBe(true);
    expect(engine.isFieldVisible('visible')).toBe(true);
  });

  it('rebinds row formulas, visibility, and validation when a patch shadows a root array', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      nums: { value: [1] },
      rows: {
        collection: {
          itemSchema: {
            first: { rule: 'nums[0]' },
            shown: {
              value: true,
              visibility: { rule: 'nums[0] > 0', onHide: HiddenValueBehavior.Preserve },
            },
            check: {
              value: true,
              validations: [{ rule: 'nums[0] > 0', message: 'Must be positive' }],
            },
          },
        },
      },
    });
    engine.appendItem('rows');
    engine.appendItem('rows');
    const patch: PatchMetadataCommand = {
      type: CommandType.PatchMetadata,
      path: 'rows[0].nums',
      payload: { value: [-1] },
    };

    expect(validation.getValidationStatus().ready).toBe(true);
    expect.soft(engine.preview([patch]).changes['rows[0].first']).toBe(-1);
    expect(engine.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: 1 });
    engine.dispatch(patch);

    expect.soft(engine.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: -1 });
    expect.soft(engine.isFieldVisible('rows[0].shown')).toBe(false);
    expect(validation.getValidationStatus()).toMatchObject({
      ready: false,
      errorsByPath: { 'rows[0].check': ['Must be positive'] },
    });

    engine.dispatch({ type: CommandType.SetValue, path: 'nums', payload: [2] });
    expect(engine.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: -1 });
    expect(engine.getBlackboard().get('rows[1].first')).toEqual({ kind: 'value', value: 2 });
    engine.dispatch({ type: CommandType.SetValue, path: 'rows[0].nums', payload: [3] });
    expect(engine.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: 3 });
    expect(engine.isFieldVisible('rows[0].shown')).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(true);
  });

  it('compiles an exported schema that reads a row-specific array added by a patch', () => {
    const engine = new WtEngine();
    engine.compile(
      { rows: { collection: { itemSchema: { first: { rule: 'nums[0]' } } } } },
      { allowUnresolvedDependencies: true },
    );
    engine.appendItem('rows');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rows[0].nums',
      payload: { value: [-1] },
    });
    const restored = new WtEngine();
    restored.compile(engine.getSchema(), { allowUnresolvedDependencies: true });
    expect(restored.getBlackboard().get('rows[0].first')).toEqual({ kind: 'value', value: -1 });
  });

  it('restores missing defaults independently of the prior state when importing a snapshot', () => {
    const engine = new WtEngine();
    engine.compile({ a: { value: 1 }, result: { rule: 'a + 1' } });
    const empty = { version: 1 as const, values: {}, errors: {} };
    engine.importState(empty, { applyDefaults: true });
    const fresh = engine.exportState();

    engine.dispatch({ type: CommandType.Delete, path: 'a' });
    engine.importState(empty, { applyDefaults: true });
    expect(engine.exportState()).toEqual(fresh);

    engine.importState(empty, { applyDefaults: false });
    expect(engine.getBlackboard().get('a')).toBeUndefined();
  });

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
