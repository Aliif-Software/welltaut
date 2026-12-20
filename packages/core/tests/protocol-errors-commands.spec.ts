import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  WtEngine,
  ErrorCode,
  InMemoryBlackboard,
  ResetMode,
  ResetScope,
  TransactionCoordinator,
  type ActionCommand,
} from '../src';
import { expectProtocolError } from './expect-protocol-error';

describe('Unified WtProtocolError contract', () => {
  it('rejects unknown and malformed commands with InvalidCommand across dispatch, execute, preview, and coordinator', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: 1 },
      items: { collection: { itemSchema: { qty: { value: 1 } } } },
    });

    const sparseArray = [1, 2];
    delete sparseArray[1];

    const invalidCommands: unknown[] = [
      null,
      'not-an-object',
      [],
      { type: 'BOGUS', path: 'a' },
      { type: 'toString', path: 'a' },
      { type: 'constructor', path: 'a' },
      { type: CommandType.SetValue, payload: 2, origin: CommandOrigin.User },
      { type: CommandType.SetValue, path: '   ', payload: 2, origin: CommandOrigin.User },
      { type: CommandType.SetValue, path: 'a', payload: 2, origin: 'BOGUS' },
      { type: CommandType.SetValue, path: 'a', payload: undefined },
      { type: CommandType.SetValue, path: 'a', payload: Number.NaN },
      { type: CommandType.SetValue, path: 'a', payload: Number.POSITIVE_INFINITY },
      { type: CommandType.SetValue, path: 'a', payload: { nested: 1 } },
      { type: CommandType.SetValue, path: 'a', payload: [1, Number.NaN] },
      { type: CommandType.SetValue, path: 'a', payload: sparseArray },
      { type: CommandType.Reset, path: 'a', payload: 'bad' },
      { type: CommandType.Reset, path: 'a', payload: { scope: 'BOGUS' } },
      { type: CommandType.Reset, path: 'a', payload: { mode: 'BOGUS' } },
      { type: CommandType.PatchMetadata, path: 'a', payload: null },
      { type: CommandType.PatchMetadata, path: 'a', payload: { unknownKey: 1 } },
      { type: CommandType.PatchMetadata, path: 'a', payload: { value: Number.NaN } },
      { type: CommandType.AppendItem, path: 'items', payload: 'bad' },
      { type: CommandType.AppendItem, path: 'items', payload: { qty: Number.POSITIVE_INFINITY } },
      { type: CommandType.RemoveItem, path: 'items', index: -1 },
      { type: CommandType.RemoveItem, path: 'items', index: 1.5 },
      { type: CommandType.RemoveItem, path: 'items', index: '0' },
    ];

    for (const cmd of invalidCommands) {
      expectProtocolError(() => engine.dispatch(cmd as ActionCommand), ErrorCode.InvalidCommand);
      expectProtocolError(() => engine.preview([cmd as ActionCommand]), ErrorCode.InvalidCommand);
    }

    const invalidPatchMetadataPayloads = [
      { rule: 123 },
      { visibility: null },
      { visibility: { rule: 'a > 0' } },
      { precision: 'SCIENTIFIC' },
      { validations: 'bad' },
    ];
    for (const payload of invalidPatchMetadataPayloads) {
      const cmd = {
        type: CommandType.PatchMetadata,
        path: 'a',
        payload,
      } as unknown as ActionCommand;
      expectProtocolError(() => engine.dispatch(cmd), ErrorCode.CompileInvalidMetadata);
      expectProtocolError(() => engine.preview([cmd]), ErrorCode.CompileInvalidMetadata);
    }

    expectProtocolError(() => engine.execute('not-an-array' as unknown as ActionCommand[]), ErrorCode.InvalidCommand);
    expectProtocolError(() => engine.preview('not-an-array' as unknown as ActionCommand[]), ErrorCode.InvalidCommand);

    // State remains completely untouched after rejected commands
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 1 });

    // Standalone TransactionCoordinator also rejects unknown command types
    const coordinator = new TransactionCoordinator(new InMemoryBlackboard());
    coordinator.begin();
    for (const badType of ['BOGUS', 'toString', 'constructor']) {
      expectProtocolError(
        () => coordinator.applyCommand({ type: badType, path: 'a' } as unknown as ActionCommand),
        ErrorCode.InvalidCommand,
      );
    }
    coordinator.rollback();
    engine.destroy();
  });

  it('rejects direct SetValue, Delete, and path-scoped Reset on computed fields while allowing PatchMetadata and subtree Reset', () => {
    const engine = new WtEngine();
    engine.compile({
      'order.price': { value: 10 },
      'order.qty': { value: 2 },
      'order.total': { rule: 'order.price * order.qty' },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 3 },
            unitPrice: { value: 5 },
            lineTotal: { rule: 'qty * unitPrice' },
          },
        },
      },
    });
    engine.appendItem('items');

    let listenerCalls = 0;
    engine.subscribe(() => {
      listenerCalls += 1;
    });

    // Direct writes, deletes, and path-scoped resets on root and item computed fields fail
    expectProtocolError(
      () =>
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'order.total',
          payload: 99,
          origin: CommandOrigin.User,
        }),
      ErrorCode.ReadOnlyComputedField,
    );
    expectProtocolError(
      () =>
        engine.dispatch({
          type: CommandType.Delete,
          path: 'order.total',
          origin: CommandOrigin.User,
        }),
      ErrorCode.ReadOnlyComputedField,
    );
    expectProtocolError(
      () =>
        engine.dispatch({
          type: CommandType.Reset,
          path: 'order.total',
          payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
          origin: CommandOrigin.User,
        }),
      ErrorCode.ReadOnlyComputedField,
    );
    expectProtocolError(
      () =>
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'items[0].lineTotal',
          payload: 999,
          origin: CommandOrigin.User,
        }),
      ErrorCode.ReadOnlyComputedField,
    );

    // Batch rolls back preceding valid writes when a subsequent command targets a computed field
    expectProtocolError(
      () =>
        engine.batch((dispatch) => {
          dispatch({
            type: CommandType.SetValue,
            path: 'order.price',
            payload: 50,
            origin: CommandOrigin.User,
          });
          dispatch({
            type: CommandType.SetValue,
            path: 'order.total',
            payload: 99,
            origin: CommandOrigin.User,
          });
        }),
      ErrorCode.ReadOnlyComputedField,
    );
    expect(engine.getBlackboard().get('order.price')).toEqual({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('order.total')).toEqual({ kind: 'value', value: 20 });
    expect(listenerCalls).toBe(0);

    // Subtree Reset resets inputs under the prefix and recomputes computed fields cleanly
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'order.price',
      payload: 25,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('order.total')).toEqual({ kind: 'value', value: 50 });

    engine.dispatch({
      type: CommandType.Reset,
      path: 'order',
      payload: { scope: ResetScope.Subtree, mode: ResetMode.ToSchemaDefault },
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('order.price')).toEqual({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('order.total')).toEqual({ kind: 'value', value: 20 });

    // PatchMetadata removing the rule turns a computed field into a writable input field
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'order.total',
      payload: { rule: undefined, value: 99 },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('order.total')).toEqual({ kind: 'value', value: 99 });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'order.total',
      payload: 123,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('order.total')).toEqual({ kind: 'value', value: 123 });

    // PatchMetadata restoring a rule makes it read-only again
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'order.total',
      payload: { rule: 'order.price * order.qty' },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('order.total')).toEqual({ kind: 'value', value: 20 });
    expectProtocolError(
      () =>
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'order.total',
          payload: 456,
          origin: CommandOrigin.User,
        }),
      ErrorCode.ReadOnlyComputedField,
    );

    engine.destroy();
  });

  it('rejects randomized malformed and read-only boundary commands across all entrypoints without mutating state', () => {
    const schema = {
      price: { value: 10 },
      qty: { value: 2 },
      total: { rule: 'price * qty' },
      items: {
        collection: {
          itemSchema: {
            amount: { value: 5 },
            doubled: { rule: 'amount * 2' },
          },
        },
      },
    };

    const invalidCommandArb = fc.oneof(
      fc.record({
        expectedCode: fc.constant(ErrorCode.ReadOnlyComputedField),
        command: fc.oneof(
          fc.record({
            type: fc.constant(CommandType.SetValue),
            path: fc.constantFrom('total', 'items[0].doubled'),
            payload: fc.integer({ min: -50, max: 50 }),
            origin: fc.constant(CommandOrigin.User),
          }),
          fc.record({
            type: fc.constant(CommandType.Delete),
            path: fc.constantFrom('total', 'items[0].doubled'),
            origin: fc.constant(CommandOrigin.User),
          }),
          fc.record({
            type: fc.constant(CommandType.Reset),
            path: fc.constantFrom('total', 'items[0].doubled'),
            origin: fc.constant(CommandOrigin.User),
          }),
        ),
      }),
      fc.record({
        expectedCode: fc.constant(ErrorCode.InvalidCommand),
        command: fc.oneof(
          fc.record({
            type: fc.constant(CommandType.SetValue),
            path: fc.constantFrom('price', 'qty'),
            payload: fc.oneof(
              fc.constant(Number.NaN),
              fc.constant(Number.POSITIVE_INFINITY),
              fc.constant(Number.NEGATIVE_INFINITY),
              fc.record({ nested: fc.integer() }),
            ),
            origin: fc.constant(CommandOrigin.User),
          }),
          fc.record({
            type: fc.constant(CommandType.PatchMetadata),
            path: fc.constant('price'),
            payload: fc.oneof(fc.record({ unknownKey: fc.boolean() }), fc.record({ bogusFlag: fc.string() })),
            origin: fc.constant(CommandOrigin.System),
          }),
          fc.record({
            type: fc.constant(CommandType.RemoveItem),
            path: fc.constant('items'),
            index: fc.integer({ min: -20, max: -1 }),
            origin: fc.constant(CommandOrigin.User),
          }),
        ),
      }),
    );

    fc.assert(
      fc.property(
        invalidCommandArb,
        fc.constantFrom('dispatch', 'execute', 'batch', 'preview'),
        ({ expectedCode, command }, entry) => {
          const engine = new WtEngine();
          engine.compile(schema);
          engine.appendItem('items', { amount: 7 });

          let emissions = 0;
          engine.subscribe(() => {
            emissions += 1;
          });

          const beforeSnapshot = engine.getBlackboard().snapshot();
          const beforeExport = engine.exportState();
          const beforeRows = engine.getCollectionRows('items');
          const beforeSchema = engine.getSchema();

          const typedCommand = command as unknown as ActionCommand;
          expectProtocolError(() => {
            if (entry === 'dispatch') {
              engine.dispatch(typedCommand);
            } else if (entry === 'execute') {
              engine.execute([
                {
                  type: CommandType.SetValue,
                  path: 'price',
                  payload: 99,
                  origin: CommandOrigin.User,
                },
                typedCommand,
              ]);
            } else if (entry === 'batch') {
              engine.batch((dispatch) => {
                dispatch({
                  type: CommandType.AppendItem,
                  path: 'items',
                  payload: { amount: 11 },
                  origin: CommandOrigin.User,
                });
                dispatch(typedCommand);
              });
            } else {
              engine.preview([typedCommand]);
            }
          }, expectedCode);

          expect(emissions).toBe(0);
          expect(engine.getBlackboard().snapshot()).toEqual(beforeSnapshot);
          expect(engine.exportState()).toEqual(beforeExport);
          expect(engine.getCollectionRows('items')).toEqual(beforeRows);
          expect(engine.getSchema()).toEqual(beforeSchema);

          engine.destroy();
        },
      ),
      { numRuns: 50 },
    );
  });

  it('rejects collection fields that define value or rule at compile time', () => {
    const topValueEngine = new WtEngine();
    expectProtocolError(
      () =>
        topValueEngine.compile({
          items: {
            value: [],
            collection: { itemSchema: { qty: { value: 1 } } },
          },
        }),
      ErrorCode.CompileInvalidMetadata,
    );

    const topRuleEngine = new WtEngine();
    expectProtocolError(
      () =>
        topRuleEngine.compile({
          items: {
            rule: '1',
            collection: { itemSchema: { qty: { value: 1 } } },
          },
        }),
      ErrorCode.CompileInvalidMetadata,
    );

    const nestedEngine = new WtEngine();
    expectProtocolError(
      () =>
        nestedEngine.compile({
          groups: {
            collection: {
              itemSchema: {
                items: {
                  value: [],
                  collection: { itemSchema: { qty: { value: 1 } } },
                },
              },
            },
          },
        }),
      ErrorCode.CompileInvalidMetadata,
    );
  });

  it('rejects undeclared-path writes, deletes, path resets, and scalar writes to collection roots across entrypoints', () => {
    const engine = new WtEngine();
    engine.compile({
      'order.price': { value: 10 },
      'order.total': { rule: 'order.price * 2' },
      items: { collection: { itemSchema: { qty: { value: 1 } } } },
    });

    const beforeExport = engine.exportState();
    const beforeSnapshot = engine.getBlackboard().snapshot();

    const rejectedCommands: ActionCommand[] = [
      {
        type: CommandType.SetValue,
        path: 'ghostField',
        payload: 42,
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.SetValue,
        path: 'items',
        payload: 'scalar',
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.Delete,
        path: 'ghostField',
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.Delete,
        path: 'items',
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.Reset,
        path: 'ghostField',
        payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.Reset,
        path: 'items',
        payload: { scope: ResetScope.Path, mode: ResetMode.Delete },
        origin: CommandOrigin.User,
      },
      {
        type: CommandType.PatchMetadata,
        path: 'items',
        payload: { value: [] },
        origin: CommandOrigin.System,
      },
      {
        type: CommandType.PatchMetadata,
        path: 'items',
        payload: { rule: '1' },
        origin: CommandOrigin.System,
      },
    ];

    for (const cmd of rejectedCommands) {
      expectProtocolError(() => engine.dispatch(cmd), ErrorCode.InvalidCommand);
      expectProtocolError(() => engine.execute([cmd]), ErrorCode.InvalidCommand);
      expectProtocolError(
        () =>
          engine.batch((dispatch) => {
            dispatch({
              type: CommandType.SetValue,
              path: 'order.price',
              payload: 99,
              origin: CommandOrigin.User,
            });
            dispatch(cmd);
          }),
        ErrorCode.InvalidCommand,
      );
      expectProtocolError(() => engine.preview([cmd]), ErrorCode.InvalidCommand);
    }

    expect(engine.exportState()).toEqual(beforeExport);
    expect(engine.getBlackboard().snapshot()).toEqual(beforeSnapshot);

    // Dotted parent subtree resets remain supported when leaf paths live in flat schema
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'order.price',
      payload: 25,
      origin: CommandOrigin.User,
    });
    const resetCs = engine.dispatch({
      type: CommandType.Reset,
      path: 'order',
      payload: { scope: ResetScope.Subtree, mode: ResetMode.ToSchemaDefault },
      origin: CommandOrigin.User,
    });
    expect(resetCs.deletedPaths).not.toContain('order');
    expect(engine.getBlackboard().get('order.price')).toEqual({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('order.total')).toEqual({ kind: 'value', value: 20 });

    // Collection subtree reset matches bracket paths while leaving collection root intact
    engine.appendItem('items', { qty: 5 });
    const collectionResetCs = engine.dispatch({
      type: CommandType.Reset,
      path: 'items',
      payload: { scope: ResetScope.Subtree, mode: ResetMode.ToSchemaDefault },
      origin: CommandOrigin.User,
    });
    expect(collectionResetCs.deletedPaths).not.toContain('items');
    expect(engine.getBlackboard().get('items[0].qty')).toEqual({ kind: 'value', value: 1 });

    engine.destroy();
  });
});
