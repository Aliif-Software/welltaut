import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  InMemoryBlackboard,
  TransactionCoordinator,
  WtEngine,
  WtValidation,
  type ChangeSet,
  type EvalError,
  type Primitive,
} from '../src';

function expectFrozen(value: unknown): void {
  if (value === null || typeof value !== 'object') return;
  expect(Object.isFrozen(value)).toBe(true);
  for (const child of Object.values(value)) expectFrozen(child);
}

describe('published ChangeSet', () => {
  it('exposes only deeply readonly fields', () => {
    type Value = Primitive | readonly Value[];
    expectTypeOf<ChangeSet>().toEqualTypeOf<{
      readonly transactionId: string;
      readonly timestamp: number;
      readonly changes: Readonly<Record<string, Value>>;
      readonly errors: Readonly<Record<string, Readonly<EvalError>>>;
      readonly deletedPaths: readonly string[];
      readonly orderChangedPaths?: readonly string[];
      readonly presenceChangedPaths?: readonly string[];
      readonly visibilityChanges: Readonly<Record<string, boolean>>;
      readonly visibilityErrorChanges?: Readonly<Record<string, Readonly<EvalError> | null>>;
    }>();
  });

  it('shares one immutable result across plugins, subscribers and the caller', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const writes: boolean[] = [];
    const observed: ChangeSet[] = [];
    const tamper = (cs: ChangeSet) => {
      observed.push(cs);
      const matrix = cs.changes.matrix;
      const error = cs.errors.ratio;
      const diagnostic = cs.visibilityErrorChanges?.visible;
      if (Array.isArray(matrix) && Array.isArray(matrix[0])) {
        writes.push(Reflect.set(matrix[0], 0, 99));
      }
      if (error?.dependencyChain) {
        writes.push(
          Reflect.set(error, 'message', 'wrong'),
          Reflect.set(error.dependencyChain, 0, 'other'),
        );
      }
      if (diagnostic?.dependencyChain && cs.visibilityErrorChanges) {
        writes.push(
          Reflect.set(diagnostic, 'message', 'wrong'),
          Reflect.set(diagnostic.dependencyChain, 0, 'other'),
        );
        writes.push(Reflect.set(cs.visibilityErrorChanges, 'visible', null));
      }
      writes.push(
        Reflect.set(cs, 'timestamp', -1),
        Reflect.set(cs.changes, 'source', 42),
        Reflect.set(cs.errors, 'extra', error),
        Reflect.set(cs.deletedPaths, 0, 'source'),
        Reflect.set(cs.visibilityChanges, 'visible', true),
      );
    };
    engine.registerPlugin({ name: 'writer', init() {}, onDestroy() {}, afterTransaction: tamper });
    engine.registerPlugin({
      name: 'reader',
      init() {},
      onDestroy() {},
      afterTransaction: (cs) => observed.push(cs),
    });
    engine.compile({
      source: { value: 2, validations: [{ rule: 'value > 0', message: 'Positive' }] },
      matrix: { value: [[1]] },
      removable: { value: 'saved' },
      ratio: { rule: '4 / source' },
      visible: { visibility: { rule: 'ratio > 0', onHide: HiddenValueBehavior.Preserve } },
    });
    const before = engine.exportState();
    engine.subscribe(tamper);
    const history = new EngineHistory(engine);
    history.attach();
    engine.subscribe((cs) => observed.push(cs));
    const payload = [[2]];
    const result = engine.execute([
      { type: CommandType.SetValue, path: 'matrix', payload },
      { type: CommandType.SetValue, path: 'source', payload: 0 },
      { type: CommandType.Delete, path: 'removable' },
    ]);
    expect(writes).toEqual(Array(22).fill(false));
    expect(observed).toHaveLength(4);
    for (const cs of observed) expect(cs).toBe(result);
    expectFrozen(result);
    expect(result).toMatchObject({
      changes: { matrix: [[2]], source: 0 },
      deletedPaths: ['removable'],
      errors: { ratio: { code: ErrorCode.EvalDivisionByZero, dependencyChain: ['ratio'] } },
      visibilityChanges: { visible: false },
      visibilityErrorChanges: { visible: { dependencyChain: ['ratio', 'visible'] } },
    });
    payload[0]?.push(3);
    expect(result.changes.matrix).toEqual([[2]]);
    const after = engine.exportState();
    expect(after.values).toEqual({ matrix: [[2]], source: 0 });
    expect(after.errors).toEqual(result.errors);
    expect(engine.getVisibilityError('visible')).toEqual(result.visibilityErrorChanges?.visible);
    expect(validation.getValidationStatus().errorsByPath).toEqual({ source: ['Positive'] });
    history.undo();
    expect(engine.exportState()).toEqual(before);
    history.redo();
    expect(engine.exportState()).toEqual(after);
    const recovery = engine.dispatch({ type: CommandType.SetValue, path: 'source', payload: 1 });
    expect(recovery.visibilityErrorChanges).toEqual({ visible: null });
    expectFrozen(recovery);
    history.detach();
    engine.destroy();
  });

  it('freezes coordinator previews and commits without freezing inputs or blackboard objects', () => {
    const board = new InMemoryBlackboard();
    const coordinator = new TransactionCoordinator(board);
    const matrix = [[1]];
    const chain = ['x', 'broken'];
    const error = {
      code: ErrorCode.EvalTypeMismatch,
      message: 'Wrong type',
      dependencyChain: chain,
    };
    coordinator.begin();
    coordinator.stageNode('matrix', { kind: 'value', value: matrix });
    coordinator.stageNode('broken', { kind: 'error', error });
    coordinator.stageDeletion('missing');
    const preview = coordinator.buildPreviewChangeSet();
    coordinator.beginNested();
    const inner = coordinator.commit();
    const commit = coordinator.commit();
    for (const result of [preview, inner, commit]) expectFrozen(result);
    expect(preview).toEqual(commit);
    const stored = board.get('matrix');
    const failure = board.get('broken');
    if (stored?.kind !== 'value' || failure?.kind !== 'error' || !Array.isArray(stored.value)) {
      throw new Error('Missing coordinator writes');
    }
    for (const value of [
      matrix,
      matrix[0],
      chain,
      error,
      stored.value,
      stored.value[0],
      failure.error,
      failure.error.dependencyChain,
    ]) {
      expect(Object.isFrozen(value)).toBe(false);
    }
    expect(commit.changes.matrix).not.toBe(stored.value);
    expect(commit.errors.broken).not.toBe(failure.error);
    expect(commit.errors.broken?.dependencyChain).not.toBe(failure.error.dependencyChain);
  });

  it('freezes preview, import, collection, batch, no-op and queued results', () => {
    const engine = new WtEngine();
    engine.compile({
      x: { value: 1 },
      dependent: { visibility: { rule: '1 / x > 0', onHide: HiddenValueBehavior.Preserve } },
      items: { collection: { itemSchema: { data: { value: [[1]] } } } },
    });
    const results: ChangeSet[] = [];
    const write = { type: CommandType.SetValue, path: 'x', payload: 0 } as const;
    results.push(engine.preview([write]));
    const unsubscribe = engine.subscribe(() => results.push(engine.dispatch(write)));
    results.push(engine.batch((dispatch) => dispatch(write)));
    unsubscribe();
    results.push(engine.dispatch(write), engine.appendItem('items'));
    const state = engine.exportState();
    const key = engine.getCollectionRowKey('items', 0);
    if (key === undefined) throw new Error('Missing row');
    results.push(engine.removeItemByKey('items', key), engine.removeItemByKey('items', key));
    results.push(engine.importState(state), engine.removeItem('items', 0));
    expect(results).toHaveLength(9);
    for (const result of results) expectFrozen(result);
    expect(Object.isFrozen(state.values['items[0].data'])).toBe(false);
    engine.destroy();
  });
});
