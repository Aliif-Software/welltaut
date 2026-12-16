import { act, cleanup, render, screen } from '@testing-library/react';
import {
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  EngineHistory,
  PrecisionMode,
  WtEngine,
  WtValidation,
  type AuthoringSchema,
  type WtPluginFactory,
} from '@welltaut/core';
import { Activity } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { WtField, WtForm } from '../src/ui';
import { useWtCollection } from '../src/use-wt-collection';
import { useWtEngine, type UseWtEngineResult } from '../src/use-wt-engine';
import { useWtField } from '../src/use-wt-field';
import { useWtHistory } from '../src/use-wt-history';
import { useWtValidationStatus } from '../src/use-wt-validation-status';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('validation updates', () => {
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
});
