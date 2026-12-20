import { describe, expect, it } from 'vitest';

import {
  ArityKind,
  CommandOrigin,
  CommandType,
  DependencyGraph,
  WtEngine,
  WtValidation,
  EngineHistory,
  ErrorCode,
  InMemoryBlackboard,
  SchemaLintCode,
  SchemaTransform,
  TransactionCoordinator,
  applyMigrations,
  lintSchema,
  type EngineValue,
  type IBlackboard,
  type ReadonlyBlackboard,
  type WtField,
} from '../src';
import { expectProtocolError } from './expect-protocol-error';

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
      expectProtocolError(() => engine.compile({ amount: { value } }), ErrorCode.CompileInvalidMetadata);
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
    [{ validations: [{ rule: 'true', message: 'test', severity: 'silent' }] }, SchemaLintCode.InvalidFieldMetadata],
  ])('reports malformed schema metadata %j as a protocol error', (metadata, code) => {
    const schema = { x: metadata as unknown as WtField };
    expect(lintSchema(schema).issues).toContainEqual(expect.objectContaining({ severity: 'error', code, path: 'x' }));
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
    expect(lintSchema(schema).issues).toContainEqual(expect.objectContaining({ severity: 'error', code, path: 'a' }));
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
    expectProtocolError(() => engine.importState({ version: 1, values: {}, errors: {} }), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.appendItem('items'), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.removeItem('items', 0), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => engine.removeItemByKey('items', 'row-1'), ErrorCode.EngineNotCompiled);
    expectProtocolError(() => history.attach(), ErrorCode.EngineNotCompiled);
  });

  it('throws typed compile errors for syntax, undefined identifier, and cycles', () => {
    const syntaxEngine = new WtEngine();
    expectProtocolError(() => syntaxEngine.compile({ a: { rule: '' } }), ErrorCode.CompileInvalidSyntax);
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

    expectProtocolError(() => engine.appendItem('notACollection'), ErrorCode.CompileInvalidMetadata);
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
    type AssertEngineReadonly = 'set' extends keyof ReturnType<WtEngine['getBlackboard']> ? never : true;
    const noSet: AssertNoSet = true;
    const noDelete: AssertNoDelete = true;
    const engineReadonly: AssertEngineReadonly = true;
    expect(noSet && noDelete && engineReadonly).toBe(true);

    expectProtocolError(() => blackboard.set('a', { kind: 'value', value: 2 }), ErrorCode.ReadOnlyBlackboard);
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
      () => engine.registerFunction('DOUBLE', { kind: ArityKind.Exact, count: 1 }, ([v]) => Number(v) * 2),
      ErrorCode.DuplicateFunction,
    );
    expectProtocolError(() => validation.registerValidator('   ', () => true), ErrorCode.InvalidValidatorName);

    engine.compile({ a: { value: 1 } });
    expectProtocolError(
      () => engine.registerFunction('TRIPLE', { kind: ArityKind.Exact, count: 1 }, ([v]) => Number(v) * 3),
      ErrorCode.RegistryFrozen,
    );

    const transform = new SchemaTransform();
    expectProtocolError(() => transform.transform({ version: '', fields: {} }), ErrorCode.InvalidSchemaVersion);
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
});
