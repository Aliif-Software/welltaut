import { act, cleanup, render } from '@testing-library/react';
import {
  ArityKind,
  CommandType,
  ErrorCode,
  FunctionRegistry,
  PrecisionMode,
  WtProtocolError,
  type AuthoringSchema,
  type WtPlugin,
  type WtPluginFactory,
} from '@welltaut/core';
import { Activity } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { useWtEngine, type UseWtEngineOptions, type UseWtEngineResult } from '../src/use-wt-engine';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('activity restoration', () => {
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

  it('keeps changeSet null after Activity restoration when saved inputs differ from defaults', async () => {
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    const schema = { x: { value: 1 } };

    function EditedChild() {
      const wt = useWtEngine(schema);
      apiRef.current = wt;
      return <span>{String(wt.getValue('x'))}</span>;
    }

    const view = render(
      <Activity mode="visible">
        <EditedChild />
      </Activity>,
    );
    act(() => {
      apiRef.current?.dispatch({
        type: CommandType.SetValue,
        path: 'x',
        payload: 42,
      });
    });
    expect(apiRef.current?.changeSet).not.toBeNull();

    view.rerender(
      <Activity mode="hidden">
        <EditedChild />
      </Activity>,
    );
    await flushMicrotasks();

    view.rerender(
      <Activity mode="visible">
        <EditedChild />
      </Activity>,
    );
    expect(apiRef.current?.getValue('x')).toBe(42);
    expect(apiRef.current?.changeSet).toBeNull();

    view.unmount();
    await flushMicrotasks();
  });
});
