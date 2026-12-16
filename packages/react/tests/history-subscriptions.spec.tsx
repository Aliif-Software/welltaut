import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import {
  CommandOrigin,
  CommandType,
  EngineHistory,
  HiddenValueBehavior,
  MigrationPolicyKind,
  renamePath,
  WtEngine,
} from '@welltaut/core';
import { Activity } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { subscribeEngineField } from '../src/engine-version';
import { WtCollection, WtField, WtForm, useWtFormContext } from '../src/ui';
import { useWtEngine, type UseWtEngineResult } from '../src/use-wt-engine';
import { useWtHistory } from '../src/use-wt-history';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('history subscriptions', () => {
  it('defers whole-store validation reads while only history controls are mounted', () => {
    const schema = {
      amount: { value: 1, validations: [{ rule: 'value > 2', message: 'Too low' }] },
    };
    const ref: { current?: UseWtEngineResult } = {};
    function Controls() {
      const form = useWtFormContext();
      if (!form) throw new Error('Expected a form');
      ref.current = form.engine;
      const history = useWtHistory();
      return (
        <button type="button" onClick={history.undo}>
          Undo
        </button>
      );
    }
    const review = vi.fn();
    const form = (editing: boolean) => (
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {editing ? (
          <Controls />
        ) : (
          (api) => {
            review(api.snapshot.amount, api.changeSet?.changes.amount, api.validations[0]?.valid);
            return null;
          }
        )}
      </WtForm>
    );
    const view = render(form(true));
    const api = ref.current;
    if (!api) throw new Error('Missing engine');
    const scans = vi.spyOn(api.validation, 'getValidationResults');
    act(() => api.setValue('amount', 5));
    act(() => {
      api.engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 8 });
    });
    fireEvent.click(screen.getByText('Undo'));
    expect(scans).not.toHaveBeenCalled();
    view.rerender(form(false));
    expect(review).toHaveBeenLastCalledWith({ kind: 'value', value: 5 }, 5, true);
    expect(scans).toHaveBeenCalledTimes(1);

    view.rerender(form(true));
    act(() => api.validation.setDraft('amount', { text: '-', message: 'Incomplete' }));
    view.rerender(form(false));
    expect(review).toHaveBeenLastCalledWith({ kind: 'value', value: 5 }, 5, false);

    view.rerender(form(true));
    scans.mockClear();
    act(() => api.engine.compile(schema));
    expect(scans).not.toHaveBeenCalled();
    view.rerender(form(false));
    expect(review).toHaveBeenLastCalledWith({ kind: 'value', value: 1 }, undefined, false);
  });

  it.each(['custom renderer', 'render prop'])(
    'shows current totals and visibility when a %s remounts after undo or redo',
    (consumer) => {
      const schema = {
        amount: { value: 1, validations: [{ rule: 'value > 2', message: 'Too low' }] },
        total: { rule: 'amount * 2' },
        extra: {
          value: 'note',
          visibility: { rule: 'amount > 2', onHide: HiddenValueBehavior.Preserve },
        },
      };
      function Editor() {
        const history = useWtHistory();
        return (
          <>
            <WtField path="amount" type="number" label="Amount" />
            <button type="button" onClick={history.undo}>
              Undo
            </button>
            <button type="button" onClick={history.redo}>
              Redo
            </button>
          </>
        );
      }
      const review = vi.fn();
      function showReview(api: UseWtEngineResult) {
        review(api.snapshot.total, api.visibility.extra, api.validations[0]?.valid);
        return null;
      }
      const summary =
        consumer === 'render prop' ? (
          showReview
        ) : (
          <WtField path="total" renderer={({ engine }) => showReview(engine)} />
        );
      const form = (editing: boolean) => (
        <WtForm schema={schema} onValidSubmit={() => {}}>
          {editing ? <Editor /> : summary}
        </WtForm>
      );
      const view = render(form(true));
      fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '5' } });
      view.rerender(form(false));
      expect(review).toHaveBeenLastCalledWith({ kind: 'value', value: 10 }, true, true);

      view.rerender(form(true));
      fireEvent.click(screen.getByText('Undo'));
      view.rerender(form(false));
      expect(review).toHaveBeenLastCalledWith({ kind: 'value', value: 2 }, false, false);

      view.rerender(form(true));
      fireEvent.click(screen.getByText('Redo'));
      view.rerender(form(false));
      expect(review).toHaveBeenLastCalledWith({ kind: 'value', value: 10 }, true, true);
    },
  );

  it('keeps both stacks and runtime metadata across Activity teardown and reveal', async () => {
    const schema = { a: { value: 5 }, total: { value: 10 } };
    function useProbe() {
      const wt = useWtEngine(schema);
      const history = useWtHistory(wt.engine);
      return { wt, history };
    }
    const ref: { current?: ReturnType<typeof useProbe> } = {};
    function Child() {
      ref.current = useProbe();
      return null;
    }
    const activity = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Child />
      </Activity>
    );
    const view = render(activity('visible'));
    const before = ref.current;
    if (!before) throw new Error('Missing engine');
    act(() => {
      before.wt.dispatch({
        type: CommandType.PatchMetadata,
        path: 'total',
        payload: { rule: 'a * 2' },
      });
      before.wt.setValue('a', 6);
      before.wt.setValue('a', 7);
      before.history.undo();
    });
    expect(ref.current?.history.depth).toEqual({ undo: 2, redo: 1 });
    view.rerender(activity('hidden'));
    await flushMicrotasks();
    expect(before.wt.engine.isCompiled()).toBe(false);
    view.rerender(activity('visible'));
    const restored = ref.current;
    if (!restored) throw new Error('Missing restored engine');
    expect(restored.wt.engine).not.toBe(before.wt.engine);
    expect(restored.history.canUndo).toBe(true);
    expect(restored.history.canRedo).toBe(true);
    expect(restored.history.depth).toEqual({ undo: 2, redo: 1 });
    expect(restored.wt.getValue('total')).toBe(12);
    act(() => {
      expect(restored.history.undo()).toBe(true);
    });
    expect(restored.wt.getValue('a')).toBe(5);
    expect(restored.wt.engine.isComputedField('total')).toBe(true);
    act(() => {
      expect(restored.history.undo()).toBe(true);
    });
    expect(restored.wt.engine.isComputedField('total')).toBe(false);
    act(() => {
      expect(restored.history.redo()).toBe(true);
      expect(restored.history.redo()).toBe(true);
      expect(restored.history.redo()).toBe(true);
    });
    expect(restored.wt.getValue('total')).toBe(14);
    expect(ref.current?.history.depth).toEqual({ undo: 3, redo: 0 });
  });

  it('rebinds shared history on options replacement and honors a synchronous migration', () => {
    const schema = { a: { value: 1 } };
    const { result, rerender } = renderHook(
      (limit: number) => {
        const wt = useWtEngine(schema, { engineOptions: { maxCollectionRows: limit } });
        return { wt, history: useWtHistory(wt.engine) };
      },
      { initialProps: 10 },
    );
    const initial = result.current;
    act(() => initial.wt.setValue('a', 2));
    expect(result.current.history.canUndo).toBe(true);
    rerender(20);
    expect(result.current.wt.engine).not.toBe(initial.wt.engine);
    expect(result.current.history.depth).toEqual({ undo: 0, redo: 0 });
    expect(result.current.history.undo).toBe(initial.history.undo);
    act(() => result.current.wt.setValue('a', 3));
    act(() => {
      expect(initial.history.undo()).toBe(true);
    });
    expect(result.current.wt.getValue('a')).toBe(1);
    result.current.history.migrate(
      { kind: MigrationPolicyKind.Transform, transform: (state) => state },
      () => rerender(30),
    );
    expect(result.current.history.depth).toEqual({ undo: 0, redo: 1 });
    act(() => {
      expect(result.current.history.redo()).toBe(true);
    });
    expect(result.current.wt.getValue('a')).toBe(3);
  });

  it('keeps mounted history across a migration and clears it on the next ordinary compile', () => {
    const schema = { a: { value: 1 } };
    function Probe() {
      const wt = useWtEngine(schema, { schemaVersion: '1' });
      const history = useWtHistory(wt.engine);
      return (
        <>
          <output>
            {String(wt.getValue('total'))} {history.depth.undo}/{history.depth.redo}
          </output>
          <button onClick={() => wt.setValue('a', 2)}>Second</button>
          <button onClick={() => wt.setValue('a', 3)}>Third</button>
          <button onClick={history.undo}>Undo</button>
          <button onClick={history.redo}>Redo</button>
          <button
            onClick={() =>
              history.migrate(
                {
                  kind: MigrationPolicyKind.Transform,
                  transform: (state) => ({ ...renamePath(state, 'a', 'b'), schemaVersion: '2' }),
                },
                () =>
                  wt.compile({ b: { value: 2 }, total: { rule: 'b * 5' } }, { schemaVersion: '2' }),
              )
            }
          >
            Migrate
          </button>
          <button onClick={() => wt.compile({ total: { value: 0 } })}>Clear</button>
        </>
      );
    }
    render(<Probe />);
    for (const label of ['Second', 'Third', 'Undo', 'Migrate'])
      fireEvent.click(screen.getByText(label));
    expect(screen.getByRole('status').textContent).toBe('10 1/1');
    fireEvent.click(screen.getByText('Undo'));
    expect(screen.getByRole('status').textContent).toBe('5 0/2');
    fireEvent.click(screen.getByText('Redo'));
    fireEvent.click(screen.getByText('Redo'));
    expect(screen.getByRole('status').textContent).toBe('15 2/0');
    fireEvent.click(screen.getByText('Clear'));
    expect(screen.getByRole('status').textContent).toBe('0 0/0');
  });

  it('undoes the first edit on the new schema after a migration transform fails', () => {
    const schema = { a: { value: 1 } };
    const { result } = renderHook(() => {
      const wt = useWtEngine(schema, { schemaVersion: '1' });
      return { wt, history: useWtHistory(wt.engine) };
    });
    act(() => {
      result.current.wt.setValue('a', 2);
    });
    act(() => {
      const { wt, history } = result.current;
      expect(() =>
        history.migrate(
          {
            kind: MigrationPolicyKind.Transform,
            transform: () => {
              throw new Error('Bad transform');
            },
          },
          () => wt.compile({ b: { value: 10 } }, { schemaVersion: '2' }),
        ),
      ).toThrow('Bad transform');
    });
    expect(result.current.history.canUndo).toBe(false);
    act(() => {
      result.current.wt.setValue('b', 11);
    });
    expect(result.current.history.canUndo).toBe(true);
    act(() => {
      result.current.history.undo();
    });
    expect(result.current.wt.getValue('b')).toBe(10);
  });

  it('shares useWtHistory state across callers, records changes while detached, deduplicates field listeners, and clears live collection rows', () => {
    const engine = new WtEngine();
    engine.compile({
      count: { value: 1 },
      items: {
        collection: {
          itemSchema: { name: { value: '' } },
        },
      },
    });

    // Core EngineHistory syncs changes made while unsubscribed/detached (<Activity mode="hidden">)
    const detachedHistory = new EngineHistory(engine);
    const stopFirstSub = detachedHistory.subscribe(() => {});
    stopFirstSub();
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'count',
      payload: 2,
      origin: CommandOrigin.User,
    });
    const stopSecondSub = detachedHistory.subscribe(() => {});
    expect(detachedHistory.canUndo()).toBe(true);
    detachedHistory.undo();
    expect(engine.getBlackboard().get('count')).toEqual({ kind: 'value', value: 1 });
    stopSecondSub();

    // Shared useWtHistory across two sibling components
    function HistoryPair() {
      const first = useWtHistory(engine);
      const second = useWtHistory(engine);
      return (
        <div>
          <span data-testid="first-undo">{String(first.canUndo)}</span>
          <span data-testid="second-undo">{String(second.canUndo)}</span>
          <button type="button" onClick={() => second.undo()}>
            Undo Second
          </button>
        </div>
      );
    }

    render(<HistoryPair />);
    act(() => {
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'count',
        payload: 9,
        origin: CommandOrigin.User,
      });
    });
    expect(screen.getByTestId('first-undo').textContent).toBe('true');
    expect(screen.getByTestId('second-undo').textContent).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Undo Second' }));
    expect(screen.getByTestId('first-undo').textContent).toBe('false');
    expect(engine.getBlackboard().get('count')).toEqual({ kind: 'value', value: 1 });

    // Duplicate callback registration in subscribeEngineField does not invoke twice or leak
    const cb = vi.fn();
    const unsub1 = subscribeEngineField(engine, 'count', cb);
    const unsub2 = subscribeEngineField(engine, 'count', cb);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'count',
      payload: 3,
      origin: CommandOrigin.User,
    });
    expect(cb).toHaveBeenCalledTimes(1);
    unsub1();
    unsub2();

    // WtCollection.clear() removes rows appended after render without stale closure indices
    render(
      <WtCollection engine={engine} path="items">
        {(col) => (
          <div>
            <button
              type="button"
              onClick={() => {
                col.append({ name: 'a' });
                col.append({ name: 'b' });
                col.clear();
              }}
            >
              Append And Clear
            </button>
          </div>
        )}
      </WtCollection>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Append And Clear' }));
    expect(engine.getCollectionRows('items')).toHaveLength(0);
  });
});
