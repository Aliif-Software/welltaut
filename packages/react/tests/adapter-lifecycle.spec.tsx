// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import {
  type ActionCommand,
  ArityKind,
  CommandType,
  ErrorCode,
  FunctionRegistry,
  InMemoryBlackboard,
  InvalidNumericDraftMessage,
  PrecisionMode,
  ValidationRuleName,
  type AuthoringSchema,
  type WtPluginFactory,
} from '@welltaut/core';
import { Activity, useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  getEngineSnapshot,
  subscribeEngine,
  useEngineVersion,
  useWtEngine,
  useWtField,
  WtField,
  WtForm,
  type UseWtEngineResult,
} from '../src';

afterEach(cleanup);

async function flushTeardown(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('Decimal text editors', () => {
  it.each(['text', 'textarea'] as const)(
    'clears Decimal %s and blocks submission of an incomplete edit until corrected',
    async (type) => {
      const schema: AuthoringSchema = {
        version: '1',
        fields: { amount: { type, precision: PrecisionMode.Decimal, value: '12' } },
      };
      const submitted = vi.fn();
      const invalid = vi.fn();
      render(
        <WtForm
          schema={schema}
          onValidSubmit={(api) => {
            submitted(api.getValue('amount'));
          }}
          onInvalidSubmit={invalid}
        >
          <WtField path="amount" label="Amount" />
          <button type="submit">Submit</button>
        </WtForm>,
      );
      const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
      const submit = screen.getByRole('button', { name: 'Submit' });
      const edit = (value: string) => fireEvent.change(input, { target: { value } });

      expect(input.getAttribute('inputmode')).toBe('decimal');
      edit('-');
      expect(input.value).toBe('-');
      fireEvent.click(submit);
      await flushTeardown();
      expect(invalid).toHaveBeenCalledOnce();
      expect(submitted).not.toHaveBeenCalled();
      expect(screen.getByText(InvalidNumericDraftMessage)).toBeTruthy();

      edit('');
      fireEvent.click(submit);
      await flushTeardown();
      expect(submitted).toHaveBeenLastCalledWith(null);
      edit('12345678901234567890.120');
      fireEvent.click(submit);
      await flushTeardown();
      expect(submitted).toHaveBeenLastCalledWith('12345678901234567890.12');
    },
  );
});

describe('committed engine snapshots', () => {
  const schema = { x: { value: 1 } };

  it.each(['engine', 'field'])('keeps the last queued write through the %s hook', (source) => {
    const { result } = renderHook(() => {
      const wt = useWtEngine(schema);
      return { wt, field: useWtField(wt, 'x'), version: useEngineVersion(wt.engine) };
    });
    const { wt, field, version } = result.current;
    const observed: number[] = [];
    const stop = subscribeEngine(wt.engine, () => observed.push(getEngineSnapshot(wt.engine)));
    const stopQueue = wt.engine.subscribe(({ changes }) => {
      if (changes.x === 2) wt.setValue('x', 3);
    });
    act(() => {
      if (source === 'engine') wt.setValue('x', 2);
      else field.setValue(2);
    });
    stopQueue();
    stop();
    expect(observed).toEqual([version + 1, version + 2]);
    expect(result.current.version).toBe(version + 2);
    expect(result.current.field.value).toBe(3);
    expect(result.current.wt.snapshot.x).toMatchObject({ value: 3 });
    expect(result.current.wt.changeSet?.changes.x).toBe(3);
  });

  it('retains the change committed by a synchronous compile listener', () => {
    const { result } = renderHook(() => useWtEngine(schema));
    const wt = result.current;
    const stop = wt.engine.subscribeToCompiles(() => wt.setValue('x', 9));
    act(() => wt.compile(schema));
    stop();
    expect(result.current.getValue('x')).toBe(9);
    expect(result.current.changeSet?.changes.x).toBe(9);
  });

  it('retains a row append committed by a synchronous compile listener', () => {
    const { result } = renderHook(() => useWtEngine(schema));
    const wt = result.current;
    const stop = wt.engine.subscribeToCompiles(() => wt.appendItem('rows'));
    act(() => wt.compile({ rows: { collection: { itemSchema: schema } } }));
    stop();
    expect(result.current.getValue('rows[0].x')).toBe(1);
    expect(result.current.changeSet?.changes['rows[0].x']).toBe(1);
  });

  it('rejects stale compilation and registration callbacks across replacements', () => {
    const { result, rerender } = renderHook<UseWtEngineResult, PrecisionMode>(
      (defaultPrecision) => useWtEngine(schema, { engineOptions: { defaultPrecision } }),
      { initialProps: PrecisionMode.Standard },
    );
    const stale = result.current;
    rerender(PrecisionMode.Decimal);
    expect(result.current.engine).not.toBe(stale.engine);
    const rejected = expect.objectContaining({ code: ErrorCode.InvalidCommand });
    const plugin = vi.fn(() => ({ name: 'stale', init: vi.fn(), onDestroy: vi.fn() }));
    expect(() => stale.compile({ other: { value: 11 } })).toThrow(rejected);
    expect(() => stale.registerPlugin(plugin)).toThrow(rejected);
    expect(() => stale.registerValidator('stale', () => false)).toThrow(rejected);
    expect(() =>
      stale.registerFunction('STALE', { kind: ArityKind.Exact, count: 0 }, () => 0),
    ).toThrow(rejected);
    rerender(PrecisionMode.Standard);
    expect(result.current.getValue('x')).toBe(1);
    expect(result.current.getValue('other')).toBeUndefined();
    expect(result.current.validation.hasValidator('stale')).toBe(false);
    expect(result.current.engine.getFunctionRegistry().get('STALE')).toBeUndefined();
    expect(plugin).not.toHaveBeenCalled();
  });
});

describe('owned React engine lifecycle', () => {
  it('publishes one immutable batch result to React after plugin notification', () => {
    const schema = { qty: { value: 1 } };
    const { result } = renderHook(() => useWtEngine(schema));
    let changed: boolean | undefined;
    result.current.registerPlugin({
      name: 'attempt-change',
      init() {},
      onDestroy() {},
      afterTransaction(change) {
        changed = Reflect.set(change.changes, 'qty', 99);
      },
    });
    let returned: unknown;
    act(() => {
      returned = result.current.batch((dispatch) =>
        dispatch({ type: CommandType.SetValue, path: 'qty', payload: 2 }),
      );
    });
    expect(changed).toBe(false);
    expect(result.current.changeSet).toBe(returned);
    expect(result.current.changeSet?.changes.qty).toBe(2);
    expect(result.current.getValue('qty')).toBe(2);
  });

  it('rejects async batches and publishes neither side of the await', async () => {
    const { result } = renderHook(() => useWtEngine({ x: { value: 1 } }));
    const api = result.current;
    const version = getEngineSnapshot(api.engine);
    const change = vi.fn();
    const unsubscribe = subscribeEngine(api.engine, change);
    const write = { type: CommandType.SetValue, path: 'x', payload: 2 } as const;
    let lateError: unknown;
    // A void-typed callback can hide its promise from TypeScript.
    const callback: (dispatch: (command: ActionCommand) => void) => void = async (dispatch) => {
      dispatch(write);
      await Promise.resolve();
      try {
        dispatch(write);
      } catch (error) {
        lateError = error;
      }
    };
    expect(() => api.batch(callback)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    await Promise.resolve();
    expect(lateError).toMatchObject({ code: ErrorCode.NoActiveTransaction });
    expect(api.getValue('x')).toBe(1);
    expect(getEngineSnapshot(api.engine)).toBe(version);
    expect(change).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('rejects a retained dispatcher during a later batch', () => {
    const { result } = renderHook(() => useWtEngine({ x: { value: 1 } }));
    const api = result.current;
    let stale: ((command: ActionCommand) => void) | undefined;
    api.batch((dispatch) => {
      stale = dispatch;
    });
    api.batch(() => {
      expect(() => stale?.({ type: CommandType.SetValue, path: 'x', payload: 2 })).toThrow(
        expect.objectContaining({ code: ErrorCode.NoActiveTransaction }),
      );
    });
    expect(api.getValue('x')).toBe(1);
  });

  const fn = {
    name: 'SEED',
    arity: { kind: ArityKind.Exact, count: 0 } as const,
    evaluate: () => 7,
  };
  const initial = { answer: { rule: `${fn.name}()` } };

  it.each([false, true])(
    'registers functions before a child layout compile and replays them once (child extensions=%s)',
    (extra) => {
      const bonus = { ...fn, name: 'BONUS', evaluate: () => 2 };
      const parentInit = vi.fn();
      const parentPlugin: WtPluginFactory = () => ({
        name: 'parent',
        init: parentInit,
        onDestroy: vi.fn(),
      });
      const init = vi.fn();
      const plugin: WtPluginFactory = () => ({ name: 'child', init, onDestroy: vi.fn() });
      function Child({ wt }: { wt: UseWtEngineResult }) {
        useLayoutEffect(() => {
          if (extra) {
            wt.compile(
              { answer: { rule: 'SEED() + BONUS()' } },
              { functions: [bonus], plugins: [plugin] },
            );
          } else {
            wt.compile(initial);
          }
        }, []);
        return <output>{String(wt.getValue('answer'))}</output>;
      }
      function Parent({ registry }: { registry: FunctionRegistry }) {
        const wt = useWtEngine(undefined, {
          functions: [fn],
          plugins: [parentPlugin],
          engineOptions: { registry },
        });
        return <Child wt={wt} />;
      }

      const registry = FunctionRegistry.createWithBuiltins();
      const register = vi.spyOn(registry, 'registerFunction');
      const view = render(<Parent registry={registry} />);
      const names = extra ? [fn.name, bonus.name] : [fn.name];
      expect(register.mock.calls.map(([name]) => name)).toEqual(names);
      expect(screen.getByRole('status').textContent).toBe(extra ? '9' : '7');
      expect(parentInit).toHaveBeenCalledOnce();
      expect(init).toHaveBeenCalledTimes(extra ? 1 : 0);

      const next = FunctionRegistry.createWithBuiltins();
      const replay = vi.spyOn(next, 'registerFunction');
      view.rerender(<Parent registry={next} />);
      expect(replay.mock.calls.map(([name]) => name)).toEqual(names);
      expect(screen.getByRole('status').textContent).toBe(extra ? '9' : '7');
      expect(parentInit).toHaveBeenCalledTimes(2);
      expect(init).toHaveBeenCalledTimes(extra ? 2 : 0);
    },
  );

  it.each([undefined, initial])(
    'releases plugins and restores an injected registry when registration fails with schema %j',
    (schema) => {
      const registry = FunctionRegistry.createWithBuiltins();
      const init = vi.fn();
      const onDestroy = vi.fn();
      const good: WtPluginFactory = () => ({ name: 'good', init, onDestroy });
      const bad: WtPluginFactory = () => ({
        name: 'bad',
        init() {
          throw new Error('Plugin init failed');
        },
        onDestroy: vi.fn(),
      });
      const options = { engineOptions: { registry }, functions: [fn] };
      expect(() =>
        renderHook(() => useWtEngine(schema, { ...options, plugins: [good, bad] })),
      ).toThrow('Plugin init failed');
      expect(init).toHaveBeenCalled();
      expect(onDestroy).toHaveBeenCalledTimes(init.mock.calls.length);
      expect(registry.isFrozen()).toBe(false);
      expect(registry.get(fn.name)).toBeUndefined();
      const { result } = renderHook(() => useWtEngine(initial, { ...options, plugins: [good] }));
      expect(registry.isFrozen()).toBe(true);
      expect(registry.get(fn.name)).toBeDefined();
      expect(result.current.getValue('answer')).toBe(7);
    },
  );

  it('rolls back a child layout compile when the parent plugin fails to activate', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const plugin: WtPluginFactory = () => ({
      name: 'fails',
      init() {
        throw new Error('Parent activation failed');
      },
      onDestroy: vi.fn(),
    });
    function Child({ wt }: { wt: UseWtEngineResult }) {
      useLayoutEffect(() => {
        wt.compile(initial);
      }, []);
      return null;
    }
    function Parent() {
      const wt = useWtEngine(undefined, {
        engineOptions: { registry },
        functions: [fn],
        plugins: [plugin],
      });
      return <Child wt={wt} />;
    }
    expect(() => render(<Parent />)).toThrow('Parent activation failed');
    expect(registry.isFrozen()).toBe(false);
    expect(registry.get(fn.name)).toBeUndefined();
    const { result } = renderHook(() =>
      useWtEngine(undefined, { engineOptions: { registry }, functions: [fn] }),
    );
    expect(registry.isFrozen()).toBe(false);
    act(() => result.current.compile(initial));
    expect(registry.isFrozen()).toBe(true);
    expect(result.current.getValue('answer')).toBe(7);
  });

  it('restores an injected registry after a failed engine replacement', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const init = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw new Error('Candidate failed');
      });
    const plugin: WtPluginFactory = () => ({ name: 'candidate', init, onDestroy: vi.fn() });
    const { rerender } = renderHook(
      (swap: boolean) =>
        useWtEngine(initial, {
          engineOptions: swap ? { registry } : {},
          functions: [fn],
          plugins: [plugin],
        }),
      { initialProps: false },
    );
    expect(() => rerender(true)).toThrow('Candidate failed');
    expect(registry.get(fn.name)).toBeUndefined();
    expect(registry.isFrozen()).toBe(false);
  });

  it('skips plugins and releases registrations when an initially hidden Activity never becomes visible', async () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const init = vi.fn();
    const onDestroy = vi.fn();
    const plugin: WtPluginFactory = () => ({ name: 'resource', init, onDestroy });
    function Child() {
      useWtEngine(initial, { engineOptions: { registry }, functions: [fn], plugins: [plugin] });
      return null;
    }
    const view = render(
      <Activity mode="hidden">
        <Child />
      </Activity>,
    );
    await flushTeardown();
    view.unmount();
    await flushTeardown();
    expect(registry.get(fn.name)).toBeUndefined();
    expect(registry.isFrozen()).toBe(false);
    expect(init).not.toHaveBeenCalled();
    expect(onDestroy).not.toHaveBeenCalled();
  });

  it('restores into injected storage without letting the retired owner clear the replacement', async () => {
    const blackboard = new InMemoryBlackboard();
    const schema = { qty: { value: 1 }, total: { rule: 'qty * 2' } };
    const ref: { current?: UseWtEngineResult } = {};
    function Child() {
      const wt = useWtEngine(schema, { engineOptions: { blackboard } });
      ref.current = wt;
      return <output>{String(wt.getValue('total'))}</output>;
    }
    const activity = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Child />
      </Activity>
    );
    const view = render(activity('visible'));
    for (const qty of [3, 5]) {
      const previous = ref.current?.engine;
      act(() => ref.current?.setValue('qty', qty));
      view.rerender(activity('hidden'));
      await flushTeardown();
      view.rerender(activity('visible'));
      expect(ref.current?.engine).not.toBe(previous);
      expect(ref.current?.getValue('qty')).toBe(qty);
      expect(blackboard.get('total')).toMatchObject({ value: qty * 2 });
      act(() => ref.current?.setValue('qty', qty + 1));
      expect(blackboard.get('total')).toMatchObject({ value: (qty + 1) * 2 });
    }
    view.unmount();
    await flushTeardown();
    expect(blackboard.snapshot()).toEqual({});
  });

  it.each([false, true])(
    'restores a usable engine before render and layout effects (cached child=%s)',
    async (cached) => {
      const schema = { x: { value: 1 } };
      const reads: unknown[] = [];
      function Child() {
        const wt = useWtEngine(schema);
        const value = wt.exportState().values.x;
        useLayoutEffect(() => {
          reads.push(wt.getValue('x'));
          wt.setValue('x', 2);
        }, []);
        return <output>{String(value)}</output>;
      }
      const stable = <Child />;
      const activity = (mode: 'visible' | 'hidden') => (
        <Activity mode={mode}>{cached ? stable : <Child />}</Activity>
      );
      const view = render(activity('visible'));
      view.rerender(activity('hidden'));
      await flushTeardown();
      view.rerender(activity('visible'));
      expect(reads).toEqual([1, 2]);
      expect(screen.getByRole('status').textContent).toBe('2');
    },
  );

  it('retains sparse declarations and row keys without installing an absent sibling validator', async () => {
    const schema = {
      items: {
        collection: {
          itemSchema: {
            sku: { value: '' },
            qty: { validations: [{ rule: ValidationRuleName.Required, message: 'Required' }] },
          },
        },
      },
      'items[3].sku': { value: 'special' },
    };
    const ref: { current?: UseWtEngineResult } = {};
    function Child() {
      ref.current = useWtEngine(schema);
      return null;
    }
    const activity = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <Child />
      </Activity>
    );
    const view = render(activity('visible'));
    const state = ref.current?.exportState();
    expect(ref.current?.validation.getValidationStatus().ready).toBe(true);
    view.rerender(activity('hidden'));
    await flushTeardown();
    view.rerender(activity('visible'));
    expect(ref.current?.engine.getSchema()).toEqual(schema);
    expect(ref.current?.exportState()).toEqual(state);
    expect(ref.current?.validation.getValidationStatus().ready).toBe(true);
  });

  it.each([false, true])(
    'restores inputs without repeated plugin derivations (source first=%s)',
    async (sourceFirst) => {
      const x = { value: 1 };
      const y = { value: 0 };
      const schema = sourceFirst ? { x, y } : { y, x };
      const derive = vi.fn();
      const plugin: WtPluginFactory = () => ({
        name: 'copy',
        init: vi.fn(),
        onDestroy: vi.fn(),
        deriveCommands(command) {
          if (command.type !== CommandType.SetValue || command.path !== 'x') return [];
          derive();
          return [{ type: CommandType.SetValue, path: 'y', payload: command.payload }];
        },
      });
      const ref: { current?: UseWtEngineResult } = {};
      function Child() {
        ref.current = useWtEngine(schema, { plugins: [plugin] });
        return null;
      }
      const activity = (mode: 'visible' | 'hidden') => (
        <Activity mode={mode}>
          <Child />
        </Activity>
      );
      const view = render(activity('visible'));
      act(() => {
        ref.current?.setValue('x', 2);
        ref.current?.setValue('y', 9);
      });
      expect(derive).toHaveBeenCalledOnce();
      view.rerender(activity('hidden'));
      await flushTeardown();
      view.rerender(activity('visible'));
      expect(ref.current?.getValue('y')).toBe(9);
      expect(derive).toHaveBeenCalledOnce();
      act(() => ref.current?.setValue('x', 3));
      expect(ref.current?.getValue('y')).toBe(3);
    },
  );
});
