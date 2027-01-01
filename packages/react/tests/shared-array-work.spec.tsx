// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { CommandType, type EngineValue, WtEngine } from '@welltaut/core';
import { afterEach, expect, it } from 'vitest';

import { haveSchemaRegistryChanged, MAX_SIGNATURE_DEPTH, serializeSchemaSignature } from '../src/engine-options';
import { getEngineFieldSlice } from '../src/engine-version';
import { formatDisplayValue } from '../src/ui/format-display-value';
import { WtComputedField } from '../src/ui/wt-computed-field';
import { WtInputField } from '../src/ui/wt-input-field';
import { decodeOptionValue, encodeOptionValue, hasOptionStringCollision } from '../src/ui/wt-option-encoding';
import { WtTextareaField } from '../src/ui/wt-textarea-field';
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

it('formats shared and cyclic arrays with bounded output across React fields', () => {
  expect(formatDisplayValue(['a', 'b'])).toBe('a,b');
  expect(formatDisplayValue(null)).toBe('');
  const cyclic: unknown[] = ['x'];
  cyclic.push(cyclic);
  expect(formatDisplayValue(cyclic)).toBe('x,[Circular]');

  const large = shared([1]);
  const formatted = formatDisplayValue(large);
  expect(formatted.endsWith('...')).toBe(true);
  expect(formatted.length).toBeLessThanOrEqual(259);

  const { container } = render(
    <>
      <WtInputField
        id="in"
        errorId="in-err"
        required={false}
        hasError={false}
        error={undefined}
        type="text"
        value={large}
        rawDraft={null}
        onRawDraftChange={() => {}}
        showIncompleteDraftError={false}
        onValueChange={() => {}}
        onInteract={() => {}}
        rest={{}}
      />
      <WtTextareaField
        id="ta"
        errorId="ta-err"
        required={false}
        hasError={false}
        error={undefined}
        value={large}
        disabled={false}
        readOnly={false}
        onValueChange={() => {}}
        onInteract={() => {}}
      />
      <WtComputedField
        id="co"
        errorId="co-err"
        path="co"
        required={false}
        hasError={false}
        error={undefined}
        value={large}
      />
    </>,
  );
  expect(container.querySelector('input')?.value).toBe(formatted);
  expect(container.querySelector('textarea')?.value).toBe(formatted);
  expect(container.querySelector('output')?.textContent).toBe(formatted);
});

it('handles surrogate pairs, NaN limits, null-prototype objects, cyclic toJSON, sparse arrays, and option encoding safely', () => {
  expect(formatDisplayValue(['a', '😀'], 3)).toBe('a,...');
  expect(formatDisplayValue(['a', 'b'], Number.NaN)).toBe('a,b');
  expect(formatDisplayValue(Object.create(null))).toBe('[Object]');

  const cyclicJson: Record<string, unknown> = {};
  cyclicJson.toJSON = () => ({ self: cyclicJson });
  expect(serializeSchemaSignature({ a: { value: cyclicJson as unknown as EngineValue } })).toBeNull();

  const hugeSparse: number[] = [];
  hugeSparse.length = 50_000;
  hugeSparse[0] = 1;
  const sparseSignature = serializeSchemaSignature({ a: { value: hugeSparse } });
  expect(sparseSignature).not.toBeNull();
  expect(sparseSignature?.length).toBeLessThan(256);
  hugeSparse[49_999] = 2;
  expect(serializeSchemaSignature({ a: { value: hugeSparse } })).not.toBe(sparseSignature);

  const options = [{ label: 'One', value: '1' }];
  expect(encodeOptionValue(['1'], hasOptionStringCollision(options))).not.toBe('1');
  const sharedOpt = { label: 'Shared', value: shared([1]) };
  expect(hasOptionStringCollision([sharedOpt, { label: 'Other', value: 'x' }])).toBe(true);
  expect(decodeOptionValue(encodeOptionValue(sharedOpt.value, true), [sharedOpt], true)).toBe(sharedOpt.value);

  const throwingFn = () => {};
  throwingFn.toString = () => {
    throw new Error('fn toString boom');
  };
  expect(formatDisplayValue(throwingFn)).toBe('[Object]');

  const arrOpts = [
    { label: 'NumArr', value: [1] },
    { label: 'StrArr', value: ['1'] },
    { label: 'Pair', value: ['a', 'b'] },
    { label: 'Comma', value: ['a,b'] },
    { label: 'Nested', value: [['a']] },
    { label: 'Single', value: ['a'] },
    { label: 'Null', value: [null] },
    { label: 'Empty', value: [''] },
    { label: 'LongA', value: ['a'.repeat(260)] },
    { label: 'LongB', value: [`${'a'.repeat(259)}b`] },
  ];
  const encodedSet = new Set(arrOpts.map((opt) => encodeOptionValue(opt.value, true)));
  expect(encodedSet.size).toBe(arrOpts.length);
  expect(encodeOptionValue('array:1', true)).not.toBe(encodeOptionValue(['1'], true));

  expect(serializeSchemaSignature({ a: { value: Number.NaN } })).not.toBe(
    serializeSchemaSignature({ a: { value: null } }),
  );
  expect(serializeSchemaSignature({ a: { value: Number.POSITIVE_INFINITY } })).not.toBe(
    serializeSchemaSignature({ a: { value: Number.NEGATIVE_INFINITY } }),
  );
  expect(serializeSchemaSignature({ a: { value: 0 } })).not.toBe(serializeSchemaSignature({ a: { value: -0 } }));
  const factory = (): Record<string, unknown> => ({ x: { toJSON: () => factory() } });
  expect(serializeSchemaSignature({ a: { value: factory() as unknown as EngineValue } })).toBeNull();
});

it('keeps large inline schemas stable across edits and detects changes at the last index', () => {
  let renders = 0;
  const { result, rerender } = renderHook(
    (last: number) => {
      if (++renders > 10) throw new Error('Repeated recompilation');
      const list = Array.from({ length: 10_001 }, () => 1);
      list[10_000] = last;
      return useWtEngine({ list: { value: list }, note: { value: 'initial' } });
    },
    { initialProps: 1 },
  );
  const revision = result.current.engine.getCompileRevision();
  act(() => result.current.setValue('note', 'edited'));
  rerender(1);
  expect(result.current.getValue('note')).toBe('edited');
  expect(result.current.engine.getCompileRevision()).toBe(revision);
  rerender(2);
  expect(result.current.engine.getCompileRevision()).toBeGreaterThan(revision);
  expect(serializeSchemaSignature({ list: { value: Array.from({ length: 100_001 }, () => 1) } })).not.toBeNull();
});

it('round-trips array options that differ beyond the old display and step limits', () => {
  const prefix = Array.from({ length: 2048 }, () => 0);
  const first = [...prefix, 1];
  const second = [...prefix, 2];
  const options = [
    { label: 'A', value: first },
    { label: 'B', value: second },
  ];
  expect(decodeOptionValue(encodeOptionValue(second, true), options, true)).toBe(second);
  expect(encodeOptionValue([[1], [1]], true)).toBe(encodeOptionValue(shared([1], 1), true));
  const sparse: number[] = [];
  sparse.length = 1_000_000;
  expect(encodeOptionValue(sparse, true).length).toBeLessThan(64);
});

it('distinguishes option cycles that return to different ancestors', () => {
  const a: EngineValue[] = [];
  const child = [a];
  a.push(child, [child]);
  const b: EngineValue[] = [];
  const middle: EngineValue[] = [];
  middle.push([middle]);
  b.push([b], middle);
  expect(encodeOptionValue(a, true)).not.toBe(encodeOptionValue(b, true));
  expect(encodeOptionValue(a, true)).toBe(encodeOptionValue(structuredClone(a), true));
});

it.each([false, true])('bounds proxy factories with a data descriptor (matching value: %s)', (matching) => {
  let reads = 0;
  const stop = MAX_SIGNATURE_DEPTH + 10;
  const factory = (): object =>
    new Proxy(
      { child: null as object | null },
      {
        get(target, key, receiver) {
          if (key !== 'child') return Reflect.get(target, key, receiver);
          if (++reads >= stop) throw new Error('Proxy read limit exceeded');
          const child = factory();
          if (matching) target.child = child;
          return child;
        },
      },
    );
  expect(serializeSchemaSignature({ version: '1', fields: {}, metadata: { root: factory() } })).toBeNull();
  expect(reads).toBeLessThan(stop);
});

it('uses the actual array entries even when a custom toJSON hides edits', () => {
  const { result, rerender } = renderHook(
    (n: number) =>
      useWtEngine({
        a: { value: Object.assign([n], { toJSON: () => [] }) },
        sum: { rule: 'SUM(a)' },
      }),
    { initialProps: 1 },
  );
  expect(result.current.getValue('sum')).toBe(1);
  rerender(2);
  expect(result.current.getValue('sum')).toBe(2);
});

it('distinguishes function and symbol array entries from null in metadata', () => {
  const sign = (item: unknown) => serializeSchemaSignature({ version: '1', fields: {}, metadata: { list: [item] } });
  const signatures = [null, undefined, () => {}, Symbol('item')].map(sign);
  expect(new Set(signatures).size).toBe(signatures.length);
});

it('tracks non-enumerable indices and ignores named array annotations', () => {
  function values(x: number, note: string) {
    const list = Object.assign([x], { note });
    Object.defineProperty(list, '0', { enumerable: false });
    return list;
  }
  const { result, rerender } = renderHook(
    ({ x, note }) => useWtEngine({ list: { value: values(x, note) }, note: { value: 'initial' } }),
    { initialProps: { x: 1, note: 'a' } },
  );
  act(() => result.current.setValue('note', 'edited'));
  rerender({ x: 1, note: 'b' });
  expect(result.current.getValue('note')).toBe('edited');
  rerender({ x: 2, note: 'b' });
  expect(result.current.getValue('list')).toEqual([2]);
  expect(encodeOptionValue(values(1, 'a'), true)).toBe(encodeOptionValue([1], true));
  expect(encodeOptionValue(values(1, 'a'), true)).not.toBe(encodeOptionValue(values(2, 'a'), true));
});

it('keeps edits for equivalent deep inline values and detects changed leaves', () => {
  let renders = 0;
  const { result, rerender } = renderHook(
    (leaf: number) => {
      if (++renders > 8) throw new Error('Repeated recompilation');
      let nested: EngineValue = leaf;
      for (let i = 0; i < MAX_SIGNATURE_DEPTH; i++) nested = [nested];
      return useWtEngine({ nested: { value: nested }, note: { value: 'initial' } });
    },
    { initialProps: 1 },
  );
  act(() => result.current.setValue('note', 'edited'));
  rerender(1);
  expect(result.current.getValue('note')).toBe('edited');
  expect(result.current.engine.getCompileRevision()).toBe(1);
  rerender(2);
  expect(result.current.engine.getCompileRevision()).toBe(2);
}, 20_000);

it('distinguishes bigint metadata and falls back to data when toJSON throws', () => {
  let renders = 0;
  const { result, rerender } = renderHook(
    (stamp: bigint) => {
      if (++renders > 8) throw new Error('Repeated recompilation');
      return useWtEngine({
        version: '1',
        fields: { note: { type: 'text', value: 'initial' } },
        metadata: {
          stamp,
          other: {
            toJSON() {
              throw new Error('unsupported');
            },
          },
        },
      });
    },
    { initialProps: 1n },
  );
  act(() => result.current.setValue('note', 'edited'));
  rerender(1n);
  expect(result.current.getValue('note')).toBe('edited');
  rerender(2n);
  expect(result.current.engine.getCompileRevision()).toBe(2);
  const sign = (stamp: unknown) => serializeSchemaSignature({ version: '1', fields: {}, metadata: { stamp } });
  expect(new Set([1, '1', 1n, 2n].map(sign)).size).toBe(4);
});

it('compares cyclic metadata and rejects unreadable inline registries explicitly', () => {
  function registry(value: number) {
    const metadata: Record<string, unknown> = { value };
    metadata.self = metadata;
    return { row: { version: '1', fields: {}, metadata } };
  }
  expect(haveSchemaRegistryChanged(registry(1), registry(1))).toBe(false);
  expect(haveSchemaRegistryChanged(registry(1), registry(2))).toBe(true);
  const unreadable = registry(1);
  Object.defineProperty(unreadable.row.metadata, 'value', {
    get() {
      throw new Error('unreadable');
    },
  });
  expect(() => haveSchemaRegistryChanged(registry(1), unreadable)).toThrow(/Cannot safely compare/);
});

it('observes Date changes alongside cyclic metadata without recompiling equal timestamps', () => {
  const { result, rerender } = renderHook(
    (time: number) => {
      const metadata: Record<string, unknown> = { stamp: new Date(time) };
      metadata.self = metadata;
      return useWtEngine({ version: '1', fields: { note: { type: 'text', value: 'initial' } }, metadata });
    },
    { initialProps: 1000 },
  );
  act(() => result.current.setValue('note', 'edited'));
  rerender(1000);
  expect(result.current.getValue('note')).toBe('edited');
  rerender(2000);
  expect(result.current.engine.getCompileRevision()).toBe(2);
  expect(result.current.uiSchema?.metadata?.stamp).toEqual(new Date(2000));
});

it('rejects indistinguishable signed zero options even after a typed option', () => {
  expect(() =>
    hasOptionStringCollision([
      { label: 'text', value: '0' },
      { label: 'zero', value: 0 },
      { label: 'negative', value: -0 },
    ]),
  ).toThrow(/duplicate zero/);
});
