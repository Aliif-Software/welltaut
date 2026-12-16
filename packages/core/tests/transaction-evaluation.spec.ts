import { describe, expect, it, vi } from 'vitest';

import {
  ArityKind,
  CommandType,
  DependencyGraph,
  HiddenValueBehavior,
  WtEngine,
  type EvaluationTraceEvent,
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
