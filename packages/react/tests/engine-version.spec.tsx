import { act, cleanup, renderHook } from '@testing-library/react';
import { CommandType, EngineHistory, WtEngine } from '@welltaut/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { subscribeEngineField } from '../src/engine-version';
import { useEngineVersion, useWtEngine } from '../src/use-wt-engine';

afterEach(cleanup);

describe('engine version', () => {
  it('counts the first compile of a bare engine from its uncompiled version', () => {
    const engine = new WtEngine();
    const version = renderHook(() => useEngineVersion(engine));
    expect(version.result.current).toBe(0);
    act(() => engine.compile({ a: { value: 1 } }));
    expect(version.result.current).toBe(1);
    act(() => engine.compile({ a: { value: 2 } }));
    expect(version.result.current).toBe(2);
    version.unmount();
    engine.destroy();
  });

  it('increments the engine version once per compile across field and store subscriptions', () => {
    const schema = { a: { value: 1 } };
    const owner = renderHook(() => useWtEngine(schema));
    const { engine } = owner.result.current;
    const first = renderHook(() => useEngineVersion(engine));
    const second = renderHook(() => useEngineVersion(engine));
    const stop = subscribeEngineField(engine, 'a', vi.fn());
    const initial = first.result.current;
    for (const [offset, value] of [20, 30].entries()) {
      act(() => owner.result.current.compile({ a: { value } }));
      expect(first.result.current).toBe(initial + offset + 1);
      expect(second.result.current).toBe(first.result.current);
      expect(owner.result.current.snapshot.a).toMatchObject({ value });
    }
    act(() => engine.compile(schema));
    expect(first.result.current).toBe(initial + 3);
    expect(second.result.current).toBe(first.result.current);
    stop();
  });

  it('updates independent engine and version consumers on silent metadata edits and undo', () => {
    const schema = { a: { value: 5 }, total: { value: 10 } };
    const owner = renderHook(() => {
      const wt = useWtEngine(schema);
      return { wt, computed: wt.engine.isComputedField('total') };
    });
    const engine = owner.result.current.wt.engine;
    const version = renderHook(() => ({
      version: useEngineVersion(engine),
      computed: engine.isComputedField('total'),
    }));
    const initialVersion = version.result.current.version;
    const history = new EngineHistory(engine);
    history.attach();
    const listener = vi.fn();
    const unsubscribe = engine.subscribe(listener);
    expect(owner.result.current.computed).toBe(false);
    expect(version.result.current.computed).toBe(false);
    act(() => {
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'total',
        payload: { rule: 'a * 2' },
      });
    });
    expect(owner.result.current.computed).toBe(true);
    expect(owner.result.current.wt.changeSet).toBeNull();
    expect(version.result.current).toEqual({ version: initialVersion + 1, computed: true });
    act(() => {
      expect(history.undo()).toBe(true);
    });
    expect(owner.result.current.computed).toBe(false);
    expect(version.result.current).toEqual({ version: initialVersion + 2, computed: false });
    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
    history.detach();
  });
});
