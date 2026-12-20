import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType, WtEngine, ErrorCode } from '../src';
import { expectProtocolError } from './expect-protocol-error';

describe('Unified WtProtocolError contract', () => {
  it('enforces compile(), AppendItem, and importState() collection limits with atomic rollback', () => {
    // 1. Constructor validates positive integers
    expect(() => new WtEngine({ maxCollectionRows: 0 })).toThrow(RangeError);
    expect(() => new WtEngine({ maxTotalCollectionRows: 0 })).toThrow(RangeError);
    expect(() => new WtEngine({ maxCollectionIndex: -1 })).toThrow(RangeError);
    expect(() => new WtEngine({ maxDerivedCommands: 0 })).toThrow(RangeError);

    // 2. compile() rejects pre-existing concrete rows exceeding maxCollectionIndex, maxCollectionRows,
    // or maxTotalCollectionRows atomically while preserving prior working compiled state.
    const compiledEngine = new WtEngine({
      maxCollectionRows: 2,
      maxTotalCollectionRows: 3,
      maxCollectionIndex: 4,
    });
    compiledEngine.compile({
      title: { value: 'baseline' },
      items: { collection: { itemSchema: { qty: { value: 1 } } } },
    });
    compiledEngine.appendItem('items', { qty: 10 });

    expectProtocolError(
      () =>
        compiledEngine.compile({
          title: { value: 'bad-index' },
          items: { collection: { itemSchema: { qty: { value: 1 } } } },
          'items[5].qty': { value: 99 },
        }),
      ErrorCode.CollectionLimitExceeded,
    );
    expect(compiledEngine.getBlackboard().get('title')).toEqual({
      kind: 'value',
      value: 'baseline',
    });
    expect(compiledEngine.getBlackboard().get('items[0].qty')).toEqual({
      kind: 'value',
      value: 10,
    });

    expectProtocolError(
      () =>
        compiledEngine.compile({
          items: { collection: { itemSchema: { qty: { value: 1 } } } },
          'items[0].qty': { value: 1 },
          'items[1].qty': { value: 2 },
          'items[2].qty': { value: 3 },
        }),
      ErrorCode.CollectionLimitExceeded,
    );

    expectProtocolError(
      () =>
        compiledEngine.compile({
          a: { collection: { itemSchema: { v: { value: 1 } } } },
          'a[0].v': { value: 1 },
          'a[1].v': { value: 2 },
          b: { collection: { itemSchema: { v: { value: 1 } } } },
          'b[0].v': { value: 3 },
          'b[1].v': { value: 4 },
        }),
      ErrorCode.CollectionLimitExceeded,
    );
    expect(compiledEngine.getBlackboard().get('title')).toEqual({
      kind: 'value',
      value: 'baseline',
    });
    compiledEngine.destroy();

    // 3. AppendItem enforces per-collection maxCollectionRows, engine-wide maxTotalCollectionRows
    // across sibling and nested collections, empty itemSchema rows, and maxCollectionIndex.
    const totalLimited = new WtEngine({
      maxCollectionRows: 4,
      maxTotalCollectionRows: 3,
      maxCollectionIndex: 10,
    });
    totalLimited.compile({
      first: { collection: { itemSchema: { v: { value: 1 } } } },
      second: { collection: { itemSchema: { v: { value: 2 } } } },
      emptyRows: { collection: { itemSchema: {} } },
    });
    totalLimited.appendItem('first', { v: 10 });
    totalLimited.appendItem('second', { v: 20 });
    totalLimited.appendItem('emptyRows', {});
    expectProtocolError(() => totalLimited.appendItem('first', { v: 30 }), ErrorCode.CollectionLimitExceeded);
    expect(totalLimited.getCollectionRows('first')).toHaveLength(1);
    totalLimited.destroy();

    const nestedLimited = new WtEngine({
      maxCollectionRows: 5,
      maxTotalCollectionRows: 3,
      maxCollectionIndex: 5,
    });
    nestedLimited.compile({
      orders: {
        collection: {
          itemSchema: {
            lines: { collection: { itemSchema: { price: { value: 10 } } } },
          },
        },
      },
    });
    nestedLimited.appendItem('orders');
    nestedLimited.appendItem('orders[0].lines', { price: 100 });
    nestedLimited.appendItem('orders[0].lines', { price: 200 });
    expectProtocolError(
      () => nestedLimited.appendItem('orders[0].lines', { price: 300 }),
      ErrorCode.CollectionLimitExceeded,
    );
    expect(nestedLimited.getCollectionRows('orders[0].lines')).toHaveLength(2);
    nestedLimited.destroy();

    const indexLimited = new WtEngine({ maxCollectionIndex: 1 });
    indexLimited.compile({
      items: { collection: { itemSchema: { qty: { value: 1 } } } },
    });
    indexLimited.appendItem('items', { qty: 1 });
    indexLimited.appendItem('items', { qty: 2 });
    expectProtocolError(() => indexLimited.appendItem('items', { qty: 3 }), ErrorCode.CollectionLimitExceeded);
    expect(indexLimited.getCollectionRows('items')).toHaveLength(2);
    indexLimited.destroy();

    // 4. importState() rejects out-of-range indices, invalid rowKeys and over-limit row counts
    // without mutating state, while allowing N -> N replacement.
    const replaceEngine = new WtEngine({
      maxCollectionRows: 3,
      maxTotalCollectionRows: 3,
      maxCollectionIndex: 20,
    });
    replaceEngine.compile({
      title: { value: 'initial' },
      items: { collection: { itemSchema: { qty: { value: 1 } } } },
    });
    replaceEngine.appendItem('items', { qty: 1 });
    replaceEngine.appendItem('items', { qty: 2 });
    replaceEngine.appendItem('items', { qty: 3 });

    for (const badImport of [
      {
        version: 1 as const,
        values: { title: 'bad', 'items[99999999].qty': 1 },
        errors: {},
      },
      {
        version: 1 as const,
        values: { title: 'bad' },
        errors: { 'items[21].qty': { code: ErrorCode.EvalTypeMismatch, message: 'Bad quantity' } },
      },
      {
        version: 1 as const,
        values: { title: 'bad', 'items[0].qty': 1 },
        errors: {},
        rowKeys: { items: [{ key: 'items#9', index: -1 }] },
      },
      {
        version: 1 as const,
        values: { title: 'bad', 'items[0].qty': 1 },
        errors: {},
        rowKeys: { items: [{ key: 'items#9', index: 1.5 }] },
      },
      {
        version: 1 as const,
        values: {
          title: 'too-many',
          'items[0].qty': 1,
          'items[1].qty': 2,
          'items[2].qty': 3,
          'items[3].qty': 4,
        },
        errors: {},
      },
    ]) {
      expectProtocolError(() => replaceEngine.importState(badImport), ErrorCode.CollectionLimitExceeded);
    }

    expect(replaceEngine.getBlackboard().get('title')).toEqual({ kind: 'value', value: 'initial' });
    expect(replaceEngine.getCollectionRows('items').map((r) => r.index)).toEqual([0, 1, 2]);

    // Replacing N=3 rows [0,1,2] with N=3 new rows [3,4,5] succeeds cleanly under maxCollectionRows: 3.
    replaceEngine.importState({
      version: 1,
      values: {
        title: 'replaced',
        'items[3].qty': 30,
        'items[4].qty': 40,
        'items[5].qty': 50,
      },
      errors: {},
    });
    expect(replaceEngine.getBlackboard().get('title')).toEqual({
      kind: 'value',
      value: 'replaced',
    });
    expect(replaceEngine.getCollectionRows('items').map((r) => r.index)).toEqual([3, 4, 5]);
    replaceEngine.destroy();

    // 5. Empty-itemSchema N -> N replacement under maxCollectionRows: N succeeds after pruning,
    // dotted-root nested collection index overflows are caught pre-batch, and nested-only
    // snapshots preserve/materialize parent rows without sibling scalar fields or rowKeys.
    const emptyEngine = new WtEngine({
      maxCollectionRows: 2,
      maxTotalCollectionRows: 2,
      maxCollectionIndex: 10,
    });
    emptyEngine.compile({
      emptyItems: { collection: { itemSchema: {} } },
    });
    emptyEngine.appendItem('emptyItems');
    emptyEngine.appendItem('emptyItems');
    expect(emptyEngine.getCollectionRows('emptyItems').map((r) => r.index)).toEqual([0, 1]);

    emptyEngine.importState({
      version: 1,
      values: {},
      errors: {},
      rowKeys: {
        emptyItems: [
          { key: 'emptyItems#10', index: 2 },
          { key: 'emptyItems#11', index: 3 },
        ],
      },
    });
    expect(emptyEngine.getCollectionRows('emptyItems')).toEqual([
      { key: 'emptyItems#10', index: 2 },
      { key: 'emptyItems#11', index: 3 },
    ]);
    emptyEngine.destroy();

    const dottedNestedEngine = new WtEngine({
      maxCollectionRows: 5,
      maxTotalCollectionRows: 10,
      maxCollectionIndex: 20,
    });
    dottedNestedEngine.compile({
      'customer.orders': {
        collection: {
          itemSchema: {
            lines: {
              collection: {
                itemSchema: {
                  sku: { value: 'INIT' },
                },
              },
            },
          },
        },
      },
    });
    dottedNestedEngine.appendItem('customer.orders');
    dottedNestedEngine.appendItem('customer.orders[0].lines', { sku: 'ORIG' });

    expectProtocolError(
      () =>
        dottedNestedEngine.importState({
          version: 1,
          values: { 'customer.orders[0].lines[99999999].sku': 'BAD' },
          errors: {},
        }),
      ErrorCode.CollectionLimitExceeded,
    );
    expect(dottedNestedEngine.getBlackboard().get('customer.orders[0].lines[0].sku')).toEqual({
      kind: 'value',
      value: 'ORIG',
    });

    // Nested-only snapshot without rowKeys or sibling scalars preserves/materializes parent row.
    dottedNestedEngine.importState({
      version: 1,
      values: { 'customer.orders[0].lines[1].sku': 'NESTED_ONLY' },
      errors: {},
    });
    expect(dottedNestedEngine.getCollectionRows('customer.orders').map((r) => r.index)).toEqual([0]);
    expect(dottedNestedEngine.getCollectionRows('customer.orders[0].lines').map((r) => r.index)).toEqual([1]);
    expect(dottedNestedEngine.getBlackboard().get('customer.orders[0].lines[1].sku')).toEqual({
      kind: 'value',
      value: 'NESTED_ONLY',
    });
    dottedNestedEngine.destroy();
  });

  it('enforces cumulative per-transaction maxDerivedCommands across plugins, batches, nested batches, and preview()', () => {
    const engine = new WtEngine({ maxDerivedCommands: 3 });
    engine.compile({
      a: { value: 0 },
      b: { value: 0 },
      sink: { value: 0 },
    });

    engine.registerPlugin({
      name: 'plugin-one',
      init: () => {},
      deriveCommands: (command) => {
        if (command.path === 'a') {
          return [
            { type: CommandType.SetValue, path: 'sink', payload: 1, origin: CommandOrigin.System },
            { type: CommandType.SetValue, path: 'sink', payload: 2, origin: CommandOrigin.System },
          ];
        }
        return [];
      },
      onDestroy: () => {},
    });
    engine.registerPlugin({
      name: 'plugin-two',
      init: () => {},
      deriveCommands: (command) => {
        if (command.path === 'b') {
          return [
            { type: CommandType.SetValue, path: 'sink', payload: 3, origin: CommandOrigin.System },
            { type: CommandType.SetValue, path: 'sink', payload: 4, origin: CommandOrigin.System },
          ];
        }
        return [];
      },
      onDestroy: () => {},
    });

    // (a) Cumulatively 4 derived commands across two commands inside one batch() -> throws & rolls back
    expectProtocolError(
      () =>
        engine.batch((dispatch) => {
          dispatch({
            type: CommandType.SetValue,
            path: 'a',
            payload: 10,
            origin: CommandOrigin.User,
          });
          dispatch({
            type: CommandType.SetValue,
            path: 'b',
            payload: 20,
            origin: CommandOrigin.User,
          });
        }),
      ErrorCode.MaxDerivedCommandsExceeded,
    );
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('sink')).toEqual({ kind: 'value', value: 0 });

    // (b) Cumulatively 4 derived commands across nested batches -> throws & rolls back cleanly
    expectProtocolError(
      () =>
        engine.batch((dispatch) => {
          dispatch({
            type: CommandType.SetValue,
            path: 'a',
            payload: 11,
            origin: CommandOrigin.User,
          });
          engine.batch((innerDispatch) => {
            innerDispatch({
              type: CommandType.SetValue,
              path: 'b',
              payload: 22,
              origin: CommandOrigin.User,
            });
          });
        }),
      ErrorCode.MaxDerivedCommandsExceeded,
    );
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 0 });

    // (c) preview() enforces the exact same derived command budget
    expectProtocolError(
      () =>
        engine.preview([
          { type: CommandType.SetValue, path: 'a', payload: 1, origin: CommandOrigin.User },
          { type: CommandType.SetValue, path: 'b', payload: 2, origin: CommandOrigin.User },
        ]),
      ErrorCode.MaxDerivedCommandsExceeded,
    );

    // (d) Caught inner batch() rollbacks inside an outer batch() do not refund derived budget
    expectProtocolError(
      () =>
        engine.batch(() => {
          try {
            engine.batch((innerDispatch) => {
              innerDispatch({
                type: CommandType.SetValue,
                path: 'a',
                payload: 101,
                origin: CommandOrigin.User,
              });
              throw new Error('inner-abort-1');
            });
          } catch {
            // Swallow first inner rollback inside outer batch
          }
          engine.batch((innerDispatch) => {
            innerDispatch({
              type: CommandType.SetValue,
              path: 'a',
              payload: 102,
              origin: CommandOrigin.User,
            });
          });
        }),
      ErrorCode.MaxDerivedCommandsExceeded,
    );
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('sink')).toEqual({ kind: 'value', value: 0 });

    // (e) Single transaction within budget (2 <= 3) still succeeds cleanly afterward
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 99,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 99 });
    expect(engine.getBlackboard().get('sink')).toEqual({ kind: 'value', value: 2 });
    engine.destroy();
  });
});
