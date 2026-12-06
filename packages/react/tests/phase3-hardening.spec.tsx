// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ArityKind,
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  PrecisionMode,
  ValidationRuleName,
  WtEngine,
  WtProtocolError,
  type AuthoringSchema,
  type WtPlugin,
  type WtPluginFactory,
} from '@welltaut/core';
import { Activity, StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { subscribeEngineField } from '../src/engine-version';
import { WtCollection, WtField, WtForm } from '../src/ui';
import { WtInputField } from '../src/ui/wt-input-field';
import {
  useEngineVersion,
  useWtEngine,
  type UseWtEngineOptions,
  type UseWtEngineResult,
} from '../src/use-wt-engine';
import { useWtHistory } from '../src/use-wt-history';

afterEach(cleanup);

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('Phase 3 hardening (@welltaut/react)', () => {
  it('guards WtInputField against Infinity, invalid drafts, whitespace, badInput, and blur reset', () => {
    const onValueChange = vi.fn();
    const onRawDraftChange = vi.fn();

    const { rerender } = render(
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
        onRawDraftChange={onRawDraftChange}
        onInteract={vi.fn()}
        rest={{}}
      />,
    );

    const input = document.getElementById('amount') as HTMLInputElement;
    expect(input).toBeTruthy();

    // Helper for jsdom: HTMLInputElement[type=number] sanitizes non-finite/partial values to ''
    // on assignment without exposing Chrome's raw '1e309' string or setting validity.badInput.
    const dispatchRawChange = (raw: string, badInput = false) => {
      const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      Object.defineProperty(input, 'value', { configurable: true, get: () => raw, set: () => {} });
      Object.defineProperty(input, 'validity', { configurable: true, value: { badInput } });
      try {
        fireEvent.change(input);
      } finally {
        if (valueDesc) {
          Object.defineProperty(input, 'value', valueDesc);
        }
      }
    };

    // Non-finite numeric string ("1e309" -> Infinity) stays in rawDraft and never dispatches
    dispatchRawChange('1e309');
    expect(onValueChange).not.toHaveBeenCalled();
    expect(onRawDraftChange).toHaveBeenLastCalledWith('1e309');

    // Invalid/partial text never dispatches raw string
    dispatchRawChange('-');
    expect(onValueChange).not.toHaveBeenCalled();

    // Whitespace-only clears to null instead of coercing to 0
    onRawDraftChange.mockClear();
    dispatchRawChange('   ');
    expect(onValueChange).toHaveBeenCalledWith(null);
    expect(onRawDraftChange).toHaveBeenLastCalledWith('');

    // Native badInput (empty value while browser holds partial edit like "5e") keeps local draft
    onValueChange.mockClear();
    rerender(
      <WtInputField
        id="amount"
        errorId="amount-error"
        type="number"
        required={false}
        hasError={false}
        error={undefined}
        value={10}
        onValueChange={onValueChange}
        rawDraft="5e"
        onRawDraftChange={onRawDraftChange}
        onInteract={vi.fn()}
        rest={{}}
      />,
    );
    dispatchRawChange('', true);
    expect(onValueChange).not.toHaveBeenCalled();

    // Blur clears rawDraft so input displays committed value
    onRawDraftChange.mockClear();
    fireEvent.blur(input);
    expect(onRawDraftChange).toHaveBeenCalledWith(null);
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

    const setRawNumericDraft = (el: HTMLInputElement, raw: string) => {
      const valueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      Object.defineProperty(el, 'value', { configurable: true, get: () => raw, set: () => {} });
      Object.defineProperty(el, 'validity', { configurable: true, value: { badInput: false } });
      try {
        fireEvent.change(el);
      } finally {
        if (valueDesc) {
          Object.defineProperty(el, 'value', valueDesc);
        }
      }
    };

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
        x: { type: 'number', value: 4 },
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
        a: { type: 'number', value: 0.1 },
        b: { type: 'number', value: 0.2 },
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
        a: { type: 'number', value: 0.1 },
        b: { type: 'number', value: 0.2 },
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
      fields: { x: { type: 'number', value: 1 } },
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
        a: { type: 'number', value: 0.1 },
        b: { type: 'number', value: 0.2 },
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
        a: { type: 'number', value: 0.1 },
        b: { type: 'number', value: 0.2 },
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
      fields: { x: { type: 'number', value: 1 } },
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
        a: { type: 'number', value: 0.2 },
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
    expect(apiRef.current?.getValue('total')).toBe(0.3);
    expect(screen.getByTestId('fn-total').textContent).toBe('0.3');

    act(() => {
      apiRef.current?.setValue('a', 0.5);
    });
    expect(apiRef.current?.getValue('total')).toBe(0.6);

    view.unmount();
    await flushMicrotasks();
  });

  it('replays functions and validators passed via imperative api.compile across engineOptions replacement', async () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        b: { type: 'number', value: 0.2 },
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
          withinLimit: (val) => typeof val === 'number' && val <= 1,
        },
      });
    });
    expect(apiRef.current?.validation.validateField('total').valid).toBe(true);

    view.rerender(<CompileExtHarness precision={PrecisionMode.Decimal} />);
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('total')).toBe(0.3);
    expect(apiRef.current?.validation.validateField('total').valid).toBe(true);

    act(() => {
      apiRef.current?.setValue('b', 1.2);
    });
    expect(apiRef.current?.getValue('total')).toBe(1.3);
    const failed = apiRef.current?.validation.validateField('total');
    expect(failed?.valid).toBe(false);
    expect(failed?.errors[0]?.message).toBe('Exceeds limit');

    view.unmount();
    await flushMicrotasks();
  });

  it('preserves function arity and pure: false metadata across engineOptions replacement', async () => {
    let liveThreshold = 3;
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        score: {
          type: 'number',
          value: 5,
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
        ([offset]) => liveThreshold + (typeof offset === 'number' ? offset : 0),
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
        x: { type: 'number', value: 4 },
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
      fields: { x: { type: 'number', value: 1 } },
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
});
