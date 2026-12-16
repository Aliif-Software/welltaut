import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  ArityKind,
  CommandOrigin,
  CommandType,
  DependencyGraph,
  WtEngine,
  WtProtocolError,
  WtValidation,
  EngineHistory,
  ErrorCode,
  InMemoryBlackboard,
  ResetMode,
  ResetScope,
  SchemaLintCode,
  SchemaTransform,
  TransactionCoordinator,
  applyMigrations,
  lintSchema,
  type ActionCommand,
  type EngineValue,
  type IBlackboard,
  type ReadonlyBlackboard,
  type WtField,
} from '../src';

function expectProtocolError(fn: () => unknown, code: ErrorCode, messageMatch?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WtProtocolError);
  const protocolError = caught as WtProtocolError;
  expect(protocolError.code).toBe(code);
  if (messageMatch) {
    expect(protocolError.message).toMatch(messageMatch);
  }
}

describe('Unified WtProtocolError contract', () => {
  it('rejects invalid defaults before cloning or replacing the current schema', () => {
    const engine = new WtEngine();
    const shared = [1, 2];
    engine.compile({ stable: { value: [shared, shared] } });
    const before = engine.exportState();
    const cyclic: EngineValue[] = [];
    cyclic.push(cyclic);
    const sparse: number[] = [];
    sparse[1] = 2;
    const inherited: number[] = [];
    inherited.length = 1;
    Object.setPrototypeOf(inherited, [1]);
    for (const value of [Number.POSITIVE_INFINITY, [[Number.NaN]], [sparse], inherited, cyclic]) {
      const schema = { rows: { collection: { itemSchema: { amount: { value } } } } };
      expect(lintSchema(schema).issues).toContainEqual(
        expect.objectContaining({
          severity: 'error',
          code: SchemaLintCode.InvalidDefaultValue,
          path: 'rows[*].amount',
        }),
      );
      expectProtocolError(() => engine.compile(schema), ErrorCode.CompileInvalidMetadata);
      expectProtocolError(
        () => engine.compile({ amount: { value } }),
        ErrorCode.CompileInvalidMetadata,
      );
      expectProtocolError(
        () => engine.dispatch({ type: CommandType.SetValue, path: 'stable', payload: value }),
        ErrorCode.InvalidCommand,
      );
      expect(engine.exportState()).toEqual(before);
    }
    engine.destroy();
  });

  it.each([
    [null, SchemaLintCode.InvalidFieldMetadata],
    [{ group: 'false' }, SchemaLintCode.InvalidGroupField],
    [{ collection: {} }, SchemaLintCode.InvalidCollectionField],
    [{ validations: 'invalid' }, SchemaLintCode.InvalidFieldMetadata],
    [{ validations: [null] }, SchemaLintCode.InvalidFieldMetadata],
    [
      { validations: [{ rule: 'true', message: 'test', severity: 'silent' }] },
      SchemaLintCode.InvalidFieldMetadata,
    ],
  ])('reports malformed schema metadata %j as a protocol error', (metadata, code) => {
    const schema = { x: metadata as unknown as WtField };
    expect(lintSchema(schema).issues).toContainEqual(
      expect.objectContaining({ severity: 'error', code, path: 'x' }),
    );
    expectProtocolError(() => new WtEngine().compile(schema), ErrorCode.CompileInvalidMetadata);
  });

  it.each([
    [{ precision: 'SCIENTIFIC' }, SchemaLintCode.InvalidPrecision],
    [{ visibility: { rule: 'false' } }, SchemaLintCode.InvalidVisibilityBehavior],
    [{ visibility: { rule: 'true', onHide: 'bogus' } }, SchemaLintCode.InvalidVisibilityBehavior],
    [{ visibility: null }, SchemaLintCode.InvalidVisibilityBehavior],
  ])('checks metadata %o during lint, compile and patch', (metadata, code) => {
    const engine = new WtEngine();
    engine.compile({ a: {} });
    const schema = { a: metadata as unknown as WtField };
    expect(lintSchema(schema).issues).toContainEqual(
      expect.objectContaining({ severity: 'error', code, path: 'a' }),
    );
    expectProtocolError(() => engine.compile(schema), ErrorCode.CompileInvalidMetadata);
    expectProtocolError(
      () => engine.dispatch({ type: CommandType.PatchMetadata, path: 'a', payload: schema.a }),
      ErrorCode.CompileInvalidMetadata,
    );
    engine.destroy();
  });

  it('throws EngineNotCompiled across uncompiled engine and history operations', () => {
    const engine = new WtEngine();
    const history = new EngineHistory(engine);

    expectProtocolError(
      () =>
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'a',
          payload: 1,
          origin: CommandOrigin.User,
        }),
      ErrorCode.EngineNotCompiled,
      /Engine not compiled/,
    );
    expectProtocolError(() => engine.batch(() => {}), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.execute([]), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.isFieldVisible('a'), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.evaluateVisibility(), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.explain('a'), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.exportState(), ErrorCode.EngineNotCompiled);
    expectProtocolError(
      () => engine.importState({ version: 1, values: {}, errors: {} }),
      ErrorCode.EngineNotCompiled,
    );
    expectProtocolError(() => engine.appendItem('items'), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.removeItem('items', 0), ErrorCode.EngineNotCompiled);
    expectProtocolError(
      () => engine.removeItemByKey('items', 'row-1'),
      ErrorCode.EngineNotCompiled,
    );
    expectProtocolError(() => history.attach(), ErrorCode.EngineNotCompiled);
  });

  it('throws typed compile errors for syntax, undefined identifier, and cycles', () => {
    const syntaxEngine = new WtEngine();
    expectProtocolError(
      () => syntaxEngine.compile({ a: { rule: '' } }),
      ErrorCode.CompileInvalidSyntax,
    );
    expectProtocolError(
      () => syntaxEngine.compile({ a: { value: 1 }, b: { rule: 'a +' } }),
      ErrorCode.CompileInvalidSyntax,
    );

    const undefEngine = new WtEngine();
    expectProtocolError(
      () => undefEngine.compile({ b: { rule: 'missing + 1' } }),
      ErrorCode.CompileUndefinedIdentifier,
    );

    const cycleEngine = new WtEngine();
    expectProtocolError(
      () => cycleEngine.compile({ a: { rule: 'b + 1' }, b: { rule: 'a + 1' } }),
      ErrorCode.CompileCycleDetected,
    );

    const graph = new DependencyGraph();
    graph.register('a', ['b']);
    graph.register('b', ['a']);
    expectProtocolError(() => graph.getExecutionPlan(['a']), ErrorCode.CompileCycleDetected);
  });

  it('throws typed metadata, state version, and read-only blackboard errors', () => {
    const engine = new WtEngine();
    engine.compile({ a: { value: 1 } });

    expectProtocolError(
      () =>
        engine.importState({
          version: 99 as unknown as 1,
          values: {},
          errors: {},
        }),
      ErrorCode.UnsupportedStateVersion,
      /Unsupported state version/,
    );

    expectProtocolError(
      () => engine.appendItem('notACollection'),
      ErrorCode.CompileInvalidMetadata,
    );
    expectProtocolError(
      () =>
        engine.dispatch({
          type: CommandType.PatchMetadata,
          path: 'a',
          payload: { rule: '' },
          origin: CommandOrigin.User,
        }),
      ErrorCode.CompileInvalidMetadata,
    );

    const blackboard = engine.getBlackboard() as unknown as IBlackboard;
    type AssertNoSet = 'set' extends keyof ReadonlyBlackboard ? never : true;
    type AssertNoDelete = 'delete' extends keyof ReadonlyBlackboard ? never : true;
    type AssertEngineReadonly = 'set' extends keyof ReturnType<WtEngine['getBlackboard']>
      ? never
      : true;
    const noSet: AssertNoSet = true;
    const noDelete: AssertNoDelete = true;
    const engineReadonly: AssertEngineReadonly = true;
    expect(noSet && noDelete && engineReadonly).toBe(true);

    expectProtocolError(
      () => blackboard.set('a', { kind: 'value', value: 2 }),
      ErrorCode.ReadOnlyBlackboard,
    );
    expectProtocolError(() => blackboard.delete('a'), ErrorCode.ReadOnlyBlackboard);

    // Returned ValueNode objects and nested array values are cloned and deeply frozen.
    const arrEngine = new WtEngine();
    arrEngine.compile({ tags: { value: ['initial'] } });
    const returnedNode = arrEngine.getBlackboard().get('tags');
    expect(Object.isFrozen(returnedNode)).toBe(true);
    if (returnedNode?.kind === 'value' && Array.isArray(returnedNode.value)) {
      expect(Object.isFrozen(returnedNode.value)).toBe(true);
      expect(() => (returnedNode.value as string[]).push('mutated')).toThrow(TypeError);
    }
    expect(arrEngine.getBlackboard().get('tags')).toEqual({
      kind: 'value',
      value: ['initial'],
    });
    const snapshotNode = arrEngine.getBlackboard().snapshot()['tags'];
    expect(Object.isFrozen(snapshotNode)).toBe(true);
    if (snapshotNode?.kind === 'value' && Array.isArray(snapshotNode.value)) {
      expect(Object.isFrozen(snapshotNode.value)).toBe(true);
      expect(() => (snapshotNode.value as string[]).push('mutated-snapshot')).toThrow(TypeError);
    }
    expect(arrEngine.getBlackboard().get('tags')).toEqual({
      kind: 'value',
      value: ['initial'],
    });
    arrEngine.destroy();
  });

  it('throws typed transaction coordinator misuse errors', () => {
    const coordinator = new TransactionCoordinator(new InMemoryBlackboard());

    expectProtocolError(() => coordinator.commit(), ErrorCode.NoActiveTransaction);
    expectProtocolError(() => coordinator.rollback(), ErrorCode.NoActiveTransaction);
    expectProtocolError(
      () =>
        coordinator.applyCommand({
          type: CommandType.SetValue,
          path: 'a',
          payload: 1,
          origin: CommandOrigin.User,
        }),
      ErrorCode.NoActiveTransaction,
    );

    coordinator.begin();
    expectProtocolError(() => coordinator.begin(), ErrorCode.TransactionAlreadyActive);
    coordinator.rollback();
  });

  it('throws typed registry, validator, schema transform, migration, and derivation errors', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.registerFunction('DOUBLE', { kind: ArityKind.Exact, count: 1 }, ([v]) => Number(v) * 2);

    expectProtocolError(
      () =>
        engine.registerFunction(
          'DOUBLE',
          { kind: ArityKind.Exact, count: 1 },
          ([v]) => Number(v) * 2,
        ),
      ErrorCode.DuplicateFunction,
    );
    expectProtocolError(
      () => validation.registerValidator('   ', () => true),
      ErrorCode.InvalidValidatorName,
    );

    engine.compile({ a: { value: 1 } });
    expectProtocolError(
      () =>
        engine.registerFunction(
          'TRIPLE',
          { kind: ArityKind.Exact, count: 1 },
          ([v]) => Number(v) * 3,
        ),
      ErrorCode.RegistryFrozen,
    );

    const transform = new SchemaTransform();
    expectProtocolError(
      () => transform.transform({ version: '', fields: {} }),
      ErrorCode.InvalidSchemaVersion,
    );
    expectProtocolError(
      () =>
        transform.transform({
          version: '1.0',
          fields: { 'bad.key': { type: 'text', value: '' } },
        }),
      ErrorCode.CompileInvalidMetadata,
    );
    expectProtocolError(
      () =>
        transform.transform({
          version: '1.0',
          fields: { items: { type: 'collection', collection: { itemSchema: 'MissingRef' } } },
        }),
      ErrorCode.CompileInvalidMetadata,
    );

    expectProtocolError(
      () => applyMigrations({ version: 1, values: {}, errors: {} }, {}, '2.0', []),
      ErrorCode.MigrationError,
    );

    const pluginEngine = new WtEngine();
    pluginEngine.registerPlugin({
      name: 'infinite-derive',
      init() {},
      deriveCommands(cmd) {
        if (cmd.type === CommandType.SetValue) {
          return [
            {
              type: CommandType.SetValue,
              path: 'a',
              payload: Number(cmd.payload) + 1,
              origin: CommandOrigin.System,
            },
          ];
        }
        return [];
      },
      onDestroy() {},
    });
    pluginEngine.compile({ a: { value: 0 } });
    expectProtocolError(
      () =>
        pluginEngine.dispatch({
          type: CommandType.SetValue,
          path: 'a',
          payload: 1,
          origin: CommandOrigin.User,
        }),
      ErrorCode.MaxDerivationPassesExceeded,
    );
  });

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

    expectProtocolError(
      () => engine.execute('not-an-array' as unknown as ActionCommand[]),
      ErrorCode.InvalidCommand,
    );
    expectProtocolError(
      () => engine.preview('not-an-array' as unknown as ActionCommand[]),
      ErrorCode.InvalidCommand,
    );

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
            payload: fc.oneof(
              fc.record({ unknownKey: fc.boolean() }),
              fc.record({ bogusFlag: fc.string() }),
            ),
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
    expectProtocolError(
      () => totalLimited.appendItem('first', { v: 30 }),
      ErrorCode.CollectionLimitExceeded,
    );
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
    expectProtocolError(
      () => indexLimited.appendItem('items', { qty: 3 }),
      ErrorCode.CollectionLimitExceeded,
    );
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
      expectProtocolError(
        () => replaceEngine.importState(badImport),
        ErrorCode.CollectionLimitExceeded,
      );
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
    expect(dottedNestedEngine.getCollectionRows('customer.orders').map((r) => r.index)).toEqual([
      0,
    ]);
    expect(
      dottedNestedEngine.getCollectionRows('customer.orders[0].lines').map((r) => r.index),
    ).toEqual([1]);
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
