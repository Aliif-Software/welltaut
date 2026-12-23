import { act, cleanup, render, screen } from '@testing-library/react';
import {
  ArityKind,
  ErrorCode,
  PrecisionMode,
  WtProtocolError,
  type AuthoringSchema,
  type WtPluginFactory,
} from '@welltaut/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { useWtEngine, type UseWtEngineOptions, type UseWtEngineResult } from '../src/use-wt-engine';
import { flushMicrotasks } from './helpers/flush-microtasks';

afterEach(cleanup);

describe('schema and compile options', () => {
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

    const view = render(<InlineOptionsHarness tick={1} precision={PrecisionMode.Standard} omitPersistent={false} />);
    const engineBefore = apiRef.current?.engine;
    const validationBefore = apiRef.current?.validation;
    act(() => {
      apiRef.current?.setValue('x', 41);
    });
    expect(apiRef.current?.getValue('y')).toBe(42);

    view.rerender(<InlineOptionsHarness tick={2} precision={PrecisionMode.Standard} omitPersistent={false} />);
    view.rerender(<InlineOptionsHarness tick={3} precision={PrecisionMode.Standard} omitPersistent={false} />);
    // Omitting functions and plugins on later renders does not unregister them or recompile
    view.rerender(<InlineOptionsHarness tick={4} precision={PrecisionMode.Standard} omitPersistent={true} />);
    expect(apiRef.current?.engine).toBe(engineBefore);
    expect(apiRef.current?.validation).toBe(validationBefore);
    expect(apiRef.current?.getValue('x')).toBe(41);
    expect(apiRef.current?.getValue('y')).toBe(42);
    expect(apiRef.current?.validation.validateField('x').valid).toBe(true);
    expect(onInit).toHaveBeenCalledTimes(1);
    expect(onCompile).toHaveBeenCalledTimes(1);
    expect(onDestroy).toHaveBeenCalledTimes(0);

    // Persistent initial function and plugin factory replay once on engineOptions replacement
    view.rerender(<InlineOptionsHarness tick={5} precision={PrecisionMode.Decimal} omitPersistent={true} />);
    expect(apiRef.current?.engine).not.toBe(engineBefore);
    expect(apiRef.current?.getValue('y')).toBe(2);
    expect(onInit).toHaveBeenCalledTimes(2);
    expect(onCompile).toHaveBeenCalledTimes(2);
    expect(onDestroy).toHaveBeenCalledTimes(1);

    view.unmount();
    await flushMicrotasks();
    expect(onDestroy).toHaveBeenCalledTimes(2);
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
      expect(() => apiRef.current?.compile(missingRefSchema, { schemaVersion: 'bad-imp' })).toThrow();
      expect(apiRef.current?.schemaVersion).toBe('good-v1');

      // Subsequent engineOptions swap with schema omitted still compiles the prior valid schema & config
      view.rerender(
        <Harness precision={PrecisionMode.Decimal} schemaVersion="good-v1" schemaRegistry={{ Line: itemSchema }} />,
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

    view.rerender(<Harness activeSchema={schema} schemaVersion="prop-v1" schemaRegistry={{ Row: itemV1 }} />);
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
    view.rerender(<Harness activeSchema={inlineSchemaCopy} schemaVersion="prop-v1" schemaRegistry={inlineRegCopy} />);
    expect(apiRef.current?.schemaVersion).toBe('imp-v2');
    expect(apiRef.current?.getValue('total')).toBe(99);

    // Explicit declarative schemaRegistry change overrides active registry
    view.rerender(<Harness activeSchema={schema} schemaVersion="prop-v1" schemaRegistry={{ Row: itemV2 }} />);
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
      const failView = render(<Harness schema={schemaA} precision={PrecisionMode.Standard} tick={1} />);
      act(() => {
        apiRef.current?.compile(schemaB, { schemaVersion: 'imp-b' });
        apiRef.current?.setValue('b', 77);
      });
      const liveEngine = apiRef.current?.engine;
      let caught: unknown;
      try {
        failView.rerender(<Harness schema={schemaBad} precision={PrecisionMode.Standard} tick={2} />);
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

  it('clears stale imperative compile options when the declarative schema prop changes', async () => {
    const schemaA: AuthoringSchema = {
      version: 'v-a',
      fields: { a: { type: 'number', value: 1 } },
    };
    const schemaB: AuthoringSchema = {
      version: 'v-b',
      fields: { b: { type: 'number', value: 2 } },
    };
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function Harness({ schema }: { schema: AuthoringSchema }) {
      apiRef.current = useWtEngine(schema);
      return <span>{apiRef.current.schemaVersion ?? 'none'}</span>;
    }

    const view = render(<Harness schema={schemaA} />);
    act(() => {
      apiRef.current?.compile(schemaA, { schemaVersion: 'imp-override' });
    });
    expect(apiRef.current?.schemaVersion).toBe('imp-override');

    view.rerender(<Harness schema={schemaB} />);
    expect(apiRef.current?.schemaVersion).toBe('v-b');
    view.unmount();
    await flushMicrotasks();
  });

  it('rolls back recorded initial functions and the default registry when a plugin throws during activation without an initial schema', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let shouldFail = true;
    const flakyPlugin: WtPluginFactory = () => ({
      name: 'bad-init',
      init() {
        if (shouldFail) throw new Error('plugin init boom');
      },
      onDestroy() {},
    });
    const apiRef: { current: UseWtEngineResult | null } = { current: null };
    function Harness() {
      apiRef.current = useWtEngine(undefined, {
        functions: [
          {
            name: 'CUSTOM_ONE',
            arity: { kind: ArityKind.Exact, count: 0 },
            evaluate: () => ({ ok: true, value: 1 }),
          },
        ],
        plugins: [flakyPlugin],
      });
      return null;
    }
    try {
      expect(() => render(<Harness />)).toThrow('plugin init boom');
      shouldFail = false;
      const view = render(<Harness />);
      act(() => {
        apiRef.current?.compile({ out: { rule: 'CUSTOM_ONE()' } });
      });
      expect(apiRef.current?.getValue('out')).toBe(1);
      view.unmount();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
