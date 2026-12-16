// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import {
  ArityKind,
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  EngineHistory,
  ErrorCode,
  FunctionRegistry,
  HiddenValueBehavior,
  InMemoryBlackboard,
  InvalidNumericDraftMessage,
  MigrationPolicyKind,
  renamePath,
  PrecisionMode,
  ValidationRuleName,
  WtEngine,
  WtProtocolError,
  WtValidation,
  type AuthoringSchema,
  type WtPlugin,
  type WtPluginFactory,
} from '@welltaut/core';
import { Activity, StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { subscribeEngineField } from '../src/engine-version';
import { WtCollection, WtEngineContext, WtField, WtForm, useWtFormContext } from '../src/ui';
import { WtInputField } from '../src/ui/wt-input-field';
import { useWtCollection } from '../src/use-wt-collection';
import {
  useEngineVersion,
  useWtEngine,
  type UseWtEngineOptions,
  type UseWtEngineResult,
} from '../src/use-wt-engine';
import { useWtField } from '../src/use-wt-field';
import { useWtHistory } from '../src/use-wt-history';
import { useWtValidationStatus } from '../src/use-wt-validation-status';

afterEach(cleanup);

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Phase 3 hardening (@welltaut/react)', () => {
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

  it('submits current visibility after a silent field declaration and undo with no mounted fields', async () => {
    const submitted: Readonly<Record<string, boolean>>[] = [];
    const ref: { current?: UseWtEngineResult } = {};
    function Controls() {
      const form = useWtFormContext();
      const history = useWtHistory();
      const [show, setShow] = useState(true);
      if (!form) throw new Error('Expected a form');
      ref.current = form.engine;
      return (
        <>
          {show && <WtField path="amount" />}
          <button type="button" onClick={() => setShow(false)}>
            Hide
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="submit">Submit</button>
        </>
      );
    }
    render(
      <WtForm
        schema={{ amount: { value: 1 } }}
        onValidSubmit={(api) => {
          submitted.push(api.visibility);
        }}
      >
        <Controls />
      </WtForm>,
    );
    fireEvent.click(screen.getByText('Hide'));
    const api = ref.current;
    if (!api) throw new Error('Missing engine');
    const changes = vi.fn();
    const stop = api.engine.subscribe(changes);
    expect(api.visibility).toEqual({ amount: true });
    act(() => {
      api.dispatch({ type: CommandType.PatchMetadata, path: 'note', payload: {} });
    });
    stop();
    expect(changes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Submit'));
    await flushMicrotasks();
    fireEvent.click(screen.getByText('Undo'));
    fireEvent.click(screen.getByText('Submit'));
    await flushMicrotasks();
    expect(submitted).toEqual([{ amount: true, note: true }, { amount: true }]);
  });

  it('submits current snapshots and visibility after undo and redo with all fields unmounted', async () => {
    const schema = {
      amount: { value: 1 },
      total: { rule: 'amount * 2' },
      extra: {
        value: 'note',
        visibility: { rule: 'amount > 2', onHide: HiddenValueBehavior.Preserve },
      },
    };
    const submitted: unknown[] = [];
    function Controls() {
      const form = useWtFormContext();
      const history = useWtHistory();
      const [show, setShow] = useState(true);
      return (
        <>
          {show && <WtField path="amount" />}
          <button type="button" onClick={() => form?.engine.setValue('amount', 5)}>
            Edit
          </button>
          <button type="button" onClick={() => setShow(false)}>
            Hide
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="button" onClick={history.redo}>
            Redo
          </button>
          <button type="submit">Submit</button>
        </>
      );
    }
    render(
      <WtForm
        schema={schema}
        onValidSubmit={(api) => {
          submitted.push([api.snapshot.total, api.visibility.extra, api.getValue('total')]);
        }}
      >
        <Controls />
      </WtForm>,
    );
    const click = (name: string) => fireEvent.click(screen.getByText(name));
    click('Edit');
    click('Submit');
    await flushMicrotasks();
    click('Hide');
    click('Undo');
    click('Submit');
    await flushMicrotasks();
    click('Redo');
    click('Submit');
    await flushMicrotasks();
    expect(submitted).toEqual([
      [{ kind: 'value', value: 10 }, true, 10],
      [{ kind: 'value', value: 2 }, false, 2],
      [{ kind: 'value', value: 10 }, true, 10],
    ]);
  });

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

  it('counts the first compile of a bare engine from its uncompiled version', () => {
    const engine = new WtEngine();
    const version = renderHook(() => useEngineVersion(engine));
    expect(version.result.current).toBe(0);
    act(() => engine.compile({ a: { value: 1 } }));
    expect(version.result.current).toBe(1);
    act(() => engine.compile({ a: { value: 2 } }));
    expect(version.result.current).toBe(2);
    version.unmount();
    engine.destroy();
  });

  it('increments the engine version once per compile across field and store subscriptions', () => {
    const schema = { a: { value: 1 } };
    const owner = renderHook(() => useWtEngine(schema));
    const { engine } = owner.result.current;
    const first = renderHook(() => useEngineVersion(engine));
    const second = renderHook(() => useEngineVersion(engine));
    const stop = subscribeEngineField(engine, 'a', vi.fn());
    const initial = first.result.current;
    for (const [offset, value] of [20, 30].entries()) {
      act(() => owner.result.current.compile({ a: { value } }));
      expect(first.result.current).toBe(initial + offset + 1);
      expect(second.result.current).toBe(first.result.current);
      expect(owner.result.current.snapshot.a).toMatchObject({ value });
    }
    act(() => engine.compile(schema));
    expect(first.result.current).toBe(initial + 3);
    expect(second.result.current).toBe(first.result.current);
    stop();
  });

  it('updates independent engine and version consumers on silent metadata edits and undo', () => {
    const schema = { a: { value: 5 }, total: { value: 10 } };
    const owner = renderHook(() => {
      const wt = useWtEngine(schema);
      return { wt, computed: wt.engine.isComputedField('total') };
    });
    const engine = owner.result.current.wt.engine;
    const version = renderHook(() => ({
      version: useEngineVersion(engine),
      computed: engine.isComputedField('total'),
    }));
    const initialVersion = version.result.current.version;
    const history = new EngineHistory(engine);
    history.attach();
    const listener = vi.fn();
    const unsubscribe = engine.subscribe(listener);
    expect(owner.result.current.computed).toBe(false);
    expect(version.result.current.computed).toBe(false);
    act(() => {
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'total',
        payload: { rule: 'a * 2' },
      });
    });
    expect(owner.result.current.computed).toBe(true);
    expect(owner.result.current.wt.changeSet).toBeNull();
    expect(version.result.current).toEqual({ version: initialVersion + 1, computed: true });
    act(() => {
      expect(history.undo()).toBe(true);
    });
    expect(owner.result.current.computed).toBe(false);
    expect(version.result.current).toEqual({ version: initialVersion + 2, computed: false });
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
    history.detach();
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

  it('delivers live React validation results before status and batches prop replacements', () => {
    const schema = {
      code: {
        value: 'A',
        validations: [
          { rule: 'first', message: 'First' },
          { rule: 'second', message: 'Second' },
        ],
      },
    };
    const ref: { current?: UseWtEngineResult } = {};
    const accepting = { first: () => true, second: () => true };
    const rejecting = { first: () => false, second: () => false };
    function Probe({ allow }: { allow: boolean }) {
      const wt = useWtEngine(schema, { validators: allow ? accepting : rejecting });
      ref.current = wt;
      const field = useWtField(wt, 'code');
      return <output>{field.error ?? 'valid'}</output>;
    }
    const view = render(<Probe allow />);
    const api = ref.current;
    if (!api) throw new Error('Missing engine');
    const events: string[] = [];
    const stopResults = api.validation.subscribeToValidations((results) =>
      events.push(`results ${results[0]?.errors.length}`),
    );
    const stopStatus = api.validation.subscribeToValidationStatus(() =>
      events.push(`status ${api.validations[0]?.errors.length}`),
    );
    events.length = 0;
    view.rerender(<Probe allow={false} />);
    expect(events).toEqual(['results 2', 'status 2']);
    expect(view.container.textContent).toBe('First');
    events.length = 0;
    act(() => api.validation.registerValidator('first', () => true));
    expect(events).toEqual(['results 1', 'status 1']);
    expect(view.container.textContent).toBe('Second');
    stopResults();
    stopStatus();
  });

  it('forgets a blurred draft on path changes and after a reset with the same text', () => {
    const schema = { a: { value: 1 }, b: { value: 2 } };
    const draft = { text: '1e-', message: InvalidNumericDraftMessage };
    function Probe({ path }: { path: string }) {
      const wt = useWtEngine(schema);
      return (
        <>
          <WtField engine={wt} path={path} type="number" />
          <button onClick={() => wt.validation.setDraft('b', draft)}>Draft</button>
          <button onClick={() => wt.validation.setDraft('b', undefined)}>Reset</button>
        </>
      );
    }
    const view = render(<Probe path="a" />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: draft.text } });
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByText('Draft'));
    view.rerender(<Probe path="b" />);
    expect(input.getAttribute('aria-invalid')).toBe('false');
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByText('Reset'));
    fireEvent.click(screen.getByText('Draft'));
    expect(input.getAttribute('aria-invalid')).toBe('false');
  });

  it('settles inline validators and refreshes live status only when their result changes', () => {
    const schema = {
      code: { value: 'A', validations: [{ rule: 'allowed', message: 'Rejected' }] },
    };
    const renders = vi.fn();
    function Probe({ accept }: { accept: string }) {
      const wt = useWtEngine(schema, { validators: { allowed: (value) => value === accept } });
      const status = useWtValidationStatus(wt);
      renders(status.ready);
      if (renders.mock.calls.length > 12) throw new Error('Validator caused a render loop');
      return <output>{String(status.ready)}</output>;
    }
    const view = render(<Probe accept="A" />);
    expect(view.container.textContent).toBe('true');
    view.rerender(<Probe accept="B" />);
    expect(view.container.textContent).toBe('false');
    view.rerender(<Probe accept="A" />);
    expect(view.container.textContent).toBe('true');
  });

  it('retains a status object for equal inline paths across parent renders', () => {
    const schema = { a: { value: 1 }, b: { value: 2 } };
    const snapshots: ReturnType<typeof useWtValidationStatus>[] = [];
    function Probe({ extra }: { extra: boolean }) {
      const wt = useWtEngine(schema);
      const status = useWtValidationStatus(wt, extra ? ['a', 'missing'] : ['a', 'b']);
      snapshots.push(status);
      return null;
    }
    const view = render(<Probe extra={false} />);
    const before = snapshots.at(-1);
    expect(before?.ready).toBe(true);
    view.rerender(<Probe extra={false} />);
    expect(snapshots.at(-1)).toBe(before);
    view.rerender(<Probe extra />);
    expect(snapshots.at(-1)?.ready).toBe(false);
  });

  it('updates a scoped status when an uninitialized field is declared, undone and redone', () => {
    const engine = new WtEngine();
    engine.compile({ existing: { value: 1 } });
    const validation = new WtValidation(engine);
    const history = new EngineHistory(engine);
    history.attach();
    function Probe() {
      const status = useWtValidationStatus(validation, ['extra']);
      return <output>{String(status.ready)}</output>;
    }
    const view = render(<Probe />);
    expect(view.container.textContent).toBe('false');
    act(() => {
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'extra',
        payload: { precision: PrecisionMode.Decimal },
      });
    });
    expect(view.container.textContent).toBe('true');
    act(() => {
      history.undo();
    });
    expect(view.container.textContent).toBe('false');
    act(() => {
      history.redo();
    });
    expect(view.container.textContent).toBe('true');
    view.unmount();
    engine.destroy();
  });

  it('removes a settled async error from a subscribed field when checking again', async () => {
    const engine = new WtEngine();
    engine.compile({ code: { value: 'A' } });
    const validation = new WtValidation(engine);
    const checks = new AsyncValidationService(validation, { debounceMs: 0 });
    checks.registerAsyncValidator('code', async ({ path }) => ({
      path,
      valid: false,
      message: 'Taken',
    }));
    function Probe() {
      const field = useWtField(validation, 'code');
      return <output>{field.error ?? 'Clear'}</output>;
    }
    const view = render(<Probe />);
    await act(async () => {
      await checks.validateAsync('code', 'A');
    });
    expect(view.container.textContent).toBe('Taken');
    act(() => {
      void checks.validateAsync('code', 'A');
      checks.cancelPendingValidation('code');
    });
    expect(view.container.textContent).toBe('Clear');
    view.unmount();
    engine.destroy();
  });

  it('reports rejected numeric text atomically and commits null for an empty edit', () => {
    const onValueChange = vi.fn();
    const onDraftChange = vi.fn();
    render(
      <WtInputField
        id="amount"
        errorId="amount-error"
        type="number"
        required={false}
        hasError={false}
        error={undefined}
        value={10}
        onValueChange={onValueChange}
        rawDraft={null}
        onRawDraftChange={vi.fn()}
        onDraftChange={onDraftChange}
        onInteract={vi.fn()}
        rest={{}}
      />,
    );
    const input = screen.getByRole('textbox');
    for (const text of ['1e309', '1e-']) {
      fireEvent.input(input, { target: { value: text } });
      expect(onDraftChange).toHaveBeenLastCalledWith({ text, message: InvalidNumericDraftMessage });
    }
    expect(onValueChange).not.toHaveBeenCalled();
    fireEvent.input(input, { target: { value: '   ' } });
    expect(onValueChange).toHaveBeenCalledWith(null);
    expect(onDraftChange).toHaveBeenLastCalledWith(undefined);
  });

  it('keeps touch-only errors visible after changing and blurring a nonnumeric field', () => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: {
        email: {
          type: 'email',
          value: 'first@example.com',
          validations: [{ rule: ValidationRuleName.Email, message: 'Invalid email' }],
        },
      },
    };
    render(
      <WtForm schema={schema} onValidSubmit={vi.fn()}>
        <WtField path="email" label="Email" showErrorsOnTouchOnly />
      </WtForm>,
    );
    const field = screen.getByLabelText('Email');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(field, { target: { value: 'invalid' } });
    expect(screen.getByRole('alert').textContent).toBe('Invalid email');
    fireEvent.blur(field);
    fireEvent.change(field, { target: { value: 'still-invalid' } });
    expect(screen.getByRole('alert').textContent).toBe('Invalid email');
  });

  it.each(['import', 'scoped reset'] as const)(
    'drops focused formatting after a %s while the editor is hidden in Activity',
    (operation) => {
      const schema: AuthoringSchema = {
        version: '1',
        fields: { amount: { type: 'number', precision: PrecisionMode.Decimal, value: '10' } },
      };
      function Harness({ hidden }: { hidden: boolean }) {
        return (
          <WtForm schema={schema} onValidSubmit={vi.fn()}>
            {(api) => (
              <>
                <Activity mode={hidden ? 'hidden' : 'visible'}>
                  <WtField path="amount" label="Amount" />
                </Activity>
                <button
                  type="button"
                  onClick={() => {
                    if (operation === 'import') api.engine.importState(api.engine.exportState());
                    else api.engine.dispatch({ type: CommandType.Reset, path: 'amount' });
                  }}
                >
                  Reset
                </button>
              </>
            )}
          </WtForm>
        );
      }

      const view = render(<Harness hidden={false} />);
      const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
      fireEvent.change(input, { target: { value: '10.00' } });
      expect(input.value).toBe('10.00');
      view.rerender(<Harness hidden />);
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
      view.rerender(<Harness hidden={false} />);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' }).value).toBe('10');
    },
  );

  it('resets valid numeric formatting under a manually supplied validation provider', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: '10', precision: PrecisionMode.Decimal } });
    const view = render(
      <WtEngineContext.Provider value={{ engine, validation, resolveUiField: () => undefined }}>
        <WtField path="amount" label="Amount" />
      </WtEngineContext.Provider>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.change(input, { target: { value: '10.00' } });
    expect(input.value).toBe('10.00');
    act(() => engine.importState(engine.exportState()));
    expect(input.value).toBe('10');
    view.unmount();
    engine.destroy();
  });

  it('updates the required attribute when a valid field gains or loses a runtime rule', () => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: { code: { type: 'text', value: 'present' } },
    };
    function Harness() {
      const api = useWtEngine(schema);
      const history = useWtHistory(api.engine);
      return (
        <>
          <WtField engine={api} path="code" />
          <button
            type="button"
            onClick={() =>
              api.dispatch({
                type: CommandType.PatchMetadata,
                path: 'code',
                payload: {
                  validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
                },
              })
            }
          >
            Require
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="button" onClick={history.redo}>
            Redo
          </button>
        </>
      );
    }
    render(<Harness />);
    const input = screen.getByRole('textbox');
    expect(input.hasAttribute('required')).toBe(false);
    fireEvent.click(screen.getByText('Require'));
    expect(input.getAttribute('aria-required')).toBe('true');
    expect(input.hasAttribute('required')).toBe(true);
    fireEvent.click(screen.getByText('Undo'));
    expect(input.hasAttribute('required')).toBe(false);
    fireEvent.click(screen.getByText('Redo'));
    expect(input.hasAttribute('required')).toBe(true);
  });

  it('tracks focused formatting on a mounted collection field after removal and undo', () => {
    const schema = {
      items: { collection: { itemSchema: { amount: { value: 10 } } } },
      other: { value: 0 },
    };
    const path = 'items[0].amount';
    function Harness() {
      const api = useWtEngine(schema);
      const history = useWtHistory(api.engine);
      return (
        <>
          <WtField engine={api} path={path} type="number" label="Amount" />
          <button type="button" onClick={() => api.engine.appendItem('items')}>
            Add row
          </button>
          <button type="button" onClick={() => api.engine.removeItem('items', 0)}>
            Remove row
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="button" onClick={() => api.setValue('other', 1)}>
            Edit other
          </button>
          <button type="button" onClick={() => api.setValue(path, 10)}>
            Write amount
          </button>
        </>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }));
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.click(screen.getByRole('button', { name: 'Remove row' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(input.value).toBe('10');

    fireEvent.change(input, { target: { value: '10.00' } });
    expect(input.value).toBe('10.00');
    fireEvent.click(screen.getByRole('button', { name: 'Edit other' }));
    expect(input.value).toBe('10.00');
    fireEvent.click(screen.getByRole('button', { name: 'Write amount' }));
    expect(input.value).toBe('10');
  });

  it('displays the committed value when a plugin clamps a numeric edit', () => {
    const clamp: WtPluginFactory = () => ({
      name: 'clamp',
      init: () => {},
      onDestroy: () => {},
      deriveCommands: (command) => {
        if (
          command.type !== CommandType.SetValue ||
          command.path !== 'amount' ||
          typeof command.payload !== 'number' ||
          command.payload <= 10
        )
          return [];
        return [
          {
            type: CommandType.SetValue,
            path: 'amount',
            payload: 10,
            origin: CommandOrigin.System,
          },
        ];
      },
    });
    render(
      <WtForm
        schema={{ version: '1', fields: { amount: { type: 'number', value: 10 } } }}
        options={{ plugins: [clamp] }}
        onValidSubmit={vi.fn()}
      >
        <WtField path="amount" label="Amount" />
      </WtForm>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.change(input, { target: { value: '20.00' } });
    expect(input.value).toBe('10');
  });

  it('trims normalized numeric text and keeps whitespace-prefixed incomplete edits quiet until blur', () => {
    render(
      <WtForm
        schema={{ version: '1', fields: { amount: { type: 'number', value: 10 } } }}
        textResolver={{ numericInput: (text) => text }}
        onValidSubmit={vi.fn()}
      >
        <WtField path="amount" label="Amount" />
      </WtForm>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.change(input, { target: { value: ' 42 ' } });
    expect(input.value).toBe(' 42 ');
    fireEvent.blur(input);
    expect(input.value).toBe('42');
    fireEvent.change(input, { target: { value: ' -' } });
    expect(input.value).toBe(' -');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(input);
    expect(screen.getByRole('alert').textContent).toBe(InvalidNumericDraftMessage);
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(input.value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears numeric rawDraft on external undo/reset and resets state on path or visibility changes', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        show: { type: 'checkbox', value: true },
        first: {
          type: 'number',
          value: 42,
          ui: { label: 'First' },
          visibility: { rule: 'show == true', onHide: HiddenValueBehavior.Preserve },
        },
        second: {
          type: 'number',
          value: 7,
          ui: { label: 'Second' },
        },
      },
    };

    const api: { current: UseWtEngineResult | null } = { current: null };
    function Harness() {
      const [path, setPath] = useState<'first' | 'second'>('first');
      const wt = useWtEngine(schema);
      api.current = wt;
      return (
        <div>
          <WtField engine={wt} path={path} />
          <button type="button" onClick={() => setPath('second')}>
            Switch
          </button>
        </div>
      );
    }

    render(<Harness />);
    const input = screen.getByLabelText('First') as HTMLInputElement;
    expect(input.value).toBe('42');

    const setRawNumericDraft = (el: HTMLInputElement, raw: string) =>
      fireEvent.input(el, { target: { value: raw } });

    // Type non-finite draft (stored locally, engine still holds 42)
    setRawNumericDraft(input, '1e309');
    expect(api.current?.getValue('first')).toBe(42);

    // External engine value change clears stale draft
    act(() => {
      api.current?.setValue('first', 99);
    });
    expect(input.value).toBe('99');

    // Visibility toggle clears draft
    setRawNumericDraft(input, '1e309');
    act(() => {
      api.current?.setValue('show', false);
    });
    expect(screen.queryByLabelText('First')).toBeNull();
    act(() => {
      api.current?.setValue('show', true);
    });
    expect((screen.getByLabelText('First') as HTMLInputElement).value).toBe('99');

    // Path switch resets displayed value cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    expect((screen.getByLabelText('Second') as HTMLInputElement).value).toBe('7');
  });

  it('destroys hook-owned engine on real unmount while surviving StrictMode double-subscribe', async () => {
    const onDestroy = vi.fn();
    const plugin: WtPlugin = {
      name: 'lifecycle-probe',
      init: () => {},
      onDestroy,
    };
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: { name: { type: 'text', value: 'ok' } },
    };

    function Probe() {
      const wt = useWtEngine(schema, { plugins: [plugin] });
      return <span>{String(wt.getValue('name'))}</span>;
    }

    const { unmount } = render(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
    await flushMicrotasks();
    expect(screen.getByText('ok')).toBeTruthy();
    expect(onDestroy).not.toHaveBeenCalled();

    unmount();
    await flushMicrotasks();
    expect(onDestroy).toHaveBeenCalledTimes(1);
  });

  it('does not poison retries after a failed initial compile and does not re-register functions', () => {
    const badSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        broken: { type: 'computed', rule: 'missingRef + 1' },
      },
    };
    const goodSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        x: { type: 'number', value: 4, precision: PrecisionMode.Standard },
        doubled: { type: 'computed', rule: 'DOUBLE(x)' },
      },
    };
    const fnOpt = [
      {
        name: 'DOUBLE',
        arity: { kind: ArityKind.Exact, count: 1 } as const,
        evaluate: ([v]: readonly unknown[]) => Number(v) * 2,
      },
    ];

    let attempt = 0;
    let caught = false;
    function RetryHarness({ schema }: { schema: AuthoringSchema }) {
      attempt += 1;
      const wt = useWtEngine(schema, { functions: fnOpt });
      return <span data-testid="out">{String(wt.getValue('doubled'))}</span>;
    }

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      try {
        render(<RetryHarness schema={badSchema} />);
      } catch {
        caught = true;
      }
      expect(caught).toBe(true);
      expect(attempt).toBeGreaterThan(0);

      render(<RetryHarness schema={goodSchema} />);
      expect(screen.getByTestId('out').textContent).toBe('8');
    } finally {
      consoleSpy.mockRestore();
    }
  });

  describe('failed imperative compile', () => {
    function expectInvalidCompile(
      api: UseWtEngineResult,
      options: Omit<UseWtEngineOptions, 'engineOptions'>,
    ) {
      expect(() => act(() => api.compile({ broken: { rule: '1 +' } }, options))).toThrow(
        expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }),
      );
    }

    it('preserves the built-in required validator without publishing temporary results', () => {
      const schema = {
        code: {
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
        },
      };
      const { result } = renderHook(() => useWtEngine(schema));
      const { validation } = result.current;
      expect(validation.validateField('code').valid).toBe(false);
      const onResults = vi.fn();
      const onStatus = vi.fn();
      const stopResults = validation.subscribeToValidations(onResults);
      const stopStatus = validation.subscribeToValidationStatus(onStatus);

      expectInvalidCompile(result.current, {
        validators: { [ValidationRuleName.Required]: () => true },
      });

      stopResults();
      stopStatus();
      expect.soft(onResults).not.toHaveBeenCalled();
      expect.soft(onStatus).not.toHaveBeenCalled();
      expect(result.current.validation.validateField('code').valid).toBe(false);
    });

    it('discards a new validator', () => {
      const { result } = renderHook(() => useWtEngine());
      const name = 'transient';
      expectInvalidCompile(result.current, { validators: { [name]: () => true } });
      expect(result.current.validation.hasValidator(name)).toBe(false);
    });

    it('skips plugin hooks for invalid syntax and leaves no plugin behind on retry', async () => {
      const { result, unmount } = renderHook(() => useWtEngine());
      const init = vi.fn();
      const onCompile = vi.fn();
      const onDestroy = vi.fn();
      const plugin: WtPluginFactory = () => ({ name: 'transient', init, onCompile, onDestroy });

      expectInvalidCompile(result.current, { plugins: [plugin] });
      expect(init).not.toHaveBeenCalled();
      expect(onDestroy).not.toHaveBeenCalled();
      act(() => result.current.compile({ code: { value: 'ok' } }));
      expect(onCompile).not.toHaveBeenCalled();

      unmount();
      await flushMicrotasks();
      expect(onDestroy).not.toHaveBeenCalled();
    });

    it('accepts the same function on retry and keeps functions registered before the attempt', () => {
      const { result } = renderHook(() => useWtEngine());
      const seed = 'SEED';
      const double = 'DOUBLE';
      act(() =>
        result.current.registerFunction(seed, { kind: ArityKind.Exact, count: 0 }, () => 5),
      );
      const options: UseWtEngineOptions = {
        functions: [
          {
            name: double,
            arity: { kind: ArityKind.Exact, count: 1 },
            evaluate: ([value]) => Number(value) * 2,
          },
        ],
      };

      expectInvalidCompile(result.current, options);
      const registry = result.current.engine.getFunctionRegistry();
      expect(registry.get(seed)).toBeDefined();
      expect.soft(registry.get(double)).toBeUndefined();
      act(() => result.current.compile({ answer: { rule: `${double}(${seed}())` } }, options));
      expect(result.current.getValue('answer')).toBe(10);
    });
  });

  it('sets uiSchema before firing subscribeToCompiles listeners and updates on schema prop swap', () => {
    const schemaV1: AuthoringSchema = {
      version: '1.0',
      fields: { alpha: { type: 'text', value: 'one', ui: { label: 'Alpha Label' } } },
    };
    const schemaV2: AuthoringSchema = {
      version: '2.0',
      fields: { beta: { type: 'text', value: 'two', ui: { label: 'Beta Label' } } },
    };

    const observedLabels: Array<string | undefined> = [];
    const api: { current: UseWtEngineResult | null } = { current: null };
    function FormHarness({ schema }: { schema: AuthoringSchema }) {
      const wt = useWtEngine(schema);
      api.current = wt;
      const version = useEngineVersion(wt.engine);
      return (
        <div>
          <span data-testid="ver">{version}</span>
          <span data-testid="schema-ver">{wt.schemaVersion}</span>
        </div>
      );
    }

    const { rerender } = render(<FormHarness schema={schemaV1} />);
    const versionBefore = Number(screen.getByTestId('ver').textContent);
    expect(api.current).not.toBeNull();
    const capturedApi = api.current;
    if (!capturedApi) return;

    const unsub = capturedApi.engine.subscribeToCompiles(() => {
      observedLabels.push(capturedApi.resolveUiField('beta')?.ui?.label);
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      rerender(<FormHarness schema={schemaV2} />);
      unsub();

      expect(observedLabels).toEqual(['Beta Label']);
      expect(screen.getByTestId('schema-ver').textContent).toBe('2.0');
      expect(Number(screen.getByTestId('ver').textContent)).toBeGreaterThan(versionBefore);
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('guards WtForm async submit callbacks against unmount and resets submitted on recompile', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        email: {
          type: 'text',
          value: 'ada@example.com',
          ui: { label: 'Email' },
          validations: [{ rule: ValidationRuleName.Required, message: 'Email required' }],
        },
      },
    };
    let resolveAsync: ((valid: boolean) => void) | undefined;
    const onValidSubmit = vi.fn();
    const capturedWt: { current: UseWtEngineResult | null } = { current: null };

    const { unmount } = render(
      <WtForm schema={schema} onValidSubmit={onValidSubmit}>
        {(wt) => {
          capturedWt.current = wt;
          return (
            <div>
              <WtField path="email" showErrorsOnTouchOnly />
              <button type="submit">Send</button>
            </div>
          );
        }}
      </WtForm>,
    );

    expect(capturedWt.current).not.toBeNull();
    const activeWt = capturedWt.current;
    if (!activeWt) return;
    const asyncService = new AsyncValidationService(activeWt.validation, {
      debounceMs: 0,
    });
    asyncService.registerAsyncValidator(
      'email',
      ({ path }) =>
        new Promise((resolve) => {
          resolveAsync = (valid) =>
            resolve(valid ? { path, valid } : { path, valid, message: 'Taken' });
        }),
    );

    // Trigger pending async validation then submit, and unmount before it settles
    act(() => {
      activeWt.setValue('email', 'grace@example.com');
    });
    void asyncService.validateAsync('email', 'grace@example.com');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    unmount();
    await act(async () => {
      resolveAsync?.(true);
      await Promise.resolve();
    });
    expect(onValidSubmit).not.toHaveBeenCalled();

    // Verify submitted flag resets on recompile (touch-gated error hides again)
    const emptySchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        title: {
          type: 'text',
          value: '',
          ui: { label: 'Title' },
          validations: [{ rule: ValidationRuleName.Required, message: 'Title required' }],
        },
      },
    };
    const secondWt: { current: UseWtEngineResult | null } = { current: null };
    render(
      <WtForm schema={emptySchema} onValidSubmit={() => {}}>
        {(wt) => {
          secondWt.current = wt;
          return (
            <div>
              <WtField path="title" showErrorsOnTouchOnly />
              <button type="submit">Submit</button>
            </div>
          );
        }}
      </WtForm>,
    );

    expect(screen.queryByText('Title required')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    await waitFor(() => {
      expect(screen.getByText('Title required')).toBeTruthy();
    });

    act(() => {
      secondWt.current?.compile({
        version: '2.0',
        fields: {
          title: {
            type: 'text',
            value: '',
            ui: { label: 'Title' },
            validations: [{ rule: ValidationRuleName.Required, message: 'Title required' }],
          },
        },
      });
    });
    expect(screen.queryByText('Title required')).toBeNull();
  });

  it.each([false, true])(
    'rejects a draft entered during submit (pending validator: %s)',
    async (pending) => {
      const schema: AuthoringSchema = {
        version: '1',
        fields: { amount: { type: 'number', value: 10 } },
      };
      const onValidSubmit = vi.fn();
      const onInvalidSubmit = vi.fn();
      const captured: { current?: WtValidation } = {};
      render(
        <WtForm schema={schema} onValidSubmit={onValidSubmit} onInvalidSubmit={onInvalidSubmit}>
          {({ validation }) => {
            captured.current = validation;
            return <button type="submit">Submit invoice</button>;
          }}
        </WtForm>,
      );

      const validation = captured.current;
      if (!validation) throw new Error('Expected the validation runtime');
      let finishCheck = () => {};
      const check = new Promise<readonly []>((resolve) => {
        finishCheck = () => resolve([]);
      });
      if (pending) {
        validation.setAsyncValidationSource({
          waitForPending: () => check,
          getResolvedResults: () => [],
        });
      }
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Submit invoice' }));
        validation.setDraft('amount', { text: '1e-', message: InvalidNumericDraftMessage });
        expect(onValidSubmit).not.toHaveBeenCalled();
        expect(onInvalidSubmit).not.toHaveBeenCalled();
        finishCheck();
      });

      expect(onValidSubmit).not.toHaveBeenCalled();
      expect(onInvalidSubmit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          ready: false,
          errorsByPath: { amount: [InvalidNumericDraftMessage] },
        }),
      );
    },
  );

  it('renders radio fields, distinguishes colliding select/radio options, renders rule fields as output, and forwards rest/placeholder', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        choice: {
          type: 'radio',
          value: 1,
          ui: {
            label: 'Choice',
            options: [
              { label: 'String One', value: '1' },
              { label: 'Number One', value: 1 },
            ],
          },
        },
        flag: {
          type: 'select',
          value: true,
          ui: {
            label: 'Flag',
            options: [
              { label: 'Bool True', value: true },
              { label: 'String True', value: 'true' },
            ],
          },
        },
        notes: {
          type: 'textarea',
          value: '',
          ui: { label: 'Notes', placeholder: 'Write here' },
        },
        derived: {
          type: 'number',
          rule: '10 + 5',
          ui: { label: 'Derived' },
        },
      },
    };

    const wtRef: { current: UseWtEngineResult | null } = { current: null };
    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => {
          wtRef.current = wt;
          return (
            <div>
              <WtField path="choice" data-testid="radio-group" />
              <WtField path="flag" data-testid="flag-select" />
              <WtField path="notes" data-testid="notes-area" />
              <WtField path="derived" data-testid="derived-out" />
            </div>
          );
        }}
      </WtForm>,
    );

    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    expect(radios[1]?.checked).toBe(true);
    fireEvent.click(radios[0] as HTMLInputElement);
    expect(wtRef.current?.getValue('choice')).toBe('1');
    fireEvent.click(radios[1] as HTMLInputElement);
    expect(wtRef.current?.getValue('choice')).toBe(1);

    const select = screen.getByTestId('flag-select') as HTMLSelectElement;
    const stringOption = Array.from(select.options).find((opt) => opt.text === 'String True');
    expect(stringOption).toBeDefined();
    fireEvent.change(select, { target: { value: stringOption?.value ?? '' } });
    expect(wtRef.current?.getValue('flag')).toBe('true');

    const textarea = screen.getByTestId('notes-area') as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe('Write here');

    const derived = screen.getByTestId('derived-out');
    expect(derived.tagName).toBe('OUTPUT');
    expect(derived.textContent).toBe('15');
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

  it('handles options prop changes cleanly while ignoring structurally identical inline options', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        a: { type: 'number', value: 0.1, precision: PrecisionMode.Standard },
        b: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        sum: { type: 'computed', rule: 'a + b' },
      },
    };
    const resources: Array<{ active: boolean }> = [];
    const pluginFactory: WtPluginFactory = () => {
      const resource = { active: false };
      resources.push(resource);
      return {
        name: `opts-probe-${resources.length}`,
        init: () => {
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };

    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function OptionsHarness({ options }: { options: UseWtEngineOptions }) {
      const wt = useWtEngine(schema, options);
      apiRef.current = wt;
      return (
        <div>
          <span data-testid="ver">{wt.schemaVersion}</span>
          <span data-testid="sum">{String(wt.getValue('sum'))}</span>
        </div>
      );
    }

    const { rerender, unmount } = render(
      <OptionsHarness
        options={{
          schemaVersion: '1.0',
          engineOptions: { defaultPrecision: PrecisionMode.Standard },
          plugins: [pluginFactory],
        }}
      />,
    );
    expect(screen.getByTestId('ver').textContent).toBe('1.0');
    expect(Number(screen.getByTestId('sum').textContent)).not.toBe(0.3);
    expect(resources).toHaveLength(1);
    expect(resources[0]?.active).toBe(true);

    // Mutate value, then re-render with a fresh structurally identical options literal
    act(() => {
      apiRef.current?.setValue('a', 5);
    });
    rerender(
      <OptionsHarness
        options={{
          schemaVersion: '1.0',
          engineOptions: { defaultPrecision: PrecisionMode.Standard },
          plugins: [pluginFactory],
        }}
      />,
    );
    expect(apiRef.current?.getValue('a')).toBe(5);
    expect(resources).toHaveLength(1);
    expect(resources[0]?.active).toBe(true);

    // Changing compile option schemaVersion recompiles the live engine without destroying it
    rerender(
      <OptionsHarness
        options={{
          schemaVersion: '1.5',
          engineOptions: { defaultPrecision: PrecisionMode.Standard },
          plugins: [pluginFactory],
        }}
      />,
    );
    await flushMicrotasks();
    expect(screen.getByTestId('ver').textContent).toBe('1.5');
    expect(resources).toHaveLength(1);
    expect(resources[0]?.active).toBe(true);

    // Changing engineOptions.defaultPrecision creates a distinct resource and destroys only the old one
    rerender(
      <OptionsHarness
        options={{
          schemaVersion: '1.5',
          engineOptions: { defaultPrecision: PrecisionMode.Decimal },
          plugins: [pluginFactory],
        }}
      />,
    );
    await flushMicrotasks();
    expect(screen.getByTestId('sum').textContent).toBe('0.3');
    expect(resources).toHaveLength(2);
    expect(resources[0]?.active).toBe(false);
    expect(resources[1]?.active).toBe(true);

    unmount();
    await flushMicrotasks();
    expect(resources[1]?.active).toBe(false);
  });

  it('registers plugins and validators before compile in api.compile(), keeps uiSchema when onCompile throws, and swaps engineOptions cleanly under StrictMode', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loggedErrors: unknown[][] = [];
    const onCompileGood = vi.fn();
    const observedValidInListener: boolean[] = [];

    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function ImperativeHarness() {
      const wt = useWtEngine(undefined, {
        engineOptions: {
          logger: {
            warn: (...args: unknown[]) => warnSpy(...args),
            error: (...args: unknown[]) => loggedErrors.push(args),
          },
        },
      });
      apiRef.current = wt;
      return <span data-testid="ver">{wt.schemaVersion ?? 'none'}</span>;
    }

    render(<ImperativeHarness />);
    expect(apiRef.current).not.toBeNull();
    const activeApi = apiRef.current;
    if (!activeApi) return;

    const unsub = activeApi.engine.subscribeToCompiles(() => {
      observedValidInListener.push(activeApi.validation.validateField('code').valid);
    });

    const schemaV1: AuthoringSchema = {
      version: '1.0',
      fields: {
        code: {
          type: 'text',
          value: 'BAD',
          ui: { label: 'Code v1' },
          validations: [{ rule: 'startsWithOk', message: 'Must start with OK' }],
        },
      },
    };

    act(() => {
      activeApi.compile(schemaV1, {
        validators: {
          startsWithOk: (val) => typeof val === 'string' && val.startsWith('OK'),
        },
        plugins: [
          {
            name: 'ordered-plugin',
            init: () => {},
            onCompile: onCompileGood,
            onDestroy: () => {},
          },
          {
            name: 'throwing-compile-plugin',
            init: () => {},
            onCompile: () => {
              throw new Error('boom in onCompile');
            },
            onDestroy: () => {},
          },
        ],
      });
    });
    unsub();

    expect(onCompileGood).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(observedValidInListener).toEqual([false]);
    expect(activeApi.resolveUiField('code')?.ui?.label).toBe('Code v1');
    expect(loggedErrors.some((args) => args[0] === 'Plugin onCompile error:')).toBe(true);

    // Recompile with a second AuthoringSchema while throwing onCompile plugin stays attached:
    // uiSchema must advance to Code v2 and NOT roll back to Code v1.
    act(() => {
      activeApi.compile({
        version: '2.0',
        fields: {
          code: { type: 'text', value: 'OK-1', ui: { label: 'Code v2' } },
        },
      });
    });
    expect(activeApi.resolveUiField('code')?.ui?.label).toBe('Code v2');
    warnSpy.mockRestore();

    // engineOptions swap under <StrictMode> stays clean with per-engine plugin factory ownership
    const strictResources: Array<{ active: boolean }> = [];
    const strictPluginFactory: WtPluginFactory = () => {
      const resource = { active: false };
      strictResources.push(resource);
      return {
        name: `strict-swap-probe-${strictResources.length}`,
        init: () => {
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };
    const strictSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        a: { type: 'number', value: 0.1, precision: PrecisionMode.Standard },
        b: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        sum: { type: 'computed', rule: 'a + b' },
      },
    };
    function StrictSwap({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(strictSchema, {
        engineOptions: { defaultPrecision: precision },
        plugins: [strictPluginFactory],
      });
      return <span data-testid="strict-sum">{String(wt.getValue('sum'))}</span>;
    }

    const strictView = render(
      <StrictMode>
        <StrictSwap precision={PrecisionMode.Standard} />
      </StrictMode>,
    );
    expect(strictResources).toHaveLength(1);
    expect(strictResources[0]?.active).toBe(true);

    strictView.rerender(
      <StrictMode>
        <StrictSwap precision={PrecisionMode.Decimal} />
      </StrictMode>,
    );
    expect(screen.getByTestId('strict-sum').textContent).toBe('0.3');
    expect(strictResources).toHaveLength(2);
    expect(strictResources[0]?.active).toBe(false);
    expect(strictResources[1]?.active).toBe(true);

    strictView.unmount();
    await flushMicrotasks();
    expect(strictResources[1]?.active).toBe(false);
  });

  it('rejects engineOptions replacement when a raw WtPlugin instance is supplied without destroying the live resource', () => {
    const resource = { active: false };
    const rawPlugin: WtPlugin = {
      name: 'raw-react-plugin',
      init: () => {
        resource.active = true;
      },
      onDestroy: () => {
        resource.active = false;
      },
    };
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: { x: { type: 'number', value: 1, precision: PrecisionMode.Standard } },
    };
    function RawHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(schema, {
        engineOptions: { defaultPrecision: precision },
        plugins: [rawPlugin],
      });
      return <span>{String(wt.getValue('x'))}</span>;
    }

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = render(<RawHarness precision={PrecisionMode.Standard} />);
      expect(resource.active).toBe(true);

      let caught: unknown;
      try {
        view.rerender(<RawHarness precision={PrecisionMode.Decimal} />);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WtProtocolError);
      expect((caught as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(resource.active).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('replays imperative registerPlugin and api.compile plugin factories across engineOptions replacement', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        a: { type: 'number', value: 0.1, precision: PrecisionMode.Standard },
        b: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        sum: { type: 'computed', rule: 'a + b' },
      },
    };
    const registeredResources: Array<{ active: boolean }> = [];
    const compiledResources: Array<{ active: boolean }> = [];
    const registeredFactory: WtPluginFactory = () => {
      const resource = { active: false };
      registeredResources.push(resource);
      return {
        name: `imp-reg-${registeredResources.length}`,
        init: () => {
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };
    const compiledFactory: WtPluginFactory = () => {
      const resource = { active: false };
      compiledResources.push(resource);
      return {
        name: `imp-compile-${compiledResources.length}`,
        init: () => {
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };

    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function ImperativeFactoryHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span data-testid="imp-sum">{String(wt.getValue('sum') ?? '')}</span>;
    }

    const view = render(<ImperativeFactoryHarness precision={PrecisionMode.Standard} />);
    act(() => {
      apiRef.current?.registerPlugin(registeredFactory);
      apiRef.current?.compile(schema, { plugins: [compiledFactory] });
    });
    expect(registeredResources).toHaveLength(1);
    expect(registeredResources[0]?.active).toBe(true);
    expect(compiledResources).toHaveLength(1);
    expect(compiledResources[0]?.active).toBe(true);

    view.rerender(<ImperativeFactoryHarness precision={PrecisionMode.Decimal} />);
    expect(screen.getByTestId('imp-sum').textContent).toBe('0.3');
    expect(registeredResources).toHaveLength(2);
    expect(registeredResources[0]?.active).toBe(false);
    expect(registeredResources[1]?.active).toBe(true);
    expect(compiledResources).toHaveLength(2);
    expect(compiledResources[0]?.active).toBe(false);
    expect(compiledResources[1]?.active).toBe(true);

    view.unmount();
    await flushMicrotasks();
    expect(registeredResources[1]?.active).toBe(false);
    expect(compiledResources[1]?.active).toBe(false);
  });

  it('does not record a plugin whose init() throws in registerPlugin()', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        a: { type: 'number', value: 0.1, precision: PrecisionMode.Standard },
        b: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        sum: { type: 'computed', rule: 'a + b' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function ThrowingInitHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(schema, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span data-testid="throw-sum">{String(wt.getValue('sum'))}</span>;
    }

    const view = render(<ThrowingInitHarness precision={PrecisionMode.Standard} />);
    const badRawInit = vi.fn(() => {
      throw new Error('raw init boom');
    });
    const badFactoryInit = vi.fn(() => {
      throw new Error('factory init boom');
    });

    expect(() =>
      apiRef.current?.registerPlugin({
        name: 'failing-raw',
        init: badRawInit,
        onDestroy: () => {},
      }),
    ).toThrow('raw init boom');
    expect(() =>
      apiRef.current?.registerPlugin(() => ({
        name: 'failing-factory',
        init: badFactoryInit,
        onDestroy: () => {},
      })),
    ).toThrow('factory init boom');

    // Neither failed raw plugin nor failed factory blocks or re-runs on engineOptions swap
    view.rerender(<ThrowingInitHarness precision={PrecisionMode.Decimal} />);
    expect(screen.getByTestId('throw-sum').textContent).toBe('0.3');
    expect(badRawInit).toHaveBeenCalledTimes(1);
    expect(badFactoryInit).toHaveBeenCalledTimes(1);

    view.unmount();
    await flushMicrotasks();
  });

  it('blocks engineOptions replacement when a raw WtPlugin is registered via registerPlugin() or api.compile()', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: { x: { type: 'number', value: 1, precision: PrecisionMode.Standard } },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Case 1: raw plugin via api.registerPlugin()
      const regResource = { active: false };
      const regApi: { current: UseWtEngineResult | null } = { current: null };
      function RegHarness({ precision }: { precision: PrecisionMode }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, logger: {} },
        });
        regApi.current = wt;
        return <span>{String(wt.getValue('x'))}</span>;
      }
      const regView = render(<RegHarness precision={PrecisionMode.Standard} />);
      const regEngineBefore = regApi.current?.engine;
      regApi.current?.registerPlugin({
        name: 'raw-imperative',
        init: () => {
          regResource.active = true;
        },
        onDestroy: () => {
          regResource.active = false;
        },
      });
      expect(regResource.active).toBe(true);

      let regCaught: unknown;
      try {
        regView.rerender(<RegHarness precision={PrecisionMode.Decimal} />);
      } catch (error) {
        regCaught = error;
      }
      expect(regCaught).toBeInstanceOf(WtProtocolError);
      expect((regCaught as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(regApi.current?.engine).toBe(regEngineBefore);
      expect(regResource.active).toBe(true);
      regView.unmount();

      // Case 2: raw plugin via api.compile(schema, { plugins: [rawPlugin] })
      const compResource = { active: false };
      const compApi: { current: UseWtEngineResult | null } = { current: null };
      function CompHarness({ precision }: { precision: PrecisionMode }) {
        const wt = useWtEngine(undefined, {
          engineOptions: { defaultPrecision: precision, logger: {} },
        });
        compApi.current = wt;
        return <span>{String(wt.getValue('x') ?? '')}</span>;
      }
      const compView = render(<CompHarness precision={PrecisionMode.Standard} />);
      const compEngineBefore = compApi.current?.engine;
      act(() => {
        compApi.current?.compile(schema, {
          plugins: [
            {
              name: 'raw-compiled',
              init: () => {
                compResource.active = true;
              },
              onDestroy: () => {
                compResource.active = false;
              },
            },
          ],
        });
      });
      expect(compResource.active).toBe(true);

      let compCaught: unknown;
      try {
        compView.rerender(<CompHarness precision={PrecisionMode.Decimal} />);
      } catch (error) {
        compCaught = error;
      }
      expect(compCaught).toBeInstanceOf(WtProtocolError);
      expect((compCaught as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(compApi.current?.engine).toBe(compEngineBefore);
      expect(compResource.active).toBe(true);
      compView.unmount();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('replays imperative api.registerFunction across engineOptions replacement with decimal precision', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        a: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        total: { type: 'computed', rule: 'TENTH() + a' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function FunctionHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span data-testid="fn-total">{String(wt.getValue('total') ?? '')}</span>;
    }

    const view = render(<FunctionHarness precision={PrecisionMode.Standard} />);
    const engineBefore = apiRef.current?.engine;
    act(() => {
      apiRef.current?.registerFunction('TENTH', { kind: ArityKind.Exact, count: 0 }, () => 0.1);
      apiRef.current?.compile(schema);
    });
    expect(apiRef.current?.getValue('total')).not.toBe(0.3);

    view.rerender(<FunctionHarness precision={PrecisionMode.Decimal} />);
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('total')).toBe('0.3');
    expect(screen.getByTestId('fn-total').textContent).toBe('0.3');

    act(() => {
      apiRef.current?.setValue('a', 0.5);
    });
    expect(apiRef.current?.getValue('total')).toBe('0.6');

    view.unmount();
    await flushMicrotasks();
  });

  it('replays functions and validators passed via imperative api.compile across engineOptions replacement', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        b: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        total: {
          type: 'computed',
          rule: 'ADD_PAIR(0.1, 0) + b',
          validations: [{ rule: 'withinLimit', message: 'Exceeds limit' }],
        },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function CompileExtHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span data-testid="comp-total">{String(wt.getValue('total') ?? '')}</span>;
    }

    const view = render(<CompileExtHarness precision={PrecisionMode.Standard} />);
    const engineBefore = apiRef.current?.engine;
    act(() => {
      apiRef.current?.compile(schema, {
        functions: [
          {
            name: 'ADD_PAIR',
            arity: { kind: ArityKind.Exact, count: 2 },
            evaluate: ([left, right]) => Number(left) + Number(right),
          },
        ],
        validators: {
          withinLimit: (val) =>
            (typeof val === 'number' || typeof val === 'string') && Number(val) <= 1,
        },
      });
    });
    expect(apiRef.current?.validation.validateField('total').valid).toBe(true);

    view.rerender(<CompileExtHarness precision={PrecisionMode.Decimal} />);
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('total')).toBe('0.3');
    expect(apiRef.current?.validation.validateField('total').valid).toBe(true);

    act(() => {
      apiRef.current?.setValue('b', 1.2);
    });
    expect(apiRef.current?.getValue('total')).toBe('1.3');
    const failed = apiRef.current?.validation.validateField('total');
    expect(failed?.valid).toBe(false);
    expect(failed?.errors[0]?.message).toBe('Exceeds limit');

    view.unmount();
    await flushMicrotasks();
  });

  it('replays a prototype method and the validator installed by a compile listener on replacement', () => {
    class Twice {
      readonly name = 'TWICE';
      readonly arity = { kind: ArityKind.Exact, count: 1 } as const;
      evaluate([value]: readonly unknown[]) {
        return Number(value) * 2;
      }
    }
    const { result, rerender } = renderHook<UseWtEngineResult, PrecisionMode>(
      (defaultPrecision) => useWtEngine(undefined, { engineOptions: { defaultPrecision } }),
      { initialProps: PrecisionMode.Standard },
    );
    const api = result.current;
    const twice = new Twice();
    const rule = 'check';
    const schema = {
      answer: { rule: `${twice.name}(3)`, validations: [{ rule, message: 'Rejected' }] },
    };
    const unsubscribe = api.engine.subscribeToCompiles(() =>
      api.registerValidator(rule, () => false),
    );
    act(() => api.compile(schema, { functions: [twice], validators: { [rule]: () => true } }));
    unsubscribe();
    const expected = 6;
    expect(api.getValue('answer')).toBe(expected);
    expect(api.validation.validateField('answer').valid).toBe(false);

    rerender(PrecisionMode.Decimal);
    expect(result.current.engine).not.toBe(api.engine);
    expect(result.current.getValue('answer')).toBe(expected);
    expect(result.current.validation.validateField('answer').valid).toBe(false);
  });

  it('preserves function arity and pure: false metadata across engineOptions replacement', async () => {
    let liveThreshold = 3;
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        score: {
          type: 'number',
          value: 5,
          precision: PrecisionMode.Standard,
          validations: [{ rule: 'score >= LIVE_MIN()', message: 'Below live minimum' }],
        },
        withOffset: { type: 'computed', rule: 'LIVE_MIN(2)' },
        tooManyArgs: { type: 'computed', rule: 'LIVE_MIN(1, 2)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function MetadataHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span>{String(wt.getValue('withOffset') ?? '')}</span>;
    }

    const view = render(<MetadataHarness precision={PrecisionMode.Standard} />);
    const mutableArity = { kind: ArityKind.Range, min: 0, max: 1 };
    act(() => {
      apiRef.current?.registerFunction(
        'LIVE_MIN',
        mutableArity,
        ([offset]) => liveThreshold + (offset === undefined ? 0 : Number(offset)),
        { pure: false },
      );
      mutableArity.max = 99;
      apiRef.current?.compile(schema);
    });

    view.rerender(<MetadataHarness precision={PrecisionMode.Decimal} />);
    const replayed = apiRef.current?.engine.getFunctionRegistry().get('LIVE_MIN');
    expect(replayed?.pure).toBe(false);
    expect(replayed?.arity).toEqual({ kind: ArityKind.Range, min: 0, max: 1 });
    expect(apiRef.current?.getValue('withOffset')).toBe(5);

    const arityNode = apiRef.current?.engine.getBlackboard().get('tooManyArgs');
    expect(arityNode?.kind).toBe('error');
    if (arityNode?.kind === 'error') {
      expect(arityNode.error.code).toBe(ErrorCode.EvalInvalidArguments);
    }

    const firstCheck = apiRef.current?.validation.validateField('score');
    expect(firstCheck?.valid).toBe(true);
    liveThreshold = 10;
    const secondCheck = apiRef.current?.validation.validateField('score');
    expect(secondCheck?.valid).toBe(false);
    expect(secondCheck?.errors[0]?.message).toBe('Below live minimum');

    view.unmount();
    await flushMicrotasks();
  });

  it('retains invalid validator results, whitespace-trimmed overrides, and rejects blank names across replacement', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        tag: {
          type: 'text',
          value: 'v2',
          validations: [{ rule: 'customCheck', message: 'Tag mismatch' }],
        },
      },
    };
    const initialValidator = (value: unknown) => value === 'v1';
    const propOverrideValidator = (value: unknown) => value === 'v3';
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function ValidatorHarness({
      precision,
      validators,
    }: {
      precision: PrecisionMode;
      validators: Readonly<Record<string, (value: unknown) => boolean>>;
    }) {
      const wt = useWtEngine(schema, {
        engineOptions: { defaultPrecision: precision, logger: {} },
        validators,
      });
      apiRef.current = wt;
      return <span>{String(wt.getValue('tag') ?? '')}</span>;
    }

    const initialMap = { customCheck: initialValidator };
    const view = render(
      <ValidatorHarness precision={PrecisionMode.Standard} validators={initialMap} />,
    );
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(false);

    act(() => {
      apiRef.current?.registerValidator('  customCheck  ', (value) => value === 'v2');
    });
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(true);

    let blankError: unknown;
    try {
      apiRef.current?.registerValidator('   ', () => true);
    } catch (error) {
      blankError = error;
    }
    expect(blankError).toBeInstanceOf(WtProtocolError);
    expect((blankError as WtProtocolError).code).toBe(ErrorCode.InvalidValidatorName);

    // Same prop validator reference does not clobber the imperative trimmed override
    view.rerender(<ValidatorHarness precision={PrecisionMode.Decimal} validators={initialMap} />);
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(true);
    act(() => {
      apiRef.current?.setValue('tag', 'v1');
    });
    const invalidAfterSwap = apiRef.current?.validation.validateField('tag');
    expect(invalidAfterSwap?.valid).toBe(false);
    expect(invalidAfterSwap?.errors[0]?.message).toBe('Tag mismatch');

    // Updated prop validator callback overrides normalized key on engineOptions swap
    view.rerender(
      <ValidatorHarness
        precision={PrecisionMode.Standard}
        validators={{ ' customCheck ': propOverrideValidator }}
      />,
    );
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(false);
    act(() => {
      apiRef.current?.setValue('tag', 'v3');
    });
    expect(apiRef.current?.validation.validateField('tag').valid).toBe(true);

    view.unmount();
    await flushMicrotasks();
  });

  it('does not record rejected DuplicateFunction or RegistryFrozen registerFunction calls', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        x: { type: 'number', value: 4, precision: PrecisionMode.Standard },
        out: { type: 'computed', rule: 'DOUBLE(x)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function RejectedFnHarness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span>{String(wt.getValue('out') ?? '')}</span>;
    }

    const view = render(<RejectedFnHarness precision={PrecisionMode.Standard} />);
    act(() => {
      apiRef.current?.registerFunction(
        'DOUBLE',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 2,
      );
    });

    let dupError: unknown;
    try {
      apiRef.current?.registerFunction(
        'DOUBLE',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 999,
      );
    } catch (error) {
      dupError = error;
    }
    expect(dupError).toBeInstanceOf(WtProtocolError);
    expect((dupError as WtProtocolError).code).toBe(ErrorCode.DuplicateFunction);

    act(() => {
      apiRef.current?.compile(schema);
    });
    expect(apiRef.current?.getValue('out')).toBe(8);

    let frozenNewError: unknown;
    try {
      apiRef.current?.registerFunction('LATE_FN', { kind: ArityKind.Exact, count: 0 }, () => 1);
    } catch (error) {
      frozenNewError = error;
    }
    expect(frozenNewError).toBeInstanceOf(WtProtocolError);
    expect((frozenNewError as WtProtocolError).code).toBe(ErrorCode.RegistryFrozen);

    let frozenDupError: unknown;
    try {
      apiRef.current?.registerFunction(
        'DOUBLE',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 500,
      );
    } catch (error) {
      frozenDupError = error;
    }
    expect(frozenDupError).toBeInstanceOf(WtProtocolError);
    expect((frozenDupError as WtProtocolError).code).toBe(ErrorCode.RegistryFrozen);

    view.rerender(<RejectedFnHarness precision={PrecisionMode.Decimal} />);
    expect(apiRef.current?.getValue('out')).toBe(8);
    expect(apiRef.current?.engine.getFunctionRegistry().get('LATE_FN')).toBeUndefined();

    view.unmount();
    await flushMicrotasks();
  });

  it('still blocks engineOptions replacement for an initial raw WtPlugin after an intermediate render omits plugins', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: { x: { type: 'number', value: 1, precision: PrecisionMode.Standard } },
    };
    const resource = { active: false };
    const rawPlugin: WtPlugin = {
      name: 'initial-raw-plugin',
      init: () => {
        resource.active = true;
      },
      onDestroy: () => {
        resource.active = false;
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function OmittedPluginHarness({
      precision,
      includePlugin,
    }: {
      precision: PrecisionMode;
      includePlugin: boolean;
    }) {
      const options: UseWtEngineOptions = includePlugin
        ? { engineOptions: { defaultPrecision: precision, logger: {} }, plugins: [rawPlugin] }
        : { engineOptions: { defaultPrecision: precision, logger: {} } };
      const wt = useWtEngine(schema, options);
      apiRef.current = wt;
      return <span>{String(wt.getValue('x'))}</span>;
    }

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const view = render(
        <OmittedPluginHarness precision={PrecisionMode.Standard} includePlugin={true} />,
      );
      const engineBefore = apiRef.current?.engine;
      expect(resource.active).toBe(true);

      // Intermediate render omits plugins without replacing engineOptions
      view.rerender(
        <OmittedPluginHarness precision={PrecisionMode.Standard} includePlugin={false} />,
      );
      expect(apiRef.current?.engine).toBe(engineBefore);
      expect(resource.active).toBe(true);

      let caught: unknown;
      try {
        view.rerender(
          <OmittedPluginHarness precision={PrecisionMode.Decimal} includePlugin={false} />,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WtProtocolError);
      expect((caught as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(apiRef.current?.engine).toBe(engineBefore);
      expect(resource.active).toBe(true);

      view.unmount();
      await flushMicrotasks();
      expect(resource.active).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('keeps live engine, validation, uiSchema, extensions, state, and plugin resource intact on failed engineOptions replacement', async () => {
    const validSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        note: {
          type: 'text',
          value: 'initial',
          ui: { label: 'Original Note' },
          validations: [{ rule: 'noteCheck', message: 'Invalid note' }],
        },
      },
    };
    const cyclicSchema: AuthoringSchema = {
      version: '2.0',
      fields: {
        note: {
          type: 'computed',
          rule: 'other + 1',
          ui: { label: 'Broken Note' },
        },
        other: {
          type: 'computed',
          rule: 'note + 1',
        },
      },
    };
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      // Subcase A: failing plugin factory init() during replacement with updated validator
      const initResources: Array<{ active: boolean }> = [];
      let initCalls = 0;
      const flakyFactory: WtPluginFactory = () => {
        initCalls += 1;
        const callIndex = initCalls;
        const resource = { active: false };
        initResources.push(resource);
        return {
          name: `flaky-${callIndex}`,
          init: () => {
            if (callIndex === 2) {
              throw new Error('candidate init boom');
            }
            resource.active = true;
          },
          onDestroy: () => {
            resource.active = false;
          },
        };
      };
      const apiA: { current: UseWtEngineResult | null } = { current: null };
      function FlakyHarness({
        precision,
        validators,
      }: {
        precision: PrecisionMode;
        validators: Readonly<Record<string, (value: unknown) => boolean>>;
      }) {
        const wt = useWtEngine(validSchema, {
          engineOptions: { defaultPrecision: precision, logger: {} },
          plugins: [flakyFactory],
          validators,
        });
        apiA.current = wt;
        return <span>{String(wt.getValue('note') ?? '')}</span>;
      }

      const viewA = render(
        <FlakyHarness
          precision={PrecisionMode.Standard}
          validators={{ noteCheck: (v) => v === 'edited' }}
        />,
      );
      const engineA = apiA.current?.engine;
      const validationA = apiA.current?.validation;
      const uiSchemaA = apiA.current?.uiSchema;
      act(() => {
        apiA.current?.setValue('note', 'edited');
      });
      expect(apiA.current?.validation.validateField('note').valid).toBe(true);

      let caughtA: unknown;
      try {
        viewA.rerender(
          <FlakyHarness
            precision={PrecisionMode.Decimal}
            validators={{ noteCheck: (v) => v === 'ONLY_CANDIDATE' }}
          />,
        );
      } catch (error) {
        caughtA = error;
      }
      expect(caughtA).toBeInstanceOf(Error);
      expect((caughtA as Error).message).toBe('candidate init boom');
      expect(apiA.current?.engine).toBe(engineA);
      expect(apiA.current?.validation).toBe(validationA);
      expect(apiA.current?.uiSchema).toBe(uiSchemaA);
      expect(apiA.current?.resolveUiField('note')?.ui?.label).toBe('Original Note');
      expect(apiA.current?.getValue('note')).toBe('edited');
      expect(apiA.current?.validation.validateField('note').valid).toBe(true);
      expect(initResources).toHaveLength(2);
      expect(initResources[0]?.active).toBe(true);
      expect(initResources[1]?.active).toBe(false);
      viewA.unmount();
      await flushMicrotasks();
      expect(initResources[0]?.active).toBe(false);

      // Subcase B: invalid candidate schema paired with updated validator
      const schemaResources: Array<{ active: boolean }> = [];
      const goodFactory: WtPluginFactory = () => {
        const resource = { active: false };
        schemaResources.push(resource);
        return {
          name: `good-${schemaResources.length}`,
          init: () => {
            resource.active = true;
          },
          onDestroy: () => {
            resource.active = false;
          },
        };
      };
      const apiB: { current: UseWtEngineResult | null } = { current: null };
      function CyclicSwapHarness({
        schema,
        precision,
        validators,
      }: {
        schema: AuthoringSchema;
        precision: PrecisionMode;
        validators: Readonly<Record<string, (value: unknown) => boolean>>;
      }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, logger: {} },
          plugins: [goodFactory],
          validators,
        });
        apiB.current = wt;
        return <span>{String(wt.getValue('note') ?? '')}</span>;
      }

      const viewB = render(
        <CyclicSwapHarness
          schema={validSchema}
          precision={PrecisionMode.Standard}
          validators={{ noteCheck: (v) => v === 'kept' }}
        />,
      );
      const engineB = apiB.current?.engine;
      const validationB = apiB.current?.validation;
      const uiSchemaB = apiB.current?.uiSchema;
      act(() => {
        apiB.current?.setValue('note', 'kept');
      });
      expect(apiB.current?.validation.validateField('note').valid).toBe(true);

      let caughtB: unknown;
      try {
        viewB.rerender(
          <CyclicSwapHarness
            schema={cyclicSchema}
            precision={PrecisionMode.Decimal}
            validators={{ noteCheck: (v) => v === 'NEVER_APPLIED' }}
          />,
        );
      } catch (error) {
        caughtB = error;
      }
      expect(caughtB).toBeInstanceOf(WtProtocolError);
      expect((caughtB as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
      expect(apiB.current?.engine).toBe(engineB);
      expect(apiB.current?.validation).toBe(validationB);
      expect(apiB.current?.uiSchema).toBe(uiSchemaB);
      expect(apiB.current?.resolveUiField('note')?.ui?.label).toBe('Original Note');
      expect(apiB.current?.getValue('note')).toBe('kept');
      expect(apiB.current?.validation.validateField('note').valid).toBe(true);
      expect(schemaResources).toHaveLength(2);
      expect(schemaResources[0]?.active).toBe(true);
      expect(schemaResources[1]?.active).toBe(false);
      viewB.unmount();
      await flushMicrotasks();
      expect(schemaResources[0]?.active).toBe(false);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('ignores structurally identical inline options literals without duplicate registration or recompile', async () => {
    const onInit = vi.fn();
    const onCompile = vi.fn();
    const onDestroy = vi.fn();
    const apiRef: { current: UseWtEngineResult | null } = { current: null };

    function InlineOptionsHarness({
      tick,
      precision,
      omitPersistent,
    }: {
      tick: number;
      precision: PrecisionMode;
      omitPersistent: boolean;
    }) {
      const inlineSchema: AuthoringSchema = {
        version: '1.0',
        fields: {
          x: {
            type: 'number',
            value: 1,
            precision: PrecisionMode.Standard,
            validations: [{ rule: 'positive', message: 'Must be positive' }],
          },
          y: { type: 'computed', rule: 'INC(x)' },
        },
      };
      const baseOptions: UseWtEngineOptions = {
        engineOptions: {
          defaultPrecision: precision,
          logger: { warn: () => {}, error: () => {} },
        },
        validators: {
          positive: (val) => typeof val === 'number' && val > 0,
        },
      };
      const options: UseWtEngineOptions = omitPersistent
        ? baseOptions
        : {
            ...baseOptions,
            functions: [
              {
                name: 'INC',
                arity: { kind: ArityKind.Exact, count: 1 },
                evaluate: ([val]) => Number(val) + 1,
              },
            ],
            plugins: [
              () => ({
                name: `inline-plugin-${tick}`,
                init: onInit,
                onCompile,
                onDestroy,
              }),
            ],
          };
      const wt = useWtEngine(inlineSchema, options);
      apiRef.current = wt;
      return <span data-testid="inline-y">{String(wt.getValue('y'))}</span>;
    }

    const view = render(
      <InlineOptionsHarness tick={1} precision={PrecisionMode.Standard} omitPersistent={false} />,
    );
    const engineBefore = apiRef.current?.engine;
    const validationBefore = apiRef.current?.validation;
    act(() => {
      apiRef.current?.setValue('x', 41);
    });
    expect(apiRef.current?.getValue('y')).toBe(42);

    view.rerender(
      <InlineOptionsHarness tick={2} precision={PrecisionMode.Standard} omitPersistent={false} />,
    );
    view.rerender(
      <InlineOptionsHarness tick={3} precision={PrecisionMode.Standard} omitPersistent={false} />,
    );
    // Omitting functions and plugins on later renders does not unregister them or recompile
    view.rerender(
      <InlineOptionsHarness tick={4} precision={PrecisionMode.Standard} omitPersistent={true} />,
    );
    expect(apiRef.current?.engine).toBe(engineBefore);
    expect(apiRef.current?.validation).toBe(validationBefore);
    expect(apiRef.current?.getValue('x')).toBe(41);
    expect(apiRef.current?.getValue('y')).toBe(42);
    expect(apiRef.current?.validation.validateField('x').valid).toBe(true);
    expect(onInit).toHaveBeenCalledTimes(1);
    expect(onCompile).toHaveBeenCalledTimes(1);
    expect(onDestroy).toHaveBeenCalledTimes(0);

    // Persistent initial function and plugin factory replay once on engineOptions replacement
    view.rerender(
      <InlineOptionsHarness tick={5} precision={PrecisionMode.Decimal} omitPersistent={true} />,
    );
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('y')).toBe(2);
    expect(onInit).toHaveBeenCalledTimes(2);
    expect(onCompile).toHaveBeenCalledTimes(2);
    expect(onDestroy).toHaveBeenCalledTimes(1);

    view.unmount();
    await flushMicrotasks();
    expect(onDestroy).toHaveBeenCalledTimes(2);
  });

  it('replays initial and imperative extensions across React 19 Activity hidden teardown and reveal', async () => {
    const initResources: Array<{ active: boolean }> = [];
    const impResources: Array<{ active: boolean }> = [];
    const initFactory: WtPluginFactory = () => {
      const resource = { active: false };
      initResources.push(resource);
      return {
        name: `activity-init-${initResources.length}`,
        init: () => {
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };
    const impFactory: WtPluginFactory = () => {
      const resource = { active: false };
      impResources.push(resource);
      return {
        name: `activity-imp-${impResources.length}`,
        init: () => {
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        x: {
          type: 'number',
          value: 2,
          validations: [
            { rule: 'initEven', message: 'Must be even' },
            { rule: 'impUnderTen', message: 'Must be under 10' },
          ],
        },
        fromInit: { type: 'computed', rule: 'ADD_ONE(x)' },
        fromImp: { type: 'computed', rule: 'TRIPLE(x)' },
      },
    };
    const initialOptions: UseWtEngineOptions = {
      engineOptions: { logger: {} },
      functions: [
        {
          name: 'ADD_ONE',
          arity: { kind: ArityKind.Exact, count: 1 },
          evaluate: ([val]) => Number(val) + 1,
        },
      ],
      validators: {
        initEven: (val) => typeof val === 'number' && val % 2 === 0,
      },
      plugins: [initFactory],
    };

    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function ActivityChild() {
      const wt = useWtEngine(undefined, initialOptions);
      apiRef.current = wt;
      return <span data-testid="act-imp">{String(wt.getValue('fromImp') ?? '')}</span>;
    }

    const view = render(
      <Activity mode="visible">
        <ActivityChild />
      </Activity>,
    );
    const engineBefore = apiRef.current?.engine;
    act(() => {
      apiRef.current?.registerFunction(
        'TRIPLE',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 3,
      );
      apiRef.current?.registerValidator(
        'impUnderTen',
        (val) => typeof val === 'number' && val < 10,
      );
      apiRef.current?.registerPlugin(impFactory);
      apiRef.current?.compile(schema);
      apiRef.current?.setValue('x', 6);
    });
    expect(apiRef.current?.getValue('fromInit')).toBe(7);
    expect(apiRef.current?.getValue('fromImp')).toBe(18);
    expect(apiRef.current?.validation.validateField('x').valid).toBe(true);
    expect(initResources).toHaveLength(1);
    expect(initResources[0]?.active).toBe(true);
    expect(impResources).toHaveLength(1);
    expect(impResources[0]?.active).toBe(true);

    // Hide inside React 19 <Activity> and flush microtask teardown
    view.rerender(
      <Activity mode="hidden">
        <ActivityChild />
      </Activity>,
    );
    await flushMicrotasks();
    expect(initResources[0]?.active).toBe(false);
    expect(impResources[0]?.active).toBe(false);

    // Reveal again: extensions replay once (no DuplicateFunction) and saved edits rehydrate
    view.rerender(
      <Activity mode="visible">
        <ActivityChild />
      </Activity>,
    );
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('x')).toBe(6);
    expect(apiRef.current?.getValue('fromInit')).toBe(7);
    expect(apiRef.current?.getValue('fromImp')).toBe(18);
    expect(apiRef.current?.validation.validateField('x').valid).toBe(true);
    expect(initResources).toHaveLength(2);
    expect(initResources[0]?.active).toBe(false);
    expect(initResources[1]?.active).toBe(true);
    expect(impResources).toHaveLength(2);
    expect(impResources[0]?.active).toBe(false);
    expect(impResources[1]?.active).toBe(true);

    act(() => {
      apiRef.current?.setValue('x', 11);
    });
    const afterEdit = apiRef.current?.validation.validateField('x');
    expect(afterEdit?.valid).toBe(false);
    expect(afterEdit?.errors.map((err) => err.rule).sort()).toEqual(['impUnderTen', 'initEven']);

    view.unmount();
    await flushMicrotasks();
    expect(initResources[1]?.active).toBe(false);
    expect(impResources[1]?.active).toBe(false);
  });

  it('preserves imperative schemaVersion and schemaRegistry across engineOptions swap and Activity restore', async () => {
    const itemSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        price: { type: 'number', value: 0.1, precision: PrecisionMode.Standard },
        qty: { type: 'number', value: 1, precision: PrecisionMode.Standard },
        lineTotal: { type: 'computed', rule: 'price * qty' },
      },
    };
    const refSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        items: { type: 'collection', collection: { itemSchema: 'Item' } },
        grandTotal: { type: 'computed', rule: 'SUM(items[*].lineTotal)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function Harness({ precision }: { precision: PrecisionMode }) {
      const wt = useWtEngine(undefined, {
        engineOptions: { defaultPrecision: precision, logger: {} },
      });
      apiRef.current = wt;
      return <span data-testid="ver">{wt.schemaVersion ?? 'none'}</span>;
    }

    const view = render(
      <Activity mode="visible">
        <Harness precision={PrecisionMode.Standard} />
      </Activity>,
    );
    act(() => {
      apiRef.current?.compile(refSchema, {
        schemaVersion: 'custom-v2',
        schemaRegistry: { Item: itemSchema },
      });
    });
    expect(apiRef.current?.schemaVersion).toBe('custom-v2');
    act(() => {
      apiRef.current?.appendItem('items', { price: 0.1, qty: 1 });
      apiRef.current?.appendItem('items', { price: 0.2, qty: 1 });
    });
    expect(apiRef.current?.getValue('grandTotal')).toBeCloseTo(0.3, 10);

    // Swap engineOptions: Standard to Decimal keeps custom-v2 and schemaRegistry
    view.rerender(
      <Activity mode="visible">
        <Harness precision={PrecisionMode.Decimal} />
      </Activity>,
    );
    expect(apiRef.current?.schemaVersion).toBe('custom-v2');
    act(() => {
      apiRef.current?.appendItem('items', { price: 0.1, qty: 1 });
      apiRef.current?.appendItem('items', { price: 0.2, qty: 1 });
    });
    expect(apiRef.current?.getValue('grandTotal')).toBe('0.3');

    // Hide inside React 19 <Activity>, flush microtask teardown, then reveal
    view.rerender(
      <Activity mode="hidden">
        <Harness precision={PrecisionMode.Decimal} />
      </Activity>,
    );
    await flushMicrotasks();

    view.rerender(
      <Activity mode="visible">
        <Harness precision={PrecisionMode.Decimal} />
      </Activity>,
    );
    expect(apiRef.current?.schemaVersion).toBe('custom-v2');
    expect(apiRef.current?.engine.getCollectionRows('items')).toHaveLength(2);
    expect(apiRef.current?.getValue('grandTotal')).toBe('0.3');

    view.unmount();
    await flushMicrotasks();
  });

  it('keeps lastSchema and lastCompileOptions intact after failed imperative or prop-driven compile', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const itemSchema: AuthoringSchema = {
        version: '1.0',
        fields: { amount: { type: 'number', value: 5, precision: PrecisionMode.Standard } },
      };
      const validSchema: AuthoringSchema = {
        version: '1.0',
        fields: {
          items: { type: 'collection', collection: { itemSchema: 'Line' } },
          total: { type: 'computed', rule: 'SUM(items[*].amount)' },
        },
      };
      const missingRefSchema: AuthoringSchema = {
        version: '2.0',
        fields: {
          items: { type: 'collection', collection: { itemSchema: 'MissingRef' } },
        },
      };
      const cyclicSchema: AuthoringSchema = {
        version: '3.0',
        fields: {
          a: { type: 'computed', rule: 'b + 1' },
          b: { type: 'computed', rule: 'a + 1' },
        },
      };
      const apiRef: { current: UseWtEngineResult | null } = { current: null };
      function Harness({
        schema,
        precision,
        schemaVersion,
        schemaRegistry,
      }: {
        schema?: AuthoringSchema;
        precision: PrecisionMode;
        schemaVersion?: string;
        schemaRegistry?: Record<string, AuthoringSchema>;
      }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, logger: {} },
          ...(schemaVersion !== undefined ? { schemaVersion } : {}),
          ...(schemaRegistry !== undefined ? { schemaRegistry } : {}),
        });
        apiRef.current = wt;
        return <span>{wt.schemaVersion ?? ''}</span>;
      }

      const view = render(
        <Harness
          schema={validSchema}
          precision={PrecisionMode.Standard}
          schemaVersion="good-v1"
          schemaRegistry={{ Line: itemSchema }}
        />,
      );
      expect(apiRef.current?.schemaVersion).toBe('good-v1');

      // Failed imperative compile leaves prior schema and compile config untouched
      expect(() =>
        apiRef.current?.compile(missingRefSchema, { schemaVersion: 'bad-imp' }),
      ).toThrow();
      expect(apiRef.current?.schemaVersion).toBe('good-v1');

      // Subsequent engineOptions swap with schema omitted still compiles the prior valid schema & config
      view.rerender(
        <Harness
          precision={PrecisionMode.Decimal}
          schemaVersion="good-v1"
          schemaRegistry={{ Line: itemSchema }}
        />,
      );
      expect(apiRef.current?.schemaVersion).toBe('good-v1');
      act(() => {
        apiRef.current?.appendItem('items', { amount: 12 });
      });
      expect(apiRef.current?.getValue('total')).toBe('12');
      const engineBeforePropError = apiRef.current?.engine;

      // Failed prop-driven same-engine recompile keeps live engine, schema, compile config, and state intact
      let propError: unknown;
      try {
        view.rerender(
          <Harness
            schema={cyclicSchema}
            precision={PrecisionMode.Decimal}
            schemaVersion="bad-prop"
            schemaRegistry={{ Line: itemSchema }}
          />,
        );
      } catch (error) {
        propError = error;
      }
      expect(propError).toBeInstanceOf(WtProtocolError);
      expect((propError as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
      expect(apiRef.current?.engine).toBe(engineBeforePropError);
      expect(apiRef.current?.schemaVersion).toBe('good-v1');
      expect(apiRef.current?.getValue('total')).toBe('12');

      view.unmount();
      await flushMicrotasks();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('applies explicit declarative schemaVersion and schemaRegistry overrides, removals, and async schema loads', async () => {
    const itemV1: AuthoringSchema = {
      version: '1.0',
      fields: { amount: { type: 'number', value: 10, precision: PrecisionMode.Standard } },
    };
    const itemV2: AuthoringSchema = {
      version: '1.0',
      fields: { amount: { type: 'number', value: 25, precision: PrecisionMode.Standard } },
    };
    const schema: AuthoringSchema = {
      version: 'schema-default-1.0',
      fields: {
        items: { type: 'collection', collection: { itemSchema: 'Row' } },
        total: { type: 'computed', rule: 'SUM(items[*].amount)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function Harness({
      activeSchema,
      schemaVersion,
      schemaRegistry,
    }: {
      activeSchema?: AuthoringSchema;
      schemaVersion?: string;
      schemaRegistry?: Record<string, AuthoringSchema>;
    }) {
      const wt = useWtEngine(activeSchema, {
        engineOptions: { logger: {} },
        ...(schemaVersion !== undefined ? { schemaVersion } : {}),
        ...(schemaRegistry !== undefined ? { schemaRegistry } : {}),
      });
      apiRef.current = wt;
      return <span>{wt.schemaVersion ?? 'uncompiled'}</span>;
    }

    // Starts uncompiled with declarative compile options, then loads schema later
    const view = render(<Harness schemaVersion="prop-v1" schemaRegistry={{ Row: itemV1 }} />);
    expect(apiRef.current?.compiled).toBe(false);

    view.rerender(
      <Harness activeSchema={schema} schemaVersion="prop-v1" schemaRegistry={{ Row: itemV1 }} />,
    );
    expect(apiRef.current?.schemaVersion).toBe('prop-v1');
    act(() => {
      apiRef.current?.appendItem('items');
    });
    expect(apiRef.current?.getValue('total')).toBe(10);

    // Imperative compile overrides version while structurally identical inline props preserve it
    act(() => {
      apiRef.current?.compile(schema, {
        schemaVersion: 'imp-v2',
        schemaRegistry: { Row: itemV1 },
      });
      apiRef.current?.appendItem('items', { amount: 99 });
    });
    const inlineSchemaCopy: AuthoringSchema = JSON.parse(JSON.stringify(schema)) as AuthoringSchema;
    const inlineRegCopy: Record<string, AuthoringSchema> = {
      Row: JSON.parse(JSON.stringify(itemV1)) as AuthoringSchema,
    };
    view.rerender(
      <Harness
        activeSchema={inlineSchemaCopy}
        schemaVersion="prop-v1"
        schemaRegistry={inlineRegCopy}
      />,
    );
    expect(apiRef.current?.schemaVersion).toBe('imp-v2');
    expect(apiRef.current?.getValue('total')).toBe(99);

    // Explicit declarative schemaRegistry change overrides active registry
    view.rerender(
      <Harness activeSchema={schema} schemaVersion="prop-v1" schemaRegistry={{ Row: itemV2 }} />,
    );
    act(() => {
      apiRef.current?.appendItem('items');
    });
    expect(apiRef.current?.getValue('total')).toBe(25);

    // Explicit removal of schemaVersion prop restores authoring schema.version
    view.rerender(<Harness activeSchema={schema} schemaRegistry={{ Row: itemV2 }} />);
    expect(apiRef.current?.schemaVersion).toBe('schema-default-1.0');

    view.unmount();
    await flushMicrotasks();
  });

  it('reactively updates prop and imperative validators in place without recompiling or losing edits, history, row keys, or PATCH_METADATA', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        code: {
          type: 'text',
          value: 'ALPHA',
          validations: [{ rule: 'check', message: 'Code rejected' }],
        },
        bonus: { type: 'number', value: 1, precision: PrecisionMode.Standard },
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0',
              fields: { label: { type: 'text', value: 'row' } },
            },
          },
        },
      },
    };
    const onCompile = vi.fn();
    const compileListener = vi.fn();
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    const rowKeysRef: { current: readonly string[] } = { current: [] };
    const historyRef: { current: ReturnType<typeof useWtHistory> | null } = { current: null };

    function FieldProbe() {
      const field = useWtField(apiRef.current as UseWtEngineResult, 'code');
      return <span data-testid="field-error">{field.error ?? 'ok'}</span>;
    }

    function FormBody({ wt }: { wt: UseWtEngineResult }) {
      apiRef.current = wt;
      const collection = useWtCollection(wt.engine, 'items');
      rowKeysRef.current = collection.rows.map((r) => r.key);
      const history = useWtHistory(wt.engine);
      historyRef.current = history;
      return (
        <>
          <span data-testid="engine-valid">
            {String(wt.validations.find((r) => r.path === 'code')?.valid ?? true)}
          </span>
          <WtField path="code" />
          <FieldProbe />
        </>
      );
    }

    const pluginFactory: WtPluginFactory = () => ({
      name: 'compile-spy',
      init: () => {},
      onCompile,
      onDestroy: () => {},
    });

    function Harness({
      precision,
      validators,
    }: {
      precision: PrecisionMode;
      validators: Readonly<Record<string, (val: unknown) => boolean>>;
    }) {
      return (
        <WtForm
          schema={schema}
          options={{
            engineOptions: { defaultPrecision: precision, logger: {} },
            plugins: [pluginFactory],
            validators,
          }}
          onValidSubmit={() => {}}
        >
          {(wt) => <FormBody wt={wt} />}
        </WtForm>
      );
    }

    const fn1 = (val: unknown) => val === 'ALPHA';
    const fn2 = (val: unknown) => val === 'BETA';

    const view = render(
      <Activity mode="visible">
        <Harness precision={PrecisionMode.Standard} validators={{ check: fn1 }} />
      </Activity>,
    );
    const engineBefore = apiRef.current?.engine;
    const validationBefore = apiRef.current?.validation;
    const unsubCompile = engineBefore?.subscribeToCompiles(compileListener);
    expect(onCompile).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('engine-valid').textContent).toBe('true');
    expect(screen.getByTestId('field-error').textContent).toBe('ok');

    act(() => {
      apiRef.current?.appendItem('items', { label: 'first' });
      apiRef.current?.setValue('code', 'BETA');
      apiRef.current?.dispatch({
        type: CommandType.PatchMetadata,
        path: 'bonus',
        payload: { rule: '10 + 5' },
        origin: CommandOrigin.System,
      });
    });
    const rowKeysBefore = [...rowKeysRef.current];
    const undoBefore = historyRef.current?.depth.undo ?? 0;
    expect(screen.getByTestId('engine-valid').textContent).toBe('false');
    expect(screen.getByTestId('field-error').textContent).toBe('Code rejected');
    expect(apiRef.current?.getValue('bonus')).toBe(15);

    // Swap prop validator callback in place
    view.rerender(
      <Activity mode="visible">
        <Harness precision={PrecisionMode.Standard} validators={{ check: fn2 }} />
      </Activity>,
    );
    expect(apiRef.current?.engine).toBe(engineBefore);
    expect(apiRef.current?.validation).toBe(validationBefore);
    expect(onCompile).toHaveBeenCalledTimes(1);
    expect(compileListener).toHaveBeenCalledTimes(0);
    expect(apiRef.current?.getValue('code')).toBe('BETA');
    expect(apiRef.current?.getValue('bonus')).toBe(15);
    expect(rowKeysRef.current).toEqual(rowKeysBefore);
    expect(historyRef.current?.depth.undo).toBe(undoBefore);
    expect(screen.getByTestId('engine-valid').textContent).toBe('true');
    expect(screen.getByTestId('field-error').textContent).toBe('ok');

    // Survives engineOptions replacement
    unsubCompile?.();
    view.rerender(
      <Activity mode="visible">
        <Harness precision={PrecisionMode.Decimal} validators={{ check: fn2 }} />
      </Activity>,
    );
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(screen.getByTestId('engine-valid').textContent).toBe('false');
    act(() => {
      apiRef.current?.setValue('code', 'BETA');
    });
    expect(screen.getByTestId('engine-valid').textContent).toBe('true');

    // Survives React 19 <Activity> hide/reveal
    view.rerender(
      <Activity mode="hidden">
        <Harness precision={PrecisionMode.Decimal} validators={{ check: fn2 }} />
      </Activity>,
    );
    await flushMicrotasks();
    view.rerender(
      <Activity mode="visible">
        <Harness precision={PrecisionMode.Decimal} validators={{ check: fn2 }} />
      </Activity>,
    );
    expect(apiRef.current?.getValue('code')).toBe('BETA');
    expect(screen.getByTestId('engine-valid').textContent).toBe('true');

    // Imperative registerValidator notifies subscribed UI immediately when result changes
    act(() => {
      apiRef.current?.registerValidator('check', (val) => val === 'GAMMA');
    });
    expect(screen.getByTestId('engine-valid').textContent).toBe('false');
    expect(screen.getByTestId('field-error').textContent).toBe('Code rejected');

    view.unmount();
    await flushMicrotasks();
  });

  it('avoids extra notifications for inline validator arrows, stabilizes duplicate trimmed keys, and tracks uncompiled validator additions', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        x: {
          type: 'number',
          value: 5,
          validations: [{ rule: 'check', message: 'bad x' }],
        },
      },
    };
    let renderCount = 0;
    const validationNotifies = vi.fn();
    const apiRef: { current: UseWtEngineResult | null } = { current: null };

    function InlineHarness({ tick }: { tick: number }) {
      renderCount += 1;
      const wt = useWtEngine(schema, {
        engineOptions: { logger: {} },
        validators: {
          check: (val) => typeof val === 'number' && val > 0,
        },
      });
      apiRef.current = wt;
      return <span data-testid="tick">{tick}</span>;
    }

    const view = render(<InlineHarness tick={1} />);
    const unsub = apiRef.current?.validation.subscribeToValidations(validationNotifies);
    const rendersAfterMount = renderCount;

    view.rerender(<InlineHarness tick={2} />);
    view.rerender(<InlineHarness tick={3} />);
    expect(validationNotifies).toHaveBeenCalledTimes(0);
    expect(renderCount).toBe(rendersAfterMount + 2);
    unsub?.();
    view.unmount();
    await flushMicrotasks();

    // Duplicate trimmed keys keep last-write-wins without flipping on identical rerenders
    const firstFn = (val: unknown) => val === 1;
    const secondFn = (val: unknown) => val === 5;
    function DupKeyHarness({ tick }: { tick: number }) {
      const wt = useWtEngine(schema, {
        engineOptions: { logger: {} },
        validators: { check: firstFn, ' check ': secondFn },
      });
      apiRef.current = wt;
      return <span>{tick}</span>;
    }
    const dupView = render(<DupKeyHarness tick={1} />);
    expect(apiRef.current?.validation.validateField('x').valid).toBe(true);
    dupView.rerender(<DupKeyHarness tick={2} />);
    expect(apiRef.current?.validation.validateField('x').valid).toBe(true);
    dupView.unmount();
    await flushMicrotasks();

    // Uncompiled hook records newly added prop validators before schema arrives
    function UncompiledHarness({
      activeSchema,
      validators,
    }: {
      activeSchema?: AuthoringSchema;
      validators: Readonly<Record<string, (val: unknown) => boolean>>;
    }) {
      const wt = useWtEngine(activeSchema, { engineOptions: { logger: {} }, validators });
      apiRef.current = wt;
      return <span>{String(wt.compiled)}</span>;
    }
    const lateFn = (val: unknown) => val === 5;
    const uncompiledView = render(<UncompiledHarness validators={{}} />);
    uncompiledView.rerender(<UncompiledHarness validators={{ check: lateFn }} />);
    uncompiledView.rerender(
      <UncompiledHarness activeSchema={schema} validators={{ check: lateFn }} />,
    );
    expect(apiRef.current?.validation.validateField('x').valid).toBe(true);
    uncompiledView.unmount();
    await flushMicrotasks();
  });

  it('rejects Activity restoration when a destroyed raw WtPlugin instance was registered', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const schema: AuthoringSchema = {
        version: '1.0',
        fields: { x: { type: 'number', value: 1, precision: PrecisionMode.Standard } },
      };
      const rawPlugin: WtPlugin = {
        name: 'raw-activity',
        init: vi.fn(),
        onDestroy: vi.fn(),
      };
      function RawActivityChild() {
        const wt = useWtEngine(schema, {
          engineOptions: { logger: {} },
          plugins: [rawPlugin],
        });
        return <span>{String(wt.getValue('x'))}</span>;
      }

      const view = render(
        <Activity mode="visible">
          <RawActivityChild />
        </Activity>,
      );
      expect(rawPlugin.init).toHaveBeenCalledTimes(1);

      view.rerender(
        <Activity mode="hidden">
          <RawActivityChild />
        </Activity>,
      );
      await flushMicrotasks();
      expect(rawPlugin.onDestroy).toHaveBeenCalledTimes(1);

      let caught: unknown;
      try {
        view.rerender(
          <Activity mode="visible">
            <RawActivityChild />
          </Activity>,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WtProtocolError);
      expect((caught as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(rawPlugin.init).toHaveBeenCalledTimes(1);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('rejects live engineOptions replacement when reusing the same custom blackboard or registry instance', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const schema: AuthoringSchema = {
        version: '1.0',
        fields: { x: { type: 'number', value: 7, precision: PrecisionMode.Standard } },
      };
      const sharedBb = new InMemoryBlackboard();
      const apiRef: { current: UseWtEngineResult | null } = { current: null };
      function BbHarness({
        precision,
        blackboard,
      }: {
        precision: PrecisionMode;
        blackboard: InMemoryBlackboard;
      }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, blackboard, logger: {} },
        });
        apiRef.current = wt;
        return <span>{String(wt.getValue('x'))}</span>;
      }

      const bbView = render(<BbHarness precision={PrecisionMode.Standard} blackboard={sharedBb} />);
      const bbEngineBefore = apiRef.current?.engine;
      let bbError: unknown;
      try {
        bbView.rerender(<BbHarness precision={PrecisionMode.Decimal} blackboard={sharedBb} />);
      } catch (error) {
        bbError = error;
      }
      expect(bbError).toBeInstanceOf(WtProtocolError);
      expect((bbError as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(apiRef.current?.engine).toBe(bbEngineBefore);
      expect(apiRef.current?.getValue('x')).toBe(7);
      bbView.unmount();
      await flushMicrotasks();

      const sharedReg = FunctionRegistry.createWithBuiltins();
      function RegHarness({ precision }: { precision: PrecisionMode }) {
        const wt = useWtEngine(schema, {
          engineOptions: { defaultPrecision: precision, registry: sharedReg, logger: {} },
        });
        apiRef.current = wt;
        return <span>{String(wt.getValue('x'))}</span>;
      }
      const regView = render(<RegHarness precision={PrecisionMode.Standard} />);
      const regEngineBefore = apiRef.current?.engine;
      let regError: unknown;
      try {
        regView.rerender(<RegHarness precision={PrecisionMode.Decimal} />);
      } catch (error) {
        regError = error;
      }
      expect(regError).toBeInstanceOf(WtProtocolError);
      expect((regError as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      expect(apiRef.current?.engine).toBe(regEngineBefore);
      regView.unmount();
      await flushMicrotasks();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('preserves imperatively compiled schema across unchanged declarative rerenders and engineOptions swaps, while honoring changed declarative schemas and rolling back failed ones', async () => {
    const schemaA: AuthoringSchema = {
      version: '1.0',
      fields: { a: { type: 'number', value: 1, precision: PrecisionMode.Standard } },
    };
    const schemaB: AuthoringSchema = {
      version: '2.0',
      fields: {
        b: { type: 'number', value: 2, precision: PrecisionMode.Standard },
        left: { type: 'number', value: 0.1, precision: PrecisionMode.Standard },
        right: { type: 'number', value: 0.2, precision: PrecisionMode.Standard },
        sum: { type: 'computed', rule: 'left + right' },
      },
    };
    const schemaC: AuthoringSchema = {
      version: '3.0',
      fields: { c: { type: 'text', value: 'from-c' } },
    };
    const schemaBad: AuthoringSchema = {
      version: '4.0',
      fields: {
        x: { type: 'computed', rule: 'y + 1' },
        y: { type: 'computed', rule: 'x + 1' },
      },
    };

    const onCompile = vi.fn();
    const pluginFactory: WtPluginFactory = () => ({
      name: 'precedence-spy',
      init: () => {},
      onCompile,
      onDestroy: () => {},
    });
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function Harness({
      schema,
      precision,
      tick,
    }: {
      schema?: AuthoringSchema;
      precision: PrecisionMode;
      tick: number;
    }) {
      const wt = useWtEngine(schema, {
        engineOptions: { defaultPrecision: precision, logger: {} },
        plugins: [pluginFactory],
      });
      apiRef.current = wt;
      return <span data-testid="tick">{tick}</span>;
    }

    const view = render(<Harness schema={schemaA} precision={PrecisionMode.Standard} tick={1} />);
    expect(onCompile).toHaveBeenCalledTimes(1);
    expect(apiRef.current?.getValue('a')).toBe(1);

    // Imperatively compile schemaB and edit field b to 99
    act(() => {
      apiRef.current?.compile(schemaB, { schemaVersion: 'imp-b' });
      apiRef.current?.setValue('b', 99);
    });
    expect(onCompile).toHaveBeenCalledTimes(2);
    expect(apiRef.current?.getValue('b')).toBe(99);
    expect(apiRef.current?.schemaVersion).toBe('imp-b');

    // Rerender with unchanged schemaA ref (new options object literal) -> zero recompiles, schemaB stays active
    view.rerender(<Harness schema={schemaA} precision={PrecisionMode.Standard} tick={2} />);
    expect(onCompile).toHaveBeenCalledTimes(2);
    expect(apiRef.current?.getValue('b')).toBe(99);
    expect(apiRef.current?.schemaVersion).toBe('imp-b');

    // Rerender with structurally identical inline clone of schemaA -> zero recompiles, schemaB stays active
    const schemaAClone: AuthoringSchema = {
      version: '1.0',
      fields: { a: { type: 'number', value: 1, precision: PrecisionMode.Standard } },
    };
    view.rerender(<Harness schema={schemaAClone} precision={PrecisionMode.Standard} tick={3} />);
    expect(onCompile).toHaveBeenCalledTimes(2);
    expect(apiRef.current?.getValue('b')).toBe(99);
    expect(apiRef.current?.schemaVersion).toBe('imp-b');

    // Swap engineOptions (Standard to Decimal) while declarative schemaA is still unchanged -> compiles schemaB in Decimal
    const engineBeforeSwap = apiRef.current?.engine;
    view.rerender(<Harness schema={schemaAClone} precision={PrecisionMode.Decimal} tick={4} />);
    expect(apiRef.current?.engine).not.toBe(engineBeforeSwap);
    expect(onCompile).toHaveBeenCalledTimes(3);
    expect(apiRef.current?.schemaVersion).toBe('imp-b');
    expect(apiRef.current?.getValue('b')).toBe(2);
    expect(apiRef.current?.getValue('sum')).toBe('0.3');
    expect(apiRef.current?.getValue('a')).toBeUndefined();

    // Clearing declarative schema to undefined leaves schemaB active without recompiling
    view.rerender(<Harness precision={PrecisionMode.Decimal} tick={5} />);
    expect(onCompile).toHaveBeenCalledTimes(3);
    expect(apiRef.current?.getValue('b')).toBe(2);

    // Genuinely changed declarative schemaC overrides imperative schemaB
    view.rerender(<Harness schema={schemaC} precision={PrecisionMode.Decimal} tick={6} />);
    expect(onCompile).toHaveBeenCalledTimes(4);
    expect(apiRef.current?.getValue('c')).toBe('from-c');
    expect(apiRef.current?.getValue('b')).toBeUndefined();
    view.unmount();
    await flushMicrotasks();

    // Failed declarative schemaBad leaves lastObservedSchema and active imperative schemaB intact
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const failView = render(
        <Harness schema={schemaA} precision={PrecisionMode.Standard} tick={1} />,
      );
      act(() => {
        apiRef.current?.compile(schemaB, { schemaVersion: 'imp-b' });
        apiRef.current?.setValue('b', 77);
      });
      const liveEngine = apiRef.current?.engine;
      let caught: unknown;
      try {
        failView.rerender(
          <Harness schema={schemaBad} precision={PrecisionMode.Standard} tick={2} />,
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WtProtocolError);
      expect((caught as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
      expect(apiRef.current?.engine).toBe(liveEngine);
      expect(apiRef.current?.schemaVersion).toBe('imp-b');
      expect(apiRef.current?.getValue('b')).toBe(77);
      failView.unmount();
      await flushMicrotasks();
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('restores Activity cleanly with a frozen custom engineOptions.registry after compile without throwing RegistryFrozen', async () => {
    const customRegistry = FunctionRegistry.createWithBuiltins();
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        x: { type: 'number', value: 3, precision: PrecisionMode.Standard },
        fromOpt: { type: 'computed', rule: 'ADD_FIVE(x)' },
        fromImp: { type: 'computed', rule: 'TRIPLE_IT(x)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };

    function CompiledCustomRegChild() {
      const wt = useWtEngine(undefined, {
        engineOptions: { registry: customRegistry, logger: {} },
        functions: [
          {
            name: 'ADD_FIVE',
            arity: { kind: ArityKind.Exact, count: 1 },
            evaluate: ([v]) => Number(v) + 5,
          },
        ],
      });
      apiRef.current = wt;
      return <span>{String(wt.getValue('fromImp') ?? '')}</span>;
    }

    const view = render(
      <Activity mode="visible">
        <CompiledCustomRegChild />
      </Activity>,
    );
    act(() => {
      apiRef.current?.registerFunction(
        'TRIPLE_IT',
        { kind: ArityKind.Exact, count: 1 },
        ([v]) => Number(v) * 3,
      );
      apiRef.current?.compile(schema);
      apiRef.current?.setValue('x', 10);
    });
    expect(customRegistry.isFrozen()).toBe(true);
    expect(apiRef.current?.getValue('fromOpt')).toBe(15);
    expect(apiRef.current?.getValue('fromImp')).toBe(30);
    const engineBefore = apiRef.current?.engine;

    view.rerender(
      <Activity mode="hidden">
        <CompiledCustomRegChild />
      </Activity>,
    );
    await flushMicrotasks();

    expect(() =>
      view.rerender(
        <Activity mode="visible">
          <CompiledCustomRegChild />
        </Activity>,
      ),
    ).not.toThrow();
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.compiled).toBe(true);
    expect(apiRef.current?.getValue('x')).toBe(10);
    expect(apiRef.current?.getValue('fromOpt')).toBe(15);
    expect(apiRef.current?.getValue('fromImp')).toBe(30);

    view.unmount();
    await flushMicrotasks();
  });

  it('restores Activity cleanly with an unfrozen custom engineOptions.registry before compile without throwing DuplicateFunction', async () => {
    const customRegistry = FunctionRegistry.createWithBuiltins();
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        x: { type: 'number', value: 4, precision: PrecisionMode.Standard },
        fromOpt: { type: 'computed', rule: 'DOUBLE_IT(x)' },
        fromImp: { type: 'computed', rule: 'PLUS_ONE(x)' },
      },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };

    function UncompiledCustomRegChild() {
      const wt = useWtEngine(undefined, {
        engineOptions: { registry: customRegistry, logger: {} },
        functions: [
          {
            name: 'DOUBLE_IT',
            arity: { kind: ArityKind.Exact, count: 1 },
            evaluate: ([v]) => Number(v) * 2,
          },
        ],
      });
      apiRef.current = wt;
      return <span>{String(wt.compiled)}</span>;
    }

    const view = render(
      <Activity mode="visible">
        <UncompiledCustomRegChild />
      </Activity>,
    );
    act(() => {
      apiRef.current?.registerFunction(
        'PLUS_ONE',
        { kind: ArityKind.Exact, count: 1 },
        ([v]) => Number(v) + 1,
      );
    });
    expect(customRegistry.isFrozen()).toBe(false);
    const engineBefore = apiRef.current?.engine;

    view.rerender(
      <Activity mode="hidden">
        <UncompiledCustomRegChild />
      </Activity>,
    );
    await flushMicrotasks();

    expect(() =>
      view.rerender(
        <Activity mode="visible">
          <UncompiledCustomRegChild />
        </Activity>,
      ),
    ).not.toThrow();
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.compiled).toBe(false);

    act(() => {
      apiRef.current?.compile(schema);
    });
    expect(apiRef.current?.getValue('fromOpt')).toBe(8);
    expect(apiRef.current?.getValue('fromImp')).toBe(5);

    view.unmount();
    await flushMicrotasks();
  });

  it('does not hide programmatic incomplete-looking drafts on non-numeric text fields', () => {
    const apiRef: { current?: UseWtEngineResult } = {};
    function Capture() {
      const form = useWtFormContext();
      if (form) apiRef.current = form.engine;
      return null;
    }

    render(
      <WtForm schema={{ code: { value: 'ABC' } }} onValidSubmit={() => {}}>
        <Capture />
        <WtField path="code" type="text" label="Code" />
      </WtForm>,
    );

    const api = apiRef.current;
    if (!api) throw new Error('Expected form engine');

    act(() => {
      api.validation.setDraft('code', { text: '-', message: 'Code cannot be a dash' });
    });

    const input = screen.getByLabelText('Code') as HTMLInputElement;
    expect(input.value).toBe('-');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Code cannot be a dash');
  });

  it('rolls back recorded extensions on failed compile and skips existing functions when swapping to a custom registry', () => {
    const initialValidator = (value: unknown) => value === 'ok';
    const brokenValidator = () => false;
    const schema = {
      code: {
        value: 'ok',
        validations: [{ rule: 'checkCode', message: 'Invalid code' }],
      },
      doubled: { rule: 'DOUBLE_VAL(2)' },
    };

    const { result, rerender } = renderHook(
      ({
        registry,
        validator,
        nextSchema,
      }: {
        registry?: FunctionRegistry | undefined;
        validator: (value: unknown) => boolean;
        nextSchema: Record<string, unknown>;
      }) =>
        useWtEngine(nextSchema as Parameters<typeof useWtEngine>[0], {
          functions: [
            {
              name: 'DOUBLE_VAL',
              arity: { kind: ArityKind.Exact, count: 1 },
              evaluate: ([v]) => Number(v) * 2,
            },
          ],
          validators: { checkCode: validator },
          ...(registry ? { engineOptions: { registry, logger: {} } } : {}),
        }),
      {
        initialProps: {
          registry: undefined as FunctionRegistry | undefined,
          validator: initialValidator,
          nextSchema: schema as Record<string, unknown>,
        },
      },
    );

    expect(result.current.getValue('doubled')).toBe(4);
    expect(result.current.validation.validateField('code').valid).toBe(true);

    // Imperative compile() failure must restore prior validator and not retain failed extensions.
    expect(() =>
      act(() => {
        result.current.compile(
          { broken: { rule: '1 +' } },
          { validators: { checkCode: brokenValidator } },
        );
      }),
    ).toThrow();
    expect(result.current.validation.validateField('code').valid).toBe(true);

    // Swapping engineOptions to a custom registry that already defines DOUBLE_VAL must succeed.
    const preloadedRegistry = FunctionRegistry.createWithBuiltins();
    preloadedRegistry.registerFunction(
      'DOUBLE_VAL',
      { kind: ArityKind.Exact, count: 1 },
      ([v]) => Number(v) * 10,
    );
    rerender({
      registry: preloadedRegistry,
      validator: initialValidator,
      nextSchema: schema,
    });
    expect(result.current.getValue('doubled')).toBe(20);
    expect(result.current.validation.validateField('code').valid).toBe(true);
  });
});
