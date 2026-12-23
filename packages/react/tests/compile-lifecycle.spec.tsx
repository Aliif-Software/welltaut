import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import {
  ArityKind,
  ErrorCode,
  FunctionRegistry,
  PrecisionMode,
  ValidationRuleName,
  type AuthoringSchema,
  type WtPlugin,
  type WtPluginFactory,
} from '@welltaut/core';
// @vitest-environment jsdom
import { captureFunctionRegistryRollback } from '@welltaut/core/adapter';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EngineOwner } from '../src/engine-owner';
import { useEngineVersion, useWtEngine, type UseWtEngineOptions, type UseWtEngineResult } from '../src/use-wt-engine';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('compile lifecycle', () => {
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
    function expectInvalidCompile(api: UseWtEngineResult, options: Omit<UseWtEngineOptions, 'engineOptions'>) {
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
      act(() => result.current.registerFunction(seed, { kind: ArityKind.Exact, count: 0 }, () => 5));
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
        result.current.compile({ broken: { rule: '1 +' } }, { validators: { checkCode: brokenValidator } });
      }),
    ).toThrow();
    expect(result.current.validation.validateField('code').valid).toBe(true);

    // Swapping engineOptions to a custom registry that already defines DOUBLE_VAL must succeed.
    const preloadedRegistry = FunctionRegistry.createWithBuiltins();
    preloadedRegistry.registerFunction('DOUBLE_VAL', { kind: ArityKind.Exact, count: 1 }, ([v]) => Number(v) * 10);
    rerender({
      registry: preloadedRegistry,
      validator: initialValidator,
      nextSchema: schema,
    });
    expect(result.current.getValue('doubled')).toBe(20);
    expect(result.current.validation.validateField('code').valid).toBe(true);
  });

  it('keeps a synchronous compile listener schema across subsequent engineOptions replacement', () => {
    const schemaA = { v: { value: 'a' } };
    const schemaB = { v: { value: 'b' } };
    const schemaC = { v: { value: 'c' } };
    const initialProps: {
      schema: Record<string, unknown>;
      engineOptions: { logger: Record<string, never>; maxCollectionRows?: number };
    } = { schema: schemaA, engineOptions: { logger: {} } };
    const { result, rerender } = renderHook(
      ({ schema, engineOptions }) => useWtEngine(schema as Parameters<typeof useWtEngine>[0], { engineOptions }),
      { initialProps },
    );

    const stop = result.current.engine.subscribeToCompiles(() => {
      stop();
      result.current.compile(schemaC);
    });
    act(() => {
      result.current.compile(schemaB);
    });
    expect(result.current.getValue('v')).toBe('c');

    rerender({ schema: schemaA, engineOptions: { logger: {}, maxCollectionRows: 100 } });
    expect(result.current.getValue('v')).toBe('c');
  });

  it('records the successful outer compile when a synchronous compile listener attempts a failing compile', () => {
    const schemaA = { v: { value: 'a' } };
    const schemaB = { v: { value: 'b' } };
    const initialProps: {
      schema: Record<string, unknown>;
      engineOptions: { logger: Record<string, never>; maxCollectionRows?: number };
    } = { schema: schemaA, engineOptions: { logger: {} } };
    const { result, rerender } = renderHook(
      ({ schema, engineOptions }) => useWtEngine(schema as Parameters<typeof useWtEngine>[0], { engineOptions }),
      { initialProps },
    );

    const stop = result.current.engine.subscribeToCompiles(() => {
      stop();
      expect(() => result.current.compile({ broken: { rule: '1 +' } })).toThrow();
    });
    act(() => {
      result.current.compile(schemaB);
    });
    expect(result.current.getValue('v')).toBe('b');

    rerender({ schema: schemaA, engineOptions: { logger: {}, maxCollectionRows: 100 } });
    expect(result.current.getValue('v')).toBe('b');
  });

  it('retains registrations after partial activation when a custom registry cannot roll back', () => {
    const base = FunctionRegistry.createWithBuiltins();
    const registry = {
      get: base.get.bind(base),
      freeze: base.freeze.bind(base),
      isFrozen: base.isFrozen.bind(base),
      register: base.register.bind(base),
      registerFunction: base.registerFunction.bind(base),
    };
    const fn = { name: 'ADDED', arity: { kind: ArityKind.Exact, count: 0 }, evaluate: () => 42 };
    const options = { engineOptions: { registry }, functions: [fn, fn] };
    const owner = new EngineOwner(options);
    owner.initializeOwnedEngine(undefined, options);
    expect(captureFunctionRegistryRollback(owner.engine)).toBeUndefined();
    expect(() => owner.activateOwnedEngine()).toThrow();
    expect(base.get(fn.name)).toBeDefined();
    owner.update({ result: { rule: 'ADDED()' } }, undefined, () => {});
    expect(owner.engine.explain('result').value).toBe(42);
    owner.validation.destroy();
    owner.engine.destroy();
  });

  it('rejects invalid staged validator names before mutating a custom registry without rollback when no schema is set', () => {
    const baseRegistry = FunctionRegistry.createWithBuiltins();
    const registered: string[] = [];
    const noRollbackRegistry = {
      get: (name: string) => baseRegistry.get(name),
      freeze: () => baseRegistry.freeze(),
      isFrozen: () => baseRegistry.isFrozen(),
      register: baseRegistry.register.bind(baseRegistry),
      registerFunction: (
        name: string,
        arity: Parameters<FunctionRegistry['registerFunction']>[1],
        evaluate: Parameters<FunctionRegistry['registerFunction']>[2],
        options?: Parameters<FunctionRegistry['registerFunction']>[3],
      ) => {
        registered.push(name);
        baseRegistry.registerFunction(name, arity, evaluate, options);
      },
    };
    const initialOptions: UseWtEngineOptions = {
      functions: [
        {
          name: 'TRIPLE',
          arity: { kind: ArityKind.Exact, count: 1 },
          evaluate: ([v]) => Number(v) * 3,
        },
      ],
      engineOptions: { logger: {} },
    };
    const { rerender } = renderHook(({ options }: { options: UseWtEngineOptions }) => useWtEngine(undefined, options), {
      initialProps: { options: initialOptions },
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() =>
        rerender({
          options: {
            validators: { '   ': () => true },
            engineOptions: { registry: noRollbackRegistry, logger: {} },
          },
        }),
      ).toThrow();
    } finally {
      errorSpy.mockRestore();
    }
    expect(registered).toEqual([]);
  });

  it('updates logger callbacks on the active engine when only logger functions change', () => {
    const warnA = vi.fn();
    const warnB = vi.fn();
    const schema = { x: { value: 1 } };
    const { result, rerender } = renderHook(
      ({ warn }: { warn: (message: string) => void }) => useWtEngine(schema, { engineOptions: { logger: { warn } } }),
      { initialProps: { warn: warnA } },
    );

    rerender({ warn: warnB });
    act(() => {
      result.current.registerPlugin({ name: 'late', init: () => {}, onDestroy: () => {} });
    });
    expect(warnA).not.toHaveBeenCalled();
    expect(warnB).toHaveBeenCalled();
  });
});
