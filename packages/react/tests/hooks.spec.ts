import type { AuthoringSchema, EngineOptions, WtSchema } from '@welltaut/core';
import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  PrecisionMode,
  TimeZone,
} from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import {
  depsEqual,
  findVNode,
  mountHook,
  requireContext,
  type HookEffectSlot,
  type HookMemoSlot,
  type HookRefSlot,
  type HookStateSlot,
} from './helpers/hook-harness';

vi.mock('react', () => {
  function useRef<T>(initialValue: T): { current: T } {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const slot: HookRefSlot<T> = { kind: 'ref', ref: { current: initialValue } };
      ctx.slots[idx] = slot;
      return slot.ref;
    }
    if (existing.kind !== 'ref') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected ref, got ${existing.kind}`);
    }
    return existing.ref as { current: T };
  }

  function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const value = typeof initial === 'function' ? (initial as () => T)() : initial;
      const slot: HookStateSlot<T> = {
        kind: 'state',
        value,
        setter: (next) => {
          const nextValue =
            typeof next === 'function' ? (next as (prev: T) => T)(slot.value) : next;
          if (!Object.is(slot.value, nextValue)) {
            slot.value = nextValue;
            if (ctx.isRendering) {
              ctx.dirtyRender = true;
            } else {
              ctx.triggerRender();
            }
          }
        },
      };
      ctx.slots[idx] = slot as HookStateSlot<unknown>;
      return [slot.value, slot.setter];
    }
    if (existing.kind !== 'state') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected state, got ${existing.kind}`);
    }
    const stateSlot = existing as HookStateSlot<T>;
    return [stateSlot.value, stateSlot.setter];
  }

  function useEffect(create: () => void | (() => void), deps?: readonly unknown[]): void {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const slot: HookEffectSlot = {
        kind: 'effect',
        create,
        deps,
        dirty: true,
      };
      ctx.slots[idx] = slot;
      return;
    }
    if (existing.kind !== 'effect') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected effect, got ${existing.kind}`);
    }
    existing.create = create;
    if (!depsEqual(existing.deps, deps)) {
      existing.deps = deps;
      existing.dirty = true;
    }
  }

  function useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const value = factory();
      const slot: HookMemoSlot<T> = { kind: 'memo', value, deps };
      ctx.slots[idx] = slot;
      return value;
    }
    if (existing.kind !== 'memo') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected memo, got ${existing.kind}`);
    }
    if (!depsEqual(existing.deps, deps)) {
      existing.value = factory();
      existing.deps = deps;
    }
    return existing.value as T;
  }

  function useCallback<T extends (...args: never[]) => unknown>(
    fn: T,
    deps?: readonly unknown[],
  ): T {
    return useMemo(() => fn, deps);
  }

  function useSyncExternalStore<T>(
    subscribe: (onStoreChange: () => void) => () => void,
    getSnapshot: () => T,
  ): T {
    const value = getSnapshot();
    const [, setTick] = useState(0);
    useEffect(() => {
      return subscribe(() => {
        setTick((t) => t + 1);
      });
    }, [subscribe]);
    return value;
  }

  function createContext<T>(defaultValue: T) {
    const ctxObj = {
      _currentValue: defaultValue,
      Provider: ({ value, children }: { value: T; children: unknown }) => {
        ctxObj._currentValue = value;
        return children;
      },
    };
    return ctxObj;
  }

  function useContext<T>(context: { _currentValue: T }): T {
    return context._currentValue;
  }

  let nextMockId = 0;
  function useId(): string {
    const idRef = useRef<string | null>(null);
    if (idRef.current === null) {
      nextMockId += 1;
      idRef.current = `mock-r${nextMockId}`;
    }
    return idRef.current;
  }

  return {
    createContext,
    useContext,
    useId,
    useRef,
    useState,
    useEffect,
    useLayoutEffect: useEffect,
    useInsertionEffect: useEffect,
    useMemo,
    useCallback,
    useSyncExternalStore,
  };
});

import {
  WtCollection,
  WtField,
  WtForm,
  getEngineSnapshot,
  subscribeEngine,
  useWtEngine,
  useWtField,
  useEngineVersion,
  useWtHistory,
} from '../src';

describe('@welltaut/react hooks & UI components', () => {
  it('compiles initialSchema synchronously on the very first render before effects run', () => {
    const schema: WtSchema = {
      price: {
        value: 100,
        validations: [{ rule: 'value > 0', message: 'Price must be positive' }],
      },
      qty: { value: 2 },
      total: { rule: 'price * qty' },
      discountNote: {
        value: 'VIP',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'total >= 200' },
      },
    };

    const harness = mountHook(() => useWtEngine(schema));

    // Verified on initial render pass BEFORE useEffect executes
    expect(harness.firstRenderResult.compiled).toBe(true);
    expect(harness.firstRenderResult.getValue('total')).toBe(200);
    expect(harness.firstRenderResult.snapshot['total']).toMatchObject({
      kind: 'value',
      value: 200,
    });
    expect(harness.firstRenderResult.visibility['discountNote']).toBe(true);
    expect(harness.firstRenderResult.validations.length).toBeGreaterThan(0);

    harness.unmount();
  });

  it('survives React 18/19 StrictMode mount -> cleanup -> remount with state and subscriptions intact', () => {
    const schema: WtSchema = {
      price: { value: 50 },
      qty: { value: 2 },
      total: { rule: 'price * qty' },
    };

    const harness = mountHook(() => useWtEngine(schema));

    // Edit state before StrictMode remount cycle
    harness.result.setValue('price', 75);
    expect(harness.result.getValue('total')).toBe(150);

    // Simulate React StrictMode effect cleanup + effect re-run on same instance
    harness.strictModeRemount();

    expect(harness.result.compiled).toBe(true);
    expect(harness.result.getValue('price')).toBe(75);
    expect(harness.result.getValue('total')).toBe(150);

    // Mutations after StrictMode remount must still trigger reactive updates
    harness.result.setValue('qty', 4);
    expect(harness.result.getValue('total')).toBe(300);
    expect(harness.result.snapshot['total']).toMatchObject({ kind: 'value', value: 300 });

    harness.unmount();
  });

  it('does not recompile or overwrite user edits when re-rendered with a new inline schema object literal', () => {
    const harness = mountHook(({ inlineSchema }) => useWtEngine(inlineSchema), {
      inlineSchema: {
        price: { value: 10 },
        doubled: { rule: 'price * 2' },
      } as WtSchema,
    });

    expect(harness.result.getValue('price')).toBe(10);
    expect(harness.result.getValue('doubled')).toBe(20);

    // User modifies price
    harness.result.setValue('price', 25);
    expect(harness.result.getValue('price')).toBe(25);
    expect(harness.result.getValue('doubled')).toBe(50);

    // Re-render with a brand-new object reference for inline schema
    harness.rerender({
      inlineSchema: {
        price: { value: 10 },
        doubled: { rule: 'price * 2' },
      },
    });

    // User edits must be preserved
    expect(harness.result.getValue('price')).toBe(25);
    expect(harness.result.getValue('doubled')).toBe(50);

    harness.unmount();
  });

  it('useWtField reads value, updates via setValue, reflects visibility/error, and evaluates explain lazily (0 calls during render)', () => {
    const schema: WtSchema = {
      age: {
        value: 15,
        validations: [{ rule: 'value >= 18', message: 'Must be an adult' }],
      },
      voterId: {
        value: '',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'age >= 18' },
      },
    };

    let explainSpy: ReturnType<typeof vi.spyOn> | null = null;

    const harness = mountHook(() => {
      const wt = useWtEngine(schema);
      if (!explainSpy) {
        explainSpy = vi.spyOn(wt.engine, 'explain');
      }
      const ageField = useWtField(wt, 'age');
      const voterField = useWtField(wt, 'voterId');
      const ageVNode = WtField({ engine: wt, path: 'age', type: 'number', label: 'Age' });
      return { wt, ageField, voterField, ageVNode };
    });

    // Initial render + WtField render must NOT call explain()
    expect(explainSpy).not.toBeNull();
    expect(explainSpy).toHaveBeenCalledTimes(0);

    expect(harness.result.ageField.value).toBe(15);
    expect(harness.result.ageField.error).toBe('Must be an adult');
    expect(harness.result.voterField.visible).toBe(false);

    // Update age via field.setValue
    harness.result.ageField.setValue(21);

    expect(harness.result.ageField.value).toBe(21);
    expect(harness.result.ageField.error).toBeUndefined();
    expect(harness.result.voterField.visible).toBe(true);

    // Still 0 calls to explain after state update and re-render!
    expect(explainSpy).toHaveBeenCalledTimes(0);

    // Accessing lazy getter field.explanation triggers explain exactly once
    const exp1 = harness.result.ageField.explanation;
    expect(exp1?.path).toBe('age');
    expect(exp1?.value).toBe(21);
    expect(explainSpy).toHaveBeenCalledTimes(1);

    // Calling field.getExplanation() triggers explain on demand
    const exp2 = harness.result.ageField.getExplanation();
    expect(exp2?.value).toBe(21);
    expect(explainSpy).toHaveBeenCalledTimes(2);

    harness.unmount();
  });

  it('WtField type="number" allows clearing input to empty string without snapping to 0, and parses numeric input', () => {
    const schema: WtSchema = {
      qty: { value: 5 },
    };

    const harness = mountHook(() => {
      const wt = useWtEngine(schema);
      const vnode = WtField({ engine: wt, path: 'qty', label: 'Quantity', type: 'number' });
      return { wt, vnode };
    });

    let input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input).not.toBeNull();
    expect(input?.props.value).toBe('5');

    // Clear the input
    const onChange = input?.props.onChange as (e: { target: { value: string } }) => void;
    onChange({ target: { value: '' } });

    input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input?.props.value).toBe('');
    expect(harness.result.wt.getValue('qty')).toBeNull();

    // Type '42'
    const onChangeAfterClear = input?.props.onChange as (e: { target: { value: string } }) => void;
    onChangeAfterClear({ target: { value: '42' } });

    input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input?.props.value).toBe('42');
    expect(harness.result.wt.getValue('qty')).toBe(42);

    // External update syncs over draft
    harness.result.wt.setValue('qty', 99);
    input = findVNode(harness.result.vnode, (n) => n.type === 'input');
    expect(input?.props.value).toBe('99');

    harness.unmount();
  });

  it('WtField supports checkbox, select, textarea, computed, hidden fields, and a11y error attributes', () => {
    const schema: WtSchema = {
      agree: { value: false },
      basePrice: { value: 100 },
      multiplier: { value: 1 },
      notes: {
        value: '',
        validations: [{ rule: 'value != ""', message: 'Notes must be at least 5 chars' }],
      },
      summary: { rule: 'basePrice * multiplier' },
      secret: {
        value: 'hidden',
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'agree == true' },
      },
    };

    const harness = mountHook(() => {
      const wt = useWtEngine(schema);
      const checkboxNode = WtField({
        engine: wt,
        path: 'agree',
        type: 'checkbox',
        label: 'Agree',
      });
      const selectNode = WtField({
        engine: wt,
        path: 'multiplier',
        type: 'select',
        label: 'Multiplier',
        options: [
          { label: 'Standard (1x)', value: 1 },
          { label: 'Enterprise (3x)', value: 3 },
        ],
      });
      const textareaNode = WtField({
        engine: wt,
        path: 'notes',
        type: 'textarea',
        label: 'Notes',
        rows: 4,
      });
      const computedNode = WtField({
        engine: wt,
        path: 'summary',
        type: 'computed',
        label: 'Summary',
      });
      const secretNode = WtField({
        engine: wt,
        path: 'secret',
        type: 'text',
        label: 'Secret',
      });
      return {
        wt,
        checkboxNode,
        selectNode,
        textareaNode,
        computedNode,
        secretNode,
      };
    });

    // Hidden field returns null when visible === false
    expect(harness.result.secretNode).toBeNull();

    // Invalid textarea sets aria-invalid, aria-describedby, and renders error alert
    const textarea = findVNode(harness.result.textareaNode, (n) => n.type === 'textarea');
    expect(textarea).not.toBeNull();
    expect(textarea?.props['aria-invalid']).toBe(true);
    const describedBy = textarea?.props['aria-describedby'];
    expect(typeof describedBy).toBe('string');
    expect(describedBy).toMatch(/wt-field-notes-error$/);

    const alertNode = findVNode(harness.result.textareaNode, (n) => n.props.role === 'alert');
    expect(alertNode).not.toBeNull();
    expect(alertNode?.props.id).toBe(describedBy);
    expect(alertNode?.props.children).toBe('Notes must be at least 5 chars');

    // Update textarea to valid value
    const onTextareaChange = textarea?.props.onChange as (e: { target: { value: string } }) => void;
    onTextareaChange({ target: { value: 'hello world' } });

    const updatedTextarea = findVNode(harness.result.textareaNode, (n) => n.type === 'textarea');
    expect(updatedTextarea?.props['aria-invalid']).toBe(false);
    expect(updatedTextarea?.props['aria-describedby']).toBeUndefined();
    expect(findVNode(harness.result.textareaNode, (n) => n.props.role === 'alert')).toBeNull();

    // Update select
    const select = findVNode(harness.result.selectNode, (n) => n.type === 'select');
    expect(select).not.toBeNull();
    const onSelectChange = select?.props.onChange as (e: { target: { value: string } }) => void;
    onSelectChange({ target: { value: '3' } });
    expect(harness.result.wt.getValue('multiplier')).toBe(3);

    // Computed field reflects updated rule value in <output data-wt-computed="summary">
    const output = findVNode(harness.result.computedNode, (n) => n.type === 'output');
    expect(output).not.toBeNull();
    expect(output?.props['data-wt-computed']).toBe('summary');
    expect(output?.props.children).toBe('300');

    // Toggle checkbox -> reveals secret field
    const checkbox = findVNode(harness.result.checkboxNode, (n) => n.type === 'input');
    expect(checkbox?.props.checked).toBe(false);
    const onCheckboxChange = checkbox?.props.onChange as (e: {
      target: { checked: boolean };
    }) => void;
    onCheckboxChange({ target: { checked: true } });

    expect(harness.result.wt.getValue('agree')).toBe(true);
    expect(harness.result.secretNode).not.toBeNull();

    harness.unmount();
  });

  it('WtForm verifies validity before calling onValidSubmit', async () => {
    const schema: WtSchema = {
      name: { value: 'Ada' },
    };
    const onValidSubmit = vi.fn();

    const harness = mountHook(() =>
      WtForm({
        schema,
        onValidSubmit,
        className: 'wt-test-form',
        children: (api) => WtField({ engine: api, path: 'name', label: 'Name' }),
      }),
    );

    const formNode = findVNode(harness.result, (n) => n.type === 'form');
    expect(formNode).not.toBeNull();
    expect(formNode?.props.className).toBe('wt-test-form');

    const preventDefault = vi.fn();
    const handleSubmit = formNode?.props.onSubmit as (e: {
      preventDefault: () => void;
    }) => Promise<void>;
    await handleSubmit({ preventDefault });

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(onValidSubmit).toHaveBeenCalledTimes(1);
    expect(onValidSubmit.mock.calls[0]?.[0]?.getValue('name')).toBe('Ada');

    harness.unmount();
  });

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
    const customNode = findVNode(harness.result.formTree, (n) =>
      Boolean(n.props?.['data-custom-currency']),
    );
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

  it.each([false, true])(
    'forwards allowUnresolvedDependencies with an imperative compile=%s',
    (imperative) => {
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
    },
  );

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
});
