// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { CommandType, importStructuredData, WtEngine, type MoveItemCommand } from '@welltaut/core';
import { useSyncExternalStore } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { subscribeEngine, useEngineVersion, useWtCollection, useWtEngine } from '../src';
import {
  getEngineSnapshot,
  publishIfUnpublishedChange,
  subscribeEngineStructure,
} from '../src/engine-version';

afterEach(cleanup);
const schema = {
  items: { collection: { itemSchema: {} } },
  other: { collection: { itemSchema: {} } },
};
const rank = { items: { collection: { itemSchema: { rank: { rule: '$position' } } } } };
const move: MoveItemCommand = {
  type: CommandType.MoveItem,
  path: 'items',
  rowKey: 'b',
  toPosition: 0,
};
const rows = [
  { key: 'a', index: 1 },
  { key: 'b', index: 8 },
];

it('renders the explicit presentation snapshot once while numeric and sibling lists stay stable', () => {
  const owner = renderHook(() => useWtEngine(schema));
  const { engine } = owner.result.current;
  act(() => {
    engine.importState({ version: 1, values: {}, errors: {}, rowKeys: { items: rows } });
  });
  const numeric = renderHook(() => useWtCollection(engine, 'items').rows);
  const original = numeric.result.current;
  const version = renderHook(() => useEngineVersion(engine));
  const start = version.result.current;
  const notify = vi.fn();
  const stop = subscribeEngineStructure(engine, notify);
  const subscribe = (update: () => void) => subscribeEngine(engine, update);
  const renders = vi.fn();
  function external(path: string) {
    return renderHook(() => {
      const result = useSyncExternalStore(subscribe, () => engine.getPresentationRows(path));
      renders(path);
      return result;
    });
  }
  const displayed = external('items');
  const sibling = external('other');
  const before = displayed.result.current;
  const unrelated = sibling.result.current;
  renders.mockClear();
  act(() => {
    engine.preview([move]);
    engine.execute([move, { ...move, toPosition: 1 }]);
    engine.dispatch({ ...move, toPosition: 1 });
  });
  expect(displayed.result.current).toBe(before);
  expect(notify).not.toHaveBeenCalled();
  expect(renders).not.toHaveBeenCalled();
  act(() => {
    owner.result.current.dispatch(move);
  });
  expect(notify).toHaveBeenCalledTimes(1);
  expect(renders).toHaveBeenCalledExactlyOnceWith('items');
  expect(displayed.result.current).toEqual([...rows].reverse());
  expect(numeric.result.current).toBe(original);
  expect(sibling.result.current).toBe(unrelated);
  expect(version.result.current).toBe(start + 1);
  expect(owner.result.current.changeSet).toMatchObject({
    changes: {},
    orderChangedPaths: ['items'],
  });
  stop();
});

it('publishes an unobserved order change exactly once', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  engine.importState({ version: 1, values: {}, errors: {}, rowKeys: { items: rows } });
  const start = getEngineSnapshot(engine);
  const result = engine.dispatch(move);
  publishIfUnpublishedChange(engine, result);
  publishIfUnpublishedChange(engine, result);
  expect(getEngineSnapshot(engine)).toBe(start + 1);
  engine.destroy();
});

it('publishes presence alone once for owned and unobserved engines', () => {
  const owner = renderHook(() => useWtEngine({ 'q.name': {} }));
  const { engine } = owner.result.current;
  const version = renderHook(() => useEngineVersion(engine));
  const start = version.result.current;
  act(() => {
    importStructuredData(engine, { q: {} }, { mode: 'patch' });
  });
  expect(version.result.current).toBe(start + 1);
  expect(owner.result.current.changeSet).toMatchObject({
    changes: {},
    presenceChangedPaths: ['q'],
  });
  const bare = new WtEngine();
  bare.compile({ 'q.name': {} });
  const previous = getEngineSnapshot(bare);
  const result = importStructuredData(bare, { q: {} }, { mode: 'patch' });
  publishIfUnpublishedChange(bare, result);
  publishIfUnpublishedChange(bare, result);
  expect(getEngineSnapshot(bare)).toBe(previous + 1);
  bare.destroy();
});

it('forwards the opt-in on initial, replacement, prop and imperative compiles', () => {
  const owner = renderHook(
    ({ enabled, limit }) =>
      useWtEngine(rank, {
        positionBindings: enabled,
        allowUnresolvedDependencies: true,
        engineOptions: { maxCollectionRows: limit },
      }),
    { initialProps: { enabled: true, limit: 5 } },
  );
  const check = () => {
    act(() => {
      owner.result.current.engine.importState({
        version: 1,
        values: {},
        errors: {},
        rowKeys: { items: rows },
      });
    });
    expect(owner.result.current.engine.explain('items[8].rank').value).toBe(1);
    act(() => {
      owner.result.current.dispatch(move);
    });
    expect(owner.result.current.engine.explain('items[8].rank').value).toBe(0);
  };
  check();
  const prior = owner.result.current.engine;
  owner.rerender({ enabled: true, limit: 10 });
  expect(owner.result.current.engine).not.toBe(prior);
  check();
  owner.rerender({ enabled: false, limit: 10 });
  act(() => {
    owner.result.current.engine.appendItem('items');
  });
  expect(owner.result.current.engine.explain('items[0].rank').value).toBeUndefined();
  act(() => {
    owner.result.current.compile(rank, { positionBindings: true });
  });
  check();
});
