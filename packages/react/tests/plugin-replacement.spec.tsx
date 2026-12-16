import { act, cleanup, render, screen } from '@testing-library/react';
import {
  ErrorCode,
  PrecisionMode,
  WtProtocolError,
  type AuthoringSchema,
  type WtPlugin,
  type WtPluginFactory,
} from '@welltaut/core';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { useWtEngine, type UseWtEngineOptions, type UseWtEngineResult } from '../src/use-wt-engine';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('plugin replacement', () => {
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
});
