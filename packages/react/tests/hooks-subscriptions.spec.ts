import type { AuthoringSchema, EngineOptions, WtSchema } from '@welltaut/core';
import { CommandOrigin, CommandType, ErrorCode, HiddenValueBehavior, PrecisionMode, TimeZone } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import {
  WtCollection,
  WtField,
  WtForm,
  getEngineSnapshot,
  subscribeEngine,
  useWtEngine,
  useEngineVersion,
  useWtHistory,
} from '../src';
import { findVNode, mountHook } from './helpers/hook-harness';

vi.mock('react', async () => (await import('./helpers/mock-react')).createReactMock());
describe('@welltaut/react hooks & UI components', () => {
  it('useEngineVersion and getEngineSnapshot increment version when field values change while key count stays constant', () => {
    const schema: WtSchema = {
      a: { value: 1 },
      b: { value: 2 },
      sum: { rule: 'a + b' },
    };

    const harness = mountHook(() => {
      const wt = useWtEngine(schema);
      const version = useEngineVersion(wt.engine);
      return { wt, version };
    });

    const initialVersion = harness.result.version;
    const initialSnapshot = getEngineSnapshot(harness.result.wt.engine);
    expect(initialVersion).toBeGreaterThanOrEqual(1);
    expect(initialSnapshot).toBe(initialVersion);

    const initialKeyCount = Object.keys(harness.result.wt.snapshot).length;

    // Mutate field value without adding/removing keys
    harness.result.wt.setValue('a', 10);

    const nextKeyCount = Object.keys(harness.result.wt.snapshot).length;
    expect(nextKeyCount).toBe(initialKeyCount);
    expect(harness.result.version).toBeGreaterThan(initialVersion);
    expect(getEngineSnapshot(harness.result.wt.engine)).toBe(harness.result.version);

    // Direct subscribeEngine helper also notifies listener and increments snapshot
    const externalListener = vi.fn();
    const unsub = subscribeEngine(harness.result.wt.engine, externalListener);
    const beforeDirectSet = getEngineSnapshot(harness.result.wt.engine);

    harness.result.wt.setValue('b', 20);
    expect(externalListener).toHaveBeenCalledTimes(1);
    expect(getEngineSnapshot(harness.result.wt.engine)).toBeGreaterThan(beforeDirectSet);

    unsub();
    harness.unmount();
  });

  it('supports versioned AuthoringSchema, context-driven WtField, pluggable renderers, and WtCollection', () => {
    const authoring: AuthoringSchema = {
      version: '2.0',
      fields: {
        currencyAmount: {
          type: 'currency',
          value: 250,
          ui: { label: 'Amount' },
        },
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '2.0',
              fields: {
                qty: { type: 'number', value: 1 },
              },
            },
          },
        },
      },
    };

    const CustomCurrency = vi.fn(({ label, field }) => ({
      type: 'div',
      props: { 'data-custom-currency': label, children: String(field.value) },
    }));

    const harness = mountHook(() => {
      const wt = useWtEngine(authoring);
      const collectionTree = WtCollection({
        engine: wt,
        path: 'items',
        children: (col) =>
          ({
            type: 'section',
            props: { col },
          }) as never,
      });
      const formTree = WtForm({
        schema: authoring,
        renderers: { currency: CustomCurrency as never },
        onValidSubmit: () => {},
        children: () => ({ type: WtField, props: { path: 'currencyAmount' } }) as never,
      });
      return { wt, collectionTree, formTree };
    });

    expect(harness.result.wt.schemaVersion).toBe('2.0');
    expect(harness.result.wt.exportState().schemaVersion).toBe('2.0');

    // WtForm context + custom renderer resolution without passing engine prop to WtField
    const customNode = findVNode(harness.result.formTree, (n) => Boolean(n.props?.['data-custom-currency']));
    expect(customNode).not.toBeNull();
    expect(customNode?.props['data-custom-currency']).toBe('Amount');
    expect(CustomCurrency).toHaveBeenCalled();

    // WtCollection headless orchestration
    const sectionNode = findVNode(harness.result.collectionTree, (n) => n.type === 'section');
    const colApi = sectionNode?.props.col as {
      indices: number[];
      itemPath: (i: number, k: string) => string;
      append: (overrides?: Record<string, number>) => void;
      remove: (i: number) => void;
      clear: () => void;
    };
    expect(colApi.indices).toEqual([]);
    expect(colApi.itemPath(0, 'qty')).toBe('items[0].qty');

    colApi.append({ qty: 5 });
    colApi.append({ qty: 10 });
    const afterAppend = findVNode(harness.result.collectionTree, (n) => n.type === 'section')?.props
      .col as typeof colApi;
    expect(afterAppend.indices).toEqual([0, 1]);
    expect(harness.result.wt.getValue('items[1].qty')).toBe(10);

    afterAppend.clear();
    const afterClear = findVNode(harness.result.collectionTree, (n) => n.type === 'section')?.props
      .col as typeof colApi;
    expect(afterClear.indices).toEqual([]);

    harness.unmount();
  });

  it('re-renders prefilled collection items when a child mutates wt before parent useEffect subscribes', () => {
    const authoring: AuthoringSchema = {
      version: '2.0',
      fields: {
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '2.0',
              fields: {
                description: { type: 'text', value: '' },
                quantity: { type: 'number', value: 1 },
                unitPrice: { type: 'number', value: 0 },
                lineTotal: { type: 'computed', rule: 'quantity * unitPrice' },
              },
            },
          },
        },
        subtotal: {
          type: 'computed',
          rule: 'SUM(items[*].lineTotal)',
        },
        discountRate: {
          type: 'number',
          value: 0,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'subtotal > 1000' },
        },
      },
    };

    const harness = mountHook(() => {
      const wt = useWtEngine(authoring);
      return wt;
    });

    // Simulate child useEffect firing appendItem before parent subscription effect
    harness.firstRenderResult.appendItem('items', {
      description: 'Consulting Services',
      quantity: 40,
      unitPrice: 150,
    });

    expect(harness.result.getValue('items[0].lineTotal')).toBe(6000);
    expect(harness.result.getValue('subtotal')).toBe(6000);
    expect(harness.result.visibility['discountRate']).toBe(true);
    expect(Object.keys(harness.result.snapshot)).toContain('items[0].description');

    harness.unmount();
  });

  it('lists collection items appended after mount', () => {
    const harness = mountHook(() => {
      const wt = useWtEngine({
        items: {
          collection: {
            itemSchema: {
              name: { value: '' },
            },
          },
        },
      });
      const tree = WtCollection({
        engine: wt,
        path: 'items',
        children: (api) => ({ type: 'section', props: { indices: api.indices } }) as never,
      });
      return { wt, tree };
    });

    harness.result.wt.appendItem('items', { name: 'A' });
    harness.result.wt.appendItem('items', { name: 'B' });
    harness.rerender();

    const section = findVNode(harness.result.tree, (node) => node.type === 'section');
    expect(section?.props.indices).toEqual([0, 1]);

    harness.unmount();
  });

  it('notifies the React store when compile is called after mount', () => {
    const harness = mountHook(() => useWtEngine());

    harness.result.compile({ a: { value: 1 } });
    harness.rerender();

    expect(harness.result.compiled).toBe(true);
    expect(harness.result.snapshot).toHaveProperty('a');

    harness.unmount();
  });

  it.each([false, true])('forwards allowUnresolvedDependencies with an imperative compile=%s', (imperative) => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: { total: { type: 'number', rule: 'missing + 1' } },
    };
    const options = { allowUnresolvedDependencies: true };
    const harness = mountHook(() => (imperative ? useWtEngine() : useWtEngine(schema, options)));
    if (imperative) harness.result.compile(schema, options);
    harness.rerender();

    expect(harness.result.compiled).toBe(true);
    expect(harness.result.explain('total').error).toMatchObject({
      code: ErrorCode.EvalUndefinedRuntimeValue,
      dependencyPath: 'missing',
    });
    harness.unmount();
  });

  it('useWtHistory undoes edits through a first-class hook', () => {
    const harness = mountHook(() => {
      const wt = useWtEngine({ a: { value: 1 } });
      const history = useWtHistory(wt.engine);
      return { wt, history };
    });

    harness.result.wt.setValue('a', 2);
    harness.rerender();
    expect(harness.result.history.canUndo).toBe(true);

    harness.result.history.undo();
    harness.rerender();
    expect(harness.result.wt.getValue('a')).toBe(1);

    harness.unmount();
  });

  it('forwards EngineOptions through useWtEngine()', () => {
    const traces: string[] = [];
    let nextId = 1;
    const harness = mountHook(() =>
      useWtEngine(
        {
          a: { value: 0.1 },
          b: { value: 0.2 },
          sum: { rule: 'a + b' },
          asOf: { rule: 'TODAY()' },
        },
        {
          engineOptions: {
            defaultPrecision: PrecisionMode.Decimal,
            clock: () => Date.parse('2026-06-15T12:00:00Z'),
            timeZone: TimeZone.Utc,
            idGenerator: () => `react-tx-${nextId++}`,
            onTrace: (event) => traces.push(event.transactionId),
          },
        },
      ),
    );

    expect(harness.result.getValue('sum')).toBe('0.3');
    expect(harness.result.getValue('asOf')).toBe('2026-06-15');

    const cs = harness.result.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 0.2,
      origin: CommandOrigin.User,
    });
    expect(cs.transactionId).toBe('react-tx-1');
    expect(traces).toContain('react-tx-1');
    expect(harness.result.getValue('sum')).toBe('0.4');

    harness.unmount();
  });

  it('updates queued dispatch error reporting without replacing the engine', () => {
    const schema = { a: { value: 1 }, b: { rule: 'a * 2' } };
    let engineOptions: EngineOptions | undefined;
    const harness = mountHook(() => useWtEngine(schema, engineOptions ? { engineOptions } : {}));
    const engine = harness.result.engine;
    const onQueuedDispatchError = vi.fn();
    engineOptions = { onQueuedDispatchError };
    harness.rerender();
    expect(harness.result.engine).toBe(engine);
    const invalid = { type: CommandType.SetValue, path: 'b', payload: 7 } as const;
    const stop = engine.subscribe(() => {
      stop();
      engine.dispatch(invalid);
      engine.dispatch({ ...invalid, path: 'a' });
    });
    harness.result.setValue('a', 2);
    expect(onQueuedDispatchError).toHaveBeenCalledExactlyOnceWith(
      invalid,
      expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
    );
    expect(harness.result.getValue('b')).toBe(14);
    harness.unmount();
  });

  it('uses replacement runtime callbacks while preserving the engine and its edits', () => {
    const schema = {
      trigger: { value: 0 },
      asOf: { rule: 'IF(trigger > 0, TODAY(), TODAY())' },
      edited: { value: 'default' },
    };
    const oldTrace = vi.fn();
    const nextTrace = vi.fn();
    let engineOptions: EngineOptions = {
      clock: () => Date.UTC(2025, 0, 1),
      idGenerator: () => 'old-transaction',
      onTrace: oldTrace,
    };
    const harness = mountHook(() => useWtEngine(schema, { engineOptions }));
    const engine = harness.result.engine;
    expect(harness.result.getValue('asOf')).toBe('2025-01-01');
    harness.result.setValue('edited', 'saved');

    engineOptions = {
      clock: () => Date.UTC(2026, 0, 1),
      idGenerator: () => 'new-transaction',
      onTrace: nextTrace,
    };
    harness.rerender();
    const change = harness.result.dispatch({
      type: CommandType.SetValue,
      path: 'trigger',
      payload: 1,
    });

    expect(harness.result.engine).toBe(engine);
    expect(harness.result.getValue('edited')).toBe('saved');
    expect(harness.result.getValue('asOf')).toBe('2026-01-01');
    expect(change.transactionId).toBe('new-transaction');
    expect(oldTrace).toHaveBeenCalledOnce();
    expect(nextTrace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        transactionId: 'new-transaction',
      }),
    );

    engineOptions = {};
    harness.rerender();
    const fallback = harness.result.dispatch({
      type: CommandType.SetValue,
      path: 'trigger',
      payload: 2,
    });
    expect(fallback.transactionId).toMatch(/^txn-/);
    expect(nextTrace).toHaveBeenCalledOnce();
    harness.unmount();
  });

  it('guards uncached visibility and validations reads inside a transaction consistently', () => {
    const schema = {
      flag: { value: true },
      note: {
        value: 'hi',
        visibility: { rule: 'flag', onHide: HiddenValueBehavior.Preserve },
        validations: [{ rule: 'flag', message: 'Must be true' }],
      },
    };
    const uncached = mountHook(() => useWtEngine(schema));
    uncached.result.engine.batch((send) => {
      send({ type: CommandType.SetValue, path: 'flag', payload: false });
      expect(() => uncached.result.visibility).toThrow(
        expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
      );
      expect(() => uncached.result.validations).toThrow(
        expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
      );
    });
    uncached.unmount();

    const cached = mountHook(() => useWtEngine(schema));
    expect(cached.result.visibility.note).toBe(true);
    expect(cached.result.validations.find((r) => r.path === 'note')?.valid).toBe(true);
    expect(() =>
      cached.result.engine.batch((send) => {
        send({ type: CommandType.SetValue, path: 'flag', payload: false });
        expect(cached.result.visibility.note).toBe(true);
        expect(cached.result.validations.find((r) => r.path === 'note')?.valid).toBe(true);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(cached.result.visibility.note).toBe(true);
    expect(cached.result.validations.find((r) => r.path === 'note')?.valid).toBe(true);
    cached.unmount();
  });
});
