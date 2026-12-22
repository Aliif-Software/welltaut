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
import { getAdapterSnapshot } from '../src/adapter';
import { MigrationPolicyKind } from '../src/constants';
import { isValidEngineValue } from '../src/core/field-guards';
import { renamePath } from '../src/core/migration';
import { PrecisionMode } from '../src/core/model';
import { cloneValueNode } from '../src/core/schema-validator';
import { cloneValue, valuesEqual } from '../src/core/transaction';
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

  it('validates custom function return values at runtime', () => {
    const engine = new WtEngine();
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    const cases: readonly [string, () => unknown, ErrorCode][] = [
      ['RET_OBJ', () => ({ a: 1 }), ErrorCode.EvalTypeMismatch],
      ['RET_UNDEF', () => undefined, ErrorCode.EvalTypeMismatch],
      ['RET_FN', () => () => 1, ErrorCode.EvalTypeMismatch],
      ['RET_SYM', () => Symbol('x'), ErrorCode.EvalTypeMismatch],
      ['RET_BIGINT', () => 1n, ErrorCode.EvalTypeMismatch],
      ['RET_CYCLIC', () => cyclic, ErrorCode.EvalTypeMismatch],
      ['RET_NAN', () => Number.NaN, ErrorCode.EvalNumericOverflow],
      ['RET_INF', () => Number.POSITIVE_INFINITY, ErrorCode.EvalNumericOverflow],
      ['RET_ARR_NAN', () => [1, Number.NaN], ErrorCode.EvalNumericOverflow],
    ];
    for (const [name, fn] of cases) {
      engine.registerFunction(name, { kind: ArityKind.Exact, count: 0 }, () => fn() as never);
    }
    const schema: Record<string, { rule: string }> = {};
    for (const [name] of cases) {
      schema[name] = { rule: `${name}()` };
    }
    engine.compile(schema);
    for (const [name, , code] of cases) {
      const node = engine.getBlackboard().get(name);
      expect(node).toMatchObject({ kind: 'error', error: { code } });
    }
    engine.destroy();
  });

  it('handles deep chains, wide DAG arrays, cycles, live batch imports, and decimal node clones', () => {
    // Iterative isValidEngineValue on wide DAG array (2^24 leaves if not memoized) and depth-5000 array
    let dag: unknown = 1;
    for (let i = 0; i < 24; i += 1) dag = [dag, dag];
    expect(isValidEngineValue(dag)).toBe(true);

    let deep: unknown = 1;
    for (let i = 0; i < 5000; i += 1) deep = [deep];
    expect(isValidEngineValue(deep)).toBe(true);
    expect(() => cloneValue(deep)).not.toThrow();

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expectProtocolError(() => cloneValue(cyclic), ErrorCode.InvalidCommand);

    // Iterative Tarjan cycle detection on 5000-node reverse chain
    const graph = new DependencyGraph();
    for (let i = 0; i < 5000; i += 1) graph.register(`f${i}`, [`f${i + 1}`]);
    expect(graph.detectCycles()).toEqual([]);

    // Iterative command snapshot in queued reentrant dispatch
    const queueEngine = new WtEngine();
    queueEngine.compile({ a: { value: 0 }, deep: { value: 0 } });
    const stop = queueEngine.subscribe(() => {
      stop();
      queueEngine.dispatch({ type: CommandType.SetValue, path: 'deep', payload: deep as EngineValue });
    });
    queueEngine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 1 });
    const deepNode = queueEngine.getBlackboard().get('deep');
    expect(deepNode?.kind).toBe('value');
    let cursor: unknown = deepNode?.kind === 'value' ? deepNode.value : undefined;
    let depth = 0;
    while (Array.isArray(cursor)) {
      depth += 1;
      cursor = cursor[0];
    }
    expect(depth).toBe(5000);
    expect(cursor).toBe(1);
    queueEngine.destroy();

    // importState() inside batch() sees live staged rows after RemoveItem
    const importEngine = new WtEngine();
    importEngine.compile({
      items: { collection: { itemSchema: { name: { value: '' } } } },
    });
    importEngine.appendItem('items', { name: 'first' });
    importEngine.appendItem('items', { name: 'second' });
    const saved = importEngine.exportState();
    const firstRow = saved.rowKeys.items?.[0];
    const firstKey = saved.order.items?.[0];
    if (!firstRow || !firstKey) throw new Error('Expected saved row entry');
    importEngine.batch((send) => {
      send({ type: CommandType.RemoveItem, path: 'items', index: 1 });
      importEngine.importState({
        ...saved,
        values: { 'items[0].name': 'updated' },
        rowKeys: { items: [firstRow] },
        order: { items: [firstKey] },
      });
    });
    expect(importEngine.exportState().values['items[0].name']).toBe('updated');
    expect(importEngine.getCollectionRows('items')).toHaveLength(1);
    importEngine.destroy();

    // cloneValueNode preserves decimal shape metadata
    const node = cloneValueNode({
      kind: 'value',
      value: ['1.20'],
      decimal: [true],
    });
    expect(node).toEqual({ kind: 'value', value: ['1.20'], decimal: [true] });

    // Deep 5000-level array commit equality, exportState(), and EngineHistory.attach()
    const deepCopy = cloneValue(deep);
    expect(valuesEqual(deep, deepCopy)).toBe(true);
    const deepEngine = new WtEngine();
    deepEngine.compile({ a: { value: 0 }, deep: { value: 0 } });
    const history = new EngineHistory(deepEngine);
    history.attach();
    let commits = 0;
    const stopDeep = deepEngine.subscribe(() => {
      commits += 1;
    });
    deepEngine.batch((send) => {
      send({ type: CommandType.SetValue, path: 'a', payload: 1 });
      send({ type: CommandType.SetValue, path: 'deep', payload: deep as EngineValue });
    });
    deepEngine.batch((send) => {
      send({ type: CommandType.SetValue, path: 'a', payload: 2 });
      send({ type: CommandType.SetValue, path: 'deep', payload: deepCopy as EngineValue });
    });
    stopDeep();
    expect(commits).toBe(2);
    expect(deepEngine.exportState().values.a).toBe(2);
    expect(history.getSnapshot().canUndo).toBe(true);
    history.detach();
    deepEngine.destroy();

    // TransactionCoordinator.commit() does not apply earlier writes when building the ChangeSet throws
    const bb = new InMemoryBlackboard();
    bb.set('a', { kind: 'value', value: 1 });
    bb.set('b', { kind: 'value', value: 2 });
    const originalGet = bb.get.bind(bb);
    let failOnB = false;
    bb.get = (path: string) => {
      if (failOnB && path === 'b') throw new Error('commit failure');
      return originalGet(path);
    };
    const tx = new TransactionCoordinator(bb);
    tx.begin();
    tx.stageNode('a', { kind: 'value', value: 10 });
    tx.stageNode('b', { kind: 'value', value: 20 });
    failOnB = true;
    expect(() => tx.commit()).toThrow('commit failure');
    expect(tx.isActive()).toBe(true);
    expect(bb.get('a')).toEqual({ kind: 'value', value: 1 });
    tx.rollback();
    expect(tx.isActive()).toBe(false);
    failOnB = false;
    expect(bb.get('b')).toEqual({ kind: 'value', value: 2 });

    // Custom IBlackboard mutating before throwing mid-commit restores all writes and deletes
    const atomicBb = new InMemoryBlackboard();
    atomicBb.set('k1', { kind: 'value', value: 'old1' });
    atomicBb.set('k2', { kind: 'value', value: 'old2' });
    atomicBb.set('del1', { kind: 'value', value: 'keep1' });
    atomicBb.set('del2', { kind: 'value', value: 'keep2' });
    const origSet = atomicBb.set.bind(atomicBb);
    const origDel = atomicBb.delete.bind(atomicBb);
    let throwOnSet2 = false;
    let throwOnDel2 = false;
    atomicBb.set = (path, value) => {
      origSet(path, value);
      if (throwOnSet2 && path === 'k2') throw new Error('set boom');
    };
    atomicBb.delete = (path) => {
      origDel(path);
      if (throwOnDel2 && path === 'del2') throw new Error('del boom');
    };
    const atomicTx = new TransactionCoordinator(atomicBb);
    atomicTx.begin();
    atomicTx.stageNode('k1', { kind: 'value', value: 'new1' });
    atomicTx.stageNode('k2', { kind: 'value', value: 'new2' });
    throwOnSet2 = true;
    expect(() => atomicTx.commit()).toThrow('set boom');
    atomicTx.rollback();
    throwOnSet2 = false;
    expect(atomicBb.get('k1')).toEqual({ kind: 'value', value: 'old1' });
    expect(atomicBb.get('k2')).toEqual({ kind: 'value', value: 'old2' });
    atomicTx.begin();
    atomicTx.stageNode('k1', { kind: 'value', value: 'new1' });
    atomicTx.stageDeletion('del1');
    atomicTx.stageDeletion('del2');
    throwOnDel2 = true;
    expect(() => atomicTx.commit()).toThrow('del boom');
    atomicTx.rollback();
    throwOnDel2 = false;
    expect(atomicBb.get('k1')).toEqual({ kind: 'value', value: 'old1' });
    expect(atomicBb.get('del1')).toEqual({ kind: 'value', value: 'keep1' });
    expect(atomicBb.get('del2')).toEqual({ kind: 'value', value: 'keep2' });

    // DAG arrays (depth 30) and deep 5000-level arrays across evaluator, Decimal, SchemaTransform, and history
    let wideDag: EngineValue = [1, 2];
    for (let i = 0; i < 30; i += 1) wideDag = [wideDag, wideDag];
    const dagEngine = new WtEngine();
    dagEngine.compile({ arr: { value: wideDag }, copy: { rule: 'arr' } });
    expect(Array.isArray(dagEngine.exportState().values.arr)).toBe(true);
    dagEngine.destroy();

    const evalDeepEngine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const evalDeepVal = new WtValidation(evalDeepEngine);
    evalDeepEngine.registerFunction('ID_ARR', { kind: ArityKind.Exact, count: 1 }, ([v]) => v ?? null);
    evalDeepEngine.registerFunction('HUGE_SPARSE', { kind: ArityKind.Exact, count: 0 }, () => {
      const sparseArr: unknown[] = [];
      sparseArr.length = 1e9;
      return sparseArr as never;
    });
    evalDeepEngine.compile({
      arr: { value: [] },
      copy: { rule: 'arr' },
      viaFn: { rule: 'ID_ARR(arr)' },
      sparse: { rule: 'HUGE_SPARSE()' },
      nestedArr: { value: [[1]] },
      needle: { value: [1] },
      nestedContains: { rule: 'CONTAINS(nestedArr, needle)' },
      checked: {
        value: [],
        validations: [{ rule: 'LEN(value) > 0', message: 'Non-empty' }],
      },
    });
    expect(evalDeepEngine.getBlackboard().get('sparse')).toMatchObject({
      kind: 'error',
      error: { code: ErrorCode.EvalTypeMismatch },
    });
    expect(evalDeepEngine.getBlackboard().get('nestedContains')).toEqual({ kind: 'value', value: true });
    evalDeepEngine.dispatch({ type: CommandType.SetValue, path: 'arr', payload: deep as EngineValue });
    const deepHist = new EngineHistory(evalDeepEngine);
    deepHist.attach();
    deepHist.migrate({ kind: MigrationPolicyKind.Transform, transform: (s) => s });
    expect(evalDeepVal.getFieldSlice('arr').value).toBeTruthy();
    expect(() => evalDeepVal.validateFieldValue('checked', deep as EngineValue)).not.toThrow();
    deepHist.detach();
    evalDeepVal.destroy();
    evalDeepEngine.destroy();

    // SchemaTransform handles 5000-level arrays and wide DAGs cleanly
    const deepTransform = new SchemaTransform();
    const transformed = deepTransform.transform({
      version: '1.0',
      fields: {
        d: { type: 'text', value: deep as EngineValue },
        dag: { type: 'text', value: wideDag },
      },
    });
    expect(Array.isArray(transformed.coreSchema.d?.value)).toBe(true);

    // valuesEqual handles -0 vs 0, sparse holes, RegExp, Map, Set
    expect(valuesEqual(0, -0)).toBe(true);
    const holey: unknown[] = [];
    holey[1] = 1;
    expect(valuesEqual(holey, [undefined, 1])).toBe(false);
    expect(valuesEqual(/a/, /b/)).toBe(false);
    expect(valuesEqual(new Map([['a', 1]]), new Map())).toBe(false);
    const cyclicMapA = new Map<string, unknown>();
    const cyclicMapB = new Map<string, unknown>();
    cyclicMapA.set('self', cyclicMapA);
    cyclicMapB.set('self', cyclicMapB);
    expect(valuesEqual(cyclicMapA, cyclicMapB)).toBe(true);
    cyclicMapB.set('extra', 1);
    expect(valuesEqual(cyclicMapA, cyclicMapB)).toBe(false);

    // -0 write to 0 clears draft and -0 PatchMetadata is treated as an unchanged metadata write
    const zeroEngine = new WtEngine();
    const zeroVal = new WtValidation(zeroEngine);
    zeroEngine.compile({ x: { value: 0 } });
    const zeroHist = new EngineHistory(zeroEngine);
    zeroHist.attach();
    zeroVal.setDraft('x', { text: 'bad', message: 'Invalid' });
    const schemaBefore = getAdapterSnapshot(zeroEngine, zeroVal).schema;
    zeroEngine.dispatch({ type: CommandType.PatchMetadata, path: 'x', payload: { value: -0 } });
    expect(getAdapterSnapshot(zeroEngine, zeroVal).schema).toBe(schemaBefore);
    expect(zeroHist.getSnapshot().canUndo).toBe(false);
    expect(zeroVal.getDrafts().has('x')).toBe(false);
    zeroHist.detach();
    zeroVal.destroy();
    zeroEngine.destroy();

    // V1 migrate rejects invalid value, renamePath rejects parent collision, AppendItem rejects computed override
    const migEngine = new WtEngine();
    migEngine.compile({ x: { value: 1 } });
    const migHist = new EngineHistory(migEngine);
    migHist.attach();
    migEngine.dispatch({ type: CommandType.SetValue, path: 'x', payload: 2 });
    expectProtocolError(
      () =>
        migHist.migrate({
          kind: MigrationPolicyKind.Transform,
          transform: () => ({ version: 1, values: { x: Number.NaN }, errors: {} }),
        }),
      ErrorCode.MigrationError,
    );
    migHist.detach();
    migEngine.destroy();

    expectProtocolError(
      () =>
        renamePath(
          {
            version: 2,
            values: { 'old.a': 1, leaf: 42 },
            errors: {},
            rowKeys: {},
            order: {},
            presentContainers: ['old'],
          },
          'old.a',
          'leaf.a',
        ),
      ErrorCode.MigrationError,
    );

    const colEngine = new WtEngine();
    colEngine.compile({
      items: { collection: { itemSchema: { qty: { value: 1 }, total: { rule: 'qty * 2' } } } },
    });
    expectProtocolError(() => colEngine.appendItem('items', { total: 999 }), ErrorCode.ReadOnlyComputedField);
    expectProtocolError(
      () =>
        colEngine.importState({
          version: 2,
          values: {},
          errors: {
            'items[0].qty': {
              code: ErrorCode.EvalTypeMismatch,
              message: 'bad',
              dependencyChain: 'nope' as unknown as string[],
            },
          },
          rowKeys: {},
          order: {},
          presentContainers: [],
        }),
      ErrorCode.InvalidCommand,
    );
    expectProtocolError(
      () =>
        colEngine.dispatch({
          type: CommandType.MoveItem,
          path: ' ',
          rowKey: 'k',
          toPosition: 0,
        }),
      ErrorCode.InvalidCommand,
    );
    colEngine.destroy();

    const decimalLint = lintSchema(
      { price: { precision: PrecisionMode.Decimal, value: '12345' } },
      { decimal: { maxInputDigits: 4 } },
    );
    expect(decimalLint.ok).toBe(false);
    expect(decimalLint.issues).toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.InvalidDefaultValue, path: 'price' }),
    );
  });
});
