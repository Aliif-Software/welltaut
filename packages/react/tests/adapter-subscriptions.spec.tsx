// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import {
  AsyncValidationService,
  CommandType,
  FieldMetadataKey,
  WtEngine,
  WtValidation,
  type WtSchema,
} from '@welltaut/core';
import { getAdapterSnapshot } from '@welltaut/core/adapter';
import { StrictMode, useLayoutEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import {
  getEngineSnapshot,
  subscribeEngine,
  useEngineVersion,
  useWtCollection,
  useWtEngine,
  useWtField,
} from '../src';
import {
  getEngineStoreSnapshot,
  subscribeCollection,
  subscribeEngineField,
} from '../src/engine-version';

afterEach(cleanup);

const subscriptionCount = 4096;

it('wakes only the patched bare field among 4,096 subscriptions', () => {
  const engine = new WtEngine();
  const paths = Array.from({ length: subscriptionCount }, (_, index) => 'field' + index);
  engine.compile(Object.fromEntries(paths.map((path) => [path, { value: 1 }])));
  const calls: string[] = [];
  const stops = paths.map((path) => subscribeEngineField(engine, path, () => calls.push(path)));
  try {
    const target = 'field17';
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: target,
      payload: { validations: [] },
    });
    expect(calls).toHaveLength(1);
    expect(calls).toEqual([target]);
  } finally {
    for (const stop of stops) stop();
    engine.destroy();
  }
});

it('keeps lazy validation results off retained store snapshots across commits and drafts', () => {
  const schema = { x: { value: 1, validations: [{ rule: 'value > 0', message: 'Positive' }] } };
  const hook = renderHook(() => useWtEngine(schema), { wrapper: StrictMode });
  const { engine, validation } = hook.result.current;
  const scans = vi.spyOn(validation, 'getValidationResults');
  try {
    const first = getEngineStoreSnapshot(engine);
    expect(getEngineStoreSnapshot(engine)).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    act(() => hook.result.current.setValue('x', 0));
    const second = getEngineStoreSnapshot(engine);
    expect(second.version).toBe(first.version + 1);
    expect(scans).not.toHaveBeenCalled();
    expect(Reflect.get(first, FieldMetadataKey.Validations)).toBeUndefined();
    const invalid = hook.result.current.validations;
    expect(invalid[0]?.valid).toBe(false);
    expect(hook.result.current.validations).toBe(invalid);
    expect(scans).toHaveBeenCalledTimes(1);
    act(() => hook.result.current.setValue('x', 2));
    const third = getEngineStoreSnapshot(engine);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(hook.result.current.validations[0]?.valid).toBe(true);
    expect(invalid[0]?.valid).toBe(false);
    act(() => validation.setDraft('x', { text: '-', message: 'Incomplete' }));
    const fourth = getEngineStoreSnapshot(engine);
    expect(fourth).not.toBe(third);
    expect(fourth.version).toBe(third.version);
    expect(third).not.toHaveProperty(FieldMetadataKey.Validations);
    expect(scans).toHaveBeenCalledTimes(2);
    expect(hook.result.current.validations[0]?.valid).toBe(false);
    expect(getEngineStoreSnapshot(engine)).toBe(fourth);
    expect(scans).toHaveBeenCalledTimes(3);
  } finally {
    scans.mockRestore();
    hook.unmount();
  }
});

it('closes a bare schema subscription gap in Strict Mode and catches up across unmounted writes', () => {
  const engine = new WtEngine();
  engine.compile({ qty: { value: 1 }, total: { value: 2 } });
  const initial = getEngineSnapshot(engine);
  const values = vi.fn();
  const notifications = vi.fn();
  engine.subscribe(values);
  const stop = subscribeEngine(engine, notifications);
  const hook = renderHook(
    () => {
      const version = useEngineVersion(engine);
      useLayoutEffect(() => {
        if (!engine.isComputedField('total')) {
          engine.dispatch({
            type: CommandType.PatchMetadata,
            path: 'total',
            payload: { rule: 'qty * 2' },
          });
        }
      }, []);
      return { version, computed: engine.isComputedField('total') };
    },
    { wrapper: StrictMode },
  );
  expect(hook.result.current).toEqual({ version: initial + 1, computed: true });
  expect(values).not.toHaveBeenCalled();
  expect(notifications).toHaveBeenCalledTimes(1);
  hook.unmount();
  stop();
  engine.dispatch({ type: CommandType.SetValue, path: 'qty', payload: 2 });
  engine.compile({ qty: { value: 3 } });
  const validation = new WtValidation(engine);
  const unbind = subscribeEngine(engine, notifications);
  validation.setDraft('qty', { text: '3.', message: 'Incomplete' });
  expect(getEngineSnapshot(engine)).toBe(initial + 3);
  expect(notifications).toHaveBeenCalledTimes(1);
  unbind();
  engine.destroy();
});

it('rebinds across equal revisions without retaining the old source or emitting a synthetic change', () => {
  const hook = renderHook(
    ({ cap }) => {
      const api = useWtEngine(
        { qty: { value: cap } },
        { engineOptions: { maxCollectionRows: cap } },
      );
      return { api, field: useWtField(api, 'qty'), version: useEngineVersion(api.engine) };
    },
    { initialProps: { cap: 2 }, wrapper: StrictMode },
  );
  const first = hook.result.current;
  const initial = getAdapterSnapshot(first.api.engine, first.api.validation);
  const stale = vi.fn();
  const stop = subscribeEngine(first.api.engine, stale);
  hook.rerender({ cap: 3 });
  const next = hook.result.current;
  expect(next.api.engine).not.toBe(first.api.engine);
  expect(next.version).toBe(first.version);
  expect(getAdapterSnapshot(next.api.engine, next.api.validation)).not.toBe(initial);
  expect(next.field.value).toBe(3);
  expect(next.api.changeSet).toBeNull();
  expect(() => getAdapterSnapshot(first.api.engine)).toThrow();
  act(() => {
    first.api.engine.compile({ qty: { value: 10 } });
    first.api.engine.dispatch({ type: CommandType.SetValue, path: 'qty', payload: 11 });
  });
  expect(stale).not.toHaveBeenCalled();
  expect(hook.result.current.field.value).toBe(3);
  stop();
  first.api.engine.destroy();
});

it('visits exactly the changed values and dependent validators among 4,096 field subscribers', () => {
  const engine = new WtEngine();
  const fields: WtSchema = {
    threshold: { value: 0 },
    total: { rule: 'threshold * 2' },
    amount: { value: 1, validations: [{ rule: 'value > threshold', message: 'Low' }] },
  };
  for (let i = 0; i < subscriptionCount; i++) fields['other' + i] = { value: i };
  engine.compile(fields);
  const validation = new WtValidation(engine);
  const all = vi.spyOn(validation, 'getValidationResults');
  const calls: string[] = [];
  const stops = Object.keys(fields).map((path) =>
    subscribeEngineField(engine, path, () => calls.push(path), validation),
  );
  try {
    const amount = renderHook(() => useWtField(validation, 'amount'));
    act(() => {
      engine.dispatch({ type: CommandType.SetValue, path: 'threshold', payload: 2 });
    });
    expect(calls.sort()).toEqual(['amount', 'threshold', 'total']);
    expect(amount.result.current.validation?.valid).toBe(false);
    calls.length = 0;
    act(() => {
      validation.setDraft('other4', { text: '1.', message: 'Incomplete' });
    });
    expect(calls).toEqual(['other4']);
    expect(all).not.toHaveBeenCalled();
    amount.unmount();
  } finally {
    all.mockRestore();
    for (const stop of stops) stop();
    engine.destroy();
  }
});

it('keeps batched async notifications local to their target', async () => {
  const engine = new WtEngine();
  engine.compile({ code: { value: 'A' }, other: { value: 'B' } });
  const validation = new WtValidation(engine);
  const asyncChecks = new AsyncValidationService(validation, { debounceMs: 0 });
  asyncChecks.registerAsyncValidator('code', async () => ({ path: 'code', valid: true }));
  const seen: string[] = [];
  const stops = ['code', 'other'].map((path) =>
    subscribeEngineField(engine, path, () => seen.push(path), validation),
  );
  try {
    let answer: ReturnType<typeof asyncChecks.validateAsync> | undefined;
    engine.batch(() => {
      answer = asyncChecks.validateAsync('code', 'A');
    });
    expect(seen).toEqual(['code']);
    await answer;
    expect(seen).toEqual(['code', 'code']);
    engine.batch(() => asyncChecks.cancelPendingValidation('code'));
    expect(seen).toEqual(['code', 'code', 'code']);
  } finally {
    for (const stop of stops) stop();
    engine.destroy();
  }
});

it('skips unrelated collection listeners on scalar edits and changes to other rows', () => {
  const engine = new WtEngine();
  engine.compile({ items: { collection: { itemSchema: { qty: {} } } }, flag: { value: 0 } });
  const visits: string[] = [];
  const stops = Array.from({ length: subscriptionCount }, (_, i) => {
    const path = 'other' + i;
    return subscribeCollection(engine, path, () => visits.push(path));
  });
  stops.push(subscribeCollection(engine, 'items', () => visits.push('items')));
  try {
    engine.dispatch({ type: CommandType.SetValue, path: 'flag', payload: 1 });
    expect(visits).toEqual([]);
    engine.appendItem('items');
    expect(visits).toEqual(['items']);
    engine.removeItem('items', 0);
    expect(visits).toEqual(['items', 'items']);
  } finally {
    for (const stop of stops) stop();
    engine.destroy();
  }
});

it('keeps nested collection indices, removeAt and field paths numeric across moves', () => {
  const engine = new WtEngine();
  const parent = 'items';
  const nested = 'items[8].parts';
  engine.compile({
    items: {
      collection: {
        itemSchema: {
          parts: { collection: { itemSchema: { price: {} } } },
        },
      },
    },
  });
  engine.importState({
    version: 1,
    values: { [nested + '[7].price']: 4 },
    errors: {},
    rowKeys: {
      items: [
        { key: 'left', index: 1 },
        { key: 'right', index: 8 },
      ],
      [nested]: [
        { key: 'a', index: 2 },
        { key: 'b', index: 7 },
      ],
    },
  });
  const rows = renderHook(
    ({ order }: { order: 'numeric' | 'presentation' }) => useWtCollection(engine, nested, order),
    { initialProps: { order: 'presentation' } },
  );
  const previous = rows.result.current.rows;
  act(() => {
    engine.moveItemByKey(parent, 'right', 0);
  });
  expect(rows.result.current.rows).toBe(previous);
  act(() => {
    engine.moveItemByKey(nested, 'b', 0);
  });
  expect(rows.result.current.rows[0]).toEqual({ key: 'b', index: 7, path: nested + '[7]' });
  expect(rows.result.current.resolveFieldPath('b', 'price')).toBe(nested + '[7].price');
  rows.rerender({ order: 'numeric' });
  expect(rows.result.current.rows.map((row) => row.key)).toEqual(['a', 'b']);
  rows.rerender({ order: 'presentation' });
  act(() => rows.result.current.removeAt(2));
  expect(rows.result.current.rows.map((row) => row.key)).toEqual(['b']);
  rows.unmount();
  engine.destroy();
});

it('invalidates a custom validator that reads the engine and preserves unrelated pure slices', () => {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  validation.registerValidator(
    'enabled',
    (_value, context) => context.engine.explain('flag').value === true,
  );
  engine.compile({
    flag: { value: false },
    code: { value: 1, validations: [{ rule: 'enabled', message: 'Disabled' }] },
    other: { value: 1 },
  });
  const hook = renderHook(() => useWtField(validation, 'code'));
  const stop = vi.fn();
  const detach = subscribeEngineField(engine, 'other', stop, validation);
  expect(hook.result.current.error).toBe('Disabled');
  act(() => {
    engine.dispatch({ type: CommandType.SetValue, path: 'flag', payload: true });
  });
  expect(hook.result.current.error).toBeUndefined();
  expect(stop).not.toHaveBeenCalled();
  detach();
  hook.unmount();
  engine.destroy();
});

it('keeps presentation collection hooks safe before compile, after parent row removal, and on bare metadata patches', () => {
  const uncompiled = new WtEngine();
  const initial = renderHook(() => useWtCollection(uncompiled, 'items', 'presentation'));
  expect(initial.result.current.rows).toEqual([]);
  initial.unmount();
  uncompiled.destroy();

  const engine = new WtEngine();
  engine.compile({
    qty: { value: 1 },
    items: {
      collection: {
        itemSchema: {
          parts: { collection: { itemSchema: { price: { value: 1 } } } },
        },
      },
    },
  });
  engine.appendItem('items');
  engine.appendItem('items[0].parts', { price: 5 });

  const nested = renderHook(() => useWtCollection(engine, 'items[0].parts', 'presentation'));
  expect(nested.result.current.rows).toHaveLength(1);
  act(() => {
    engine.removeItem('items', 0);
  });
  expect(nested.result.current.rows).toEqual([]);
  act(() => {
    engine.compile({ qty: { value: 2 } });
  });
  expect(nested.result.current.rows).toEqual([]);
  nested.unmount();

  const bareField = vi.fn();
  const unsub1 = subscribeEngineField(engine, 'qty', bareField);
  const unsub2 = subscribeEngineField(engine, 'qty', bareField);
  engine.dispatch({
    type: CommandType.PatchMetadata,
    path: 'qty',
    payload: { validations: [] },
  });
  expect(bareField).toHaveBeenCalledTimes(1);
  unsub1();
  engine.dispatch({ type: CommandType.SetValue, path: 'qty', payload: 3 });
  expect(bareField).toHaveBeenCalledTimes(2);
  unsub2();
  engine.destroy();
});
