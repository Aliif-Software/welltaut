// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { CommandType, type EngineValue, WtEngine } from '@welltaut/core';
import { afterEach, expect, it } from 'vitest';

import { haveSchemaRegistryChanged, serializeSchemaSignature } from '../src/engine-options';
import { getEngineFieldSlice } from '../src/engine-version';
import { useWtEngine } from '../src/use-wt-engine';

afterEach(cleanup);

function shared(leaf: EngineValue[], depth = 60): EngineValue[] {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = [value, value];
  return value;
}

it('retains frozen shared branches and a stable slice for bare engines', () => {
  const engine = new WtEngine();
  engine.compile({ a: { value: shared([1]) } });
  const first = getEngineFieldSlice(engine, 'a');
  let cursor = first.value;
  for (let i = 0; i < 60; i++) {
    if (!Array.isArray(cursor)) throw new Error('Missing array');
    expect(Object.isFrozen(cursor)).toBe(true);
    expect(cursor[0] === cursor[1]).toBe(true);
    cursor = cursor[0];
  }
  expect(Object.isFrozen(cursor)).toBe(true);
  expect(getEngineFieldSlice(engine, 'a') === first).toBe(true);
  engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: [shared([2], 59), shared([1], 59)] });
  expect(getEngineFieldSlice(engine, 'a') === first).toBe(false);
  engine.destroy();
});

it('signs only distinct subtrees and preserves JSON semantics for inline schemas', () => {
  let reads = 0;
  const leaf = new Proxy([1], {
    get(target, key, receiver) {
      if (key === '0' && ++reads > 16) throw new Error('Repeated shared leaf traversal');
      return Reflect.get(target, key, receiver);
    },
  });
  const sign = (value: EngineValue) => serializeSchemaSignature({ a: { value } });
  const signature = sign(shared(leaf));
  expect(signature).not.toBeNull();
  expect(reads).toBe(1);
  expect(signature?.length).toBeLessThan(4096);
  expect(signature === sign(shared([1]))).toBe(true);
  expect(signature === sign(shared([2]))).toBe(false);
  expect(sign(shared([1], 1))).toBe(sign([[1], [1]]));
  expect(sign([1])).not.toBe(sign([[1]]));
  const cycle: EngineValue[] = [];
  cycle.push(cycle);
  expect(sign(cycle)).toBeNull();
  const registry = (x: number) => ({ row: { version: '1', fields: { a: { type: 'custom', value: shared([x]) } } } });
  expect(haveSchemaRegistryChanged(registry(1), registry(1))).toBe(false);
  expect(haveSchemaRegistryChanged(registry(1), registry(2))).toBe(true);
});

it('keeps edits through equivalent inline graphs and recompiles when a leaf changes', () => {
  const { result, rerender } = renderHook(
    (x: number) => useWtEngine({ a: { value: shared([x]) }, note: { value: 0 } }),
    { initialProps: 1 },
  );
  const revision = result.current.engine.getCompileRevision();
  act(() => {
    result.current.dispatch({ type: CommandType.SetValue, path: 'note', payload: 9 });
  });
  rerender(1);
  expect(result.current.engine.getCompileRevision()).toBe(revision);
  expect(result.current.getValue('note')).toBe(9);
  rerender(2);
  expect(result.current.engine.getCompileRevision()).toBeGreaterThan(revision);
});

it('handles a deep chain without recursion in signatures or bare field reads', () => {
  let value: EngineValue = 0;
  for (let i = 0; i < 12000; i++) value = [value];
  const schema = { a: { value } };
  expect(serializeSchemaSignature(schema)).not.toBeNull();
  const engine = new WtEngine();
  engine.compile(schema);
  const first = getEngineFieldSlice(engine, 'a');
  expect(getEngineFieldSlice(engine, 'a') === first).toBe(true);
  engine.destroy();
});
