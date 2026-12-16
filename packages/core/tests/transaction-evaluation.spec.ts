import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import {
  ArityKind,
  CommandType,
  DependencyGraph,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  InMemoryBlackboard,
  WtEngine,
  type EvaluationTraceEvent,
  type PreviewView,
  type ReadonlyEngineView,
} from '../src';

const schema = {
  items: { collection: { itemSchema: { p: { value: 1 } } } },
  s: { rule: 'SUM(items[*].p)' },
  twice: { rule: 's * 2' },
  note: {
    value: 'keep',
    visibility: { rule: 'COUNT(items[*].p) == 0 || twice > 0', onHide: HiddenValueBehavior.Reset },
  },
};
const append = { type: CommandType.AppendItem, path: 'items' } as const;
const set = (index: number, payload: number) =>
  ({ type: CommandType.SetValue, path: `items[${index}].p`, payload }) as const;

describe('transaction evaluation', () => {
  it.each(['explain', 'isFieldVisible'] as const)(
    'retries a failed calculation at commit after a caught %s error and rolls back',
    (read) => {
      const engine = new WtEngine();
      const failure = new Error('rejected input');
      const checked: number[] = [];
      engine.registerFunction('CHECK_INPUT', { kind: ArityKind.Exact, count: 1 }, ([value]) => {
        checked.push(Number(value));
        if (value === 2) throw failure;
        return value ?? 0;
      });
      engine.compile({
        input: { value: 1 },
        checked: { rule: 'CHECK_INPUT(input)' },
        result: {
          rule: 'checked * 2',
          visibility: { rule: 'checked > 0', onHide: HiddenValueBehavior.Preserve },
        },
      });
      const before = engine.exportState();
      const listener = vi.fn();
      engine.subscribe(listener);
      expect(() =>
        engine.batch((dispatch) => {
          dispatch({ type: CommandType.SetValue, path: 'input', payload: 2 });
          expect(() => engine[read]('result')).toThrow(failure);
        }),
      ).toThrow(failure);
      expect(checked).toEqual([1, 2, 2]);
      expect(listener).not.toHaveBeenCalled();
      expect(engine.exportState()).toEqual(before);
      expect(engine.explain('result').value).toBe(2);
    },
  );

  it('skips graph planning for a single dirty calculation at commit', () => {
    const engine = new WtEngine();
    engine.compile({ input: { value: 1 }, total: { rule: 'input * 2' } });
    const plan = vi.spyOn(DependencyGraph.prototype, 'getExecutionPlan');
    try {
      engine.dispatch({ type: CommandType.SetValue, path: 'input', payload: 3 });
      expect(engine.explain('total').value).toBe(6);
      expect(plan).not.toHaveBeenCalled();
    } finally {
      plan.mockRestore();
    }
  });

  it('plans only the dirty ancestors of a staged read despite a wide downstream graph', () => {
    const engine = new WtEngine();
    const consumers = Array.from(
      { length: 100 },
      (_, i) => [`consumer${i}`, { rule: `base + ${i}` }] as const,
    );
    engine.compile({
      input: { value: 1 },
      base: { rule: 'input * 2' },
      left: { rule: 'base + 1' },
      right: { rule: 'base + 2' },
      total: { rule: 'left + right' },
      ...Object.fromEntries(consumers),
    });
    engine.batch((dispatch) => {
      dispatch({ type: CommandType.SetValue, path: 'input', payload: 2 });
      const plan = vi.spyOn(DependencyGraph.prototype, 'getExecutionPlan');
      try {
        expect(engine.explain('base').value).toBe(4);
        expect(plan).not.toHaveBeenCalled();
        dispatch({ type: CommandType.SetValue, path: 'input', payload: 3 });
        expect(engine.explain('total').value).toBe(15);
        expect(plan).not.toHaveBeenCalled();
      } finally {
        plan.mockRestore();
      }
    });
    expect(engine.explain('consumer99').value).toBe(105);
  });

  it.each(['execute', 'batch'] as const)('evaluates one aggregate for many writes in %s', (api) => {
    const traces: EvaluationTraceEvent[] = [];
    const engine = new WtEngine({ onTrace: (event) => traces.push(event) });
    const sequential = new WtEngine();
    const writes = Array.from({ length: 32 }, (_, i) => set(i, i + 2));
    for (const target of [engine, sequential]) {
      target.compile(schema);
      target.execute(writes.map(() => append));
    }
    for (const write of writes) sequential.dispatch(write);
    if (api === 'execute') engine.execute(writes);
    else engine.batch((dispatch) => writes.forEach(dispatch));
    expect(traces.at(-1)?.evaluatedPaths).toEqual(['s', 'twice']);
    expect(traces.at(-1)?.executionPlan).toEqual(['s', 'twice']);
    expect(engine.exportState()).toEqual(sequential.exportState());
  });

  it('reads staged calculations in derivations and through the retained view', () => {
    let view: ReadonlyEngineView | undefined;
    const totals: number[] = [];
    const engine = new WtEngine();
    engine.registerPlugin({
      name: 'observe totals',
      init(v) {
        view = v;
      },
      deriveCommands(command, v) {
        if (command.type === CommandType.SetValue) {
          const total = v.getValue('s');
          if (total?.kind === 'value') totals.push(Number(total.value));
        }
        return [];
      },
      onDestroy() {},
    });
    engine.compile(schema);
    engine.batch((dispatch) => {
      if (view === undefined) throw new Error('Plugin did not receive its view');
      dispatch(append);
      expect(view.explain('twice').value).toBe(2);
      dispatch(set(0, 0));
      expect(view.isFieldVisible('note')).toBe(false);
      dispatch(set(0, 4));
      expect(engine.evaluateVisibility()['note']).toBe(true);
    });
    expect(totals).toEqual([0, 4]);
    expect(engine.explain('note').value).toBe('keep');
  });

  it('restores pending work after a nested read and rollback, and merges successful writes', () => {
    const engine = new WtEngine();
    engine.compile(schema);
    engine.batch((dispatch) => {
      dispatch(append);
      dispatch(set(0, 3));
      expect(() =>
        engine.batch((inner) => {
          inner(set(0, 0));
          expect(engine.isFieldVisible('note')).toBe(false);
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
      expect(engine.explain('twice').value).toBe(6);
      engine.batch((inner) => inner(set(0, 5)));
    });
    expect(engine.explain('s').value).toBe(5);
    expect(engine.preview([set(0, 0)]).changes).toMatchObject({ s: 0, twice: 0, note: null });
    expect(engine.explain('s').value).toBe(5);
    expect(engine.dispatch(set(0, 0)).changes).toMatchObject({ s: 0, twice: 0, note: null });
  });

  it('resolves visibility added after a dependency became dirty', () => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: 1 },
      flag: { rule: 'input > 1' },
      rows: {
        collection: {
          itemSchema: {
            x: { value: 2, visibility: { rule: 'flag', onHide: HiddenValueBehavior.Preserve } },
          },
        },
      },
    });
    engine.batch((dispatch) => {
      dispatch({ type: CommandType.SetValue, path: 'input', payload: 2 });
      dispatch({ type: CommandType.AppendItem, path: 'rows' });
      expect(engine.isFieldVisible('rows[0].x')).toBe(true);
    });
  });

  it('retains the staged value when a patch turns a computation into an input', () => {
    const engine = new WtEngine();
    engine.compile(schema);
    engine.execute([
      append,
      set(0, 7),
      { type: CommandType.PatchMetadata, path: 's', payload: { rule: undefined } },
      set(0, 9),
    ]);
    expect(engine.explain('s').value).toBe(7);
    expect(engine.explain('twice').value).toBe(14);
  });
});

describe('WtEngine.withPreview()', () => {
  const changes = [set(0, -2), append];

  function setup() {
    const onTrace = vi.fn();
    const idGenerator = vi.fn(() => 'committed');
    const afterTransaction = vi.fn();
    const engine = new WtEngine({ onTrace, idGenerator, clock: () => 1 });
    engine.registerPlugin({
      name: 'observer',
      init() {},
      afterTransaction,
      onDestroy() {},
    });
    engine.compile({ ...schema, unchanged: { value: [3] } });
    engine.execute([append]);
    const history = new EngineHistory(engine);
    history.attach();
    const listener = vi.fn();
    engine.subscribe(listener);
    const snapshot = () => ({
      state: engine.exportState(),
      revision: engine.getSchemaRevision(),
      visible: engine.isFieldVisible('note'),
      history: history.depth(),
    });
    const before = snapshot();
    const assertRolledBack = () => {
      expect(engine.isInTransaction()).toBe(false);
      expect(snapshot()).toEqual(before);
      expect(listener).not.toHaveBeenCalled();
      expect(onTrace).toHaveBeenCalledTimes(1);
      expect(afterTransaction).toHaveBeenCalledTimes(1);
      expect(idGenerator).toHaveBeenCalledTimes(1);
    };
    return { engine, assertRolledBack };
  }

  function assertExpired(view: PreviewView) {
    for (const read of [
      () => view.isCompiled,
      () => view.getValue('s'),
      () => view.isFieldVisible('note'),
      () => view.explain('s'),
      () => view.getCollectionRows('items'),
    ]) {
      expect(read).toThrow(expect.objectContaining({ code: ErrorCode.NoActiveTransaction }));
    }
  }

  it('projects unchanged values, final totals, hidden resets and new rows before rollback', () => {
    const { engine, assertRolledBack } = setup();
    const expected = engine.preview(changes);
    const projected = engine.withPreview(changes, (view, changeSet) => {
      expect(view.isCompiled).toBe(true);
      expect(changeSet).toEqual(expected);
      expect(changeSet.changes).not.toHaveProperty('unchanged');
      expect(changeSet.visibilityChanges).toEqual({ note: false });
      expect(view.isFieldVisible('note')).toBe(false);
      expect(view.getValue('note')).toEqual({ kind: 'value', value: null });
      const node = view.getValue('unchanged');
      if (node?.kind === 'value' && Array.isArray(node.value)) node.value.push(4);
      const rows = view.getCollectionRows('items');
      return {
        unchanged: view.getValue('unchanged'),
        total: view.explain('twice').value,
        rows,
        values: rows.map(({ index }) => view.getValue(`items[${index}].p`)),
      };
    });
    expect(projected.unchanged).toEqual({ kind: 'value', value: [3] });
    expect(projected.total).toBe(-2);
    expect(projected.values).toEqual([
      { kind: 'value', value: -2 },
      { kind: 'value', value: 1 },
    ]);
    expect(Object.isFrozen(projected.rows)).toBe(true);
    assertRolledBack();
    engine.execute([append]);
    expect(engine.getCollectionRows('items')).toEqual(projected.rows);
    engine.destroy();
  });

  it('expires retained views on return and throw, including during another projection', () => {
    const { engine, assertRolledBack } = setup();
    const retained = engine.withPreview(changes, (view) => view);
    assertExpired(retained);
    const failure = new Error('projection failed');
    const captured: PreviewView[] = [];
    expect(() =>
      engine.withPreview(changes, (view) => {
        assertExpired(retained);
        captured.push(view);
        throw failure;
      }),
    ).toThrow(failure);
    expect(captured).toHaveLength(1);
    captured.forEach(assertExpired);
    assertRolledBack();
    engine.destroy();
  });

  it('reads sparse rows and derived values without a full blackboard snapshot', () => {
    const blackboard = new InMemoryBlackboard();
    const engine = new WtEngine({ blackboard });
    engine.registerPlugin({
      name: 'adjust',
      init() {},
      deriveCommands: (command) => (command.type === CommandType.RemoveItem ? [set(1, 7)] : []),
      onDestroy() {},
    });
    engine.compile(schema);
    engine.execute([append, append]);
    const rows = engine.getCollectionRows('items');
    const snapshot = vi.spyOn(blackboard, 'snapshot');
    engine.withPreview(
      [{ type: CommandType.RemoveItem, path: 'items', index: 0 }],
      (view, delta) => {
        expect(view.getCollectionRows('items')).toEqual(rows.slice(1));
        expect(view.getValue('items[0].p')).toBeUndefined();
        expect(view.explain('s').value).toBe(7);
        expect(delta.changes.s).toBe(7);
      },
    );
    expect(snapshot).not.toHaveBeenCalled();
    expect(engine.getCollectionRows('items')).toEqual(rows);
    expect(engine.explain('s').value).toBe(2);
    engine.destroy();
  });

  it('prevents writes through a captured engine while projecting', () => {
    const { engine, assertRolledBack } = setup();
    engine.withPreview(changes, (view) => {
      for (const write of [
        () => engine.dispatch(set(0, 5)),
        () => engine.batch((dispatch) => dispatch(append)),
        () => engine.destroy(),
        () => engine.registerPlugin({ name: 'late', init() {}, onDestroy() {} }),
      ]) {
        expect(write).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
      }
      expect(view.explain('s').value).toBe(-1);
    });
    assertRolledBack();
    engine.destroy();
  });

  it.each(['subscribe', 'subscribeToCompiles'] as const)(
    'preserves the %s listener when a projection calls its unsubscribe callback',
    (method) => {
      const engine = new WtEngine();
      engine.compile(schema);
      const listener = vi.fn();
      const unsubscribe = engine[method](listener);
      const notify =
        method === 'subscribe' ? () => engine.execute([append]) : () => engine.compile(schema);

      expect(() => engine.withPreview([], () => unsubscribe())).toThrow(
        expect.objectContaining({ code: ErrorCode.InvalidCommand }),
      );
      expect(listener).not.toHaveBeenCalled();
      notify();
      expect(listener).toHaveBeenCalledOnce();
      unsubscribe();
      notify();
      expect(listener).toHaveBeenCalledOnce();
      engine.destroy();
    },
  );

  it('rejects async results in the type signature and observes rejected continuations', async () => {
    type Project<Result> = Parameters<typeof WtEngine.prototype.withPreview<Result>>[1];
    expectTypeOf<Project<Promise<number>>>().returns.toBeNever();
    expectTypeOf<Project<number | PromiseLike<number>>>().returns.toBeNever();
    expectTypeOf<Project<number>>().returns.toBeNumber();
    const { engine, assertRolledBack } = setup();
    const continued = vi.fn();
    const callback: Project<unknown> = async (view) => {
      await Promise.resolve();
      assertExpired(view);
      continued();
      throw new Error('late rejection');
    };
    expect(() => engine.withPreview(changes, callback)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    await Promise.resolve();
    expect(continued).toHaveBeenCalledOnce();
    assertRolledBack();
    engine.destroy();
  });

  it('expires the view before inspecting a foreign thenable and observes its rejection', () => {
    const { engine, assertRolledBack } = setup();
    const observed = vi.fn();
    const project = (view: PreviewView) =>
      new Proxy(
        {},
        {
          get(_target, key) {
            if (key !== 'then') return undefined;
            assertExpired(view);
            return (_resolve: unknown, reject: (reason: Error) => void) => {
              observed();
              reject(new Error('rejected'));
            };
          },
        },
      );
    expect(() => engine.withPreview(changes, project)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(observed).toHaveBeenCalledOnce();
    assertRolledBack();
    engine.destroy();
  });

  it('refuses nested projections and commit-time calls without running the callback', () => {
    const { engine } = setup();
    const project = vi.fn();
    const preview = () => engine.withPreview([], project);
    engine.batch(() => {
      expect(preview).toThrow(
        expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
      );
    });
    let error: unknown;
    engine.subscribe(() => {
      try {
        preview();
      } catch (caught) {
        error = caught;
      }
    });
    engine.execute(changes);
    expect(error).toMatchObject({ code: ErrorCode.ReentrantTransaction });
    expect(project).not.toHaveBeenCalled();
    engine.destroy();
  });
});
