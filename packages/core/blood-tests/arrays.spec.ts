import { expect, it, vi } from 'vitest';

import { WtEngine, CommandType, PrecisionMode, ErrorCode, type EngineValue } from '../src';

function repeated(value: EngineValue, levels: number): EngineValue[] {
  let current = [value];
  for (let i = 0; i < levels; i++) current = [current, current];
  return current;
}

it('matches and rejects shared rows under Decimal CONTAINS', () => {
  // The exact comparison count is checked inside core/array_tests.blood.
  const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
  try {
    const candidate = Array.from({ length: 64 }, () => 1);
    const needle = [...candidate];
    needle[63] = 2;
    engine.compile({
      haystack: { value: Array.from({ length: 128 }, () => [candidate]) },
      needle: { value: [needle] },
      found: { rule: 'CONTAINS(haystack, needle)' },
    });
    expect(engine.exportState().values.found).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: 'needle', payload: [candidate] });
    expect(engine.exportState().values.found).toBe(true);
  } finally {
    engine.destroy();
  }
});

it('preserves shared values through import, indexing and a deep snapshot', () => {
  const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
  try {
    const value = repeated(1, 52);
    let deep: EngineValue[] = [value];
    for (let i = 0; i < 10_000; i++) deep = [deep];
    engine.compile({ a: { value }, b: { value: deep }, first: { rule: 'a[0]' }, count: { rule: 'COUNT(b)' } });
    const saved = engine.exportState();
    engine.dispatch({ type: CommandType.SetValue, path: 'b', payload: [1] });
    engine.importState(saved);
    const result = engine.exportState();
    expect(result.values.count).toBe(String(2 ** 52));
    const first = result.values.first as EngineValue[];
    expect(first[0] === first[1]).toBe(true);
    let cursor = result.values.b as EngineValue[];
    for (let i = 0; i < 10_001; i++) cursor = cursor[0] as EngineValue[];
    expect(cursor.length).toBe(2);
    expect(cursor[0] === cursor[1]).toBe(true);
  } finally {
    engine.destroy();
  }
});

it('rejects getter, cyclic and sparse arrays on import without accessing user code', () => {
  const engine = new WtEngine();
  try {
    engine.compile({ a: { value: [1] } });
    const saved = engine.exportState();
    const get = vi.fn(() => 1);
    const getter = Object.defineProperty([], 0, { get, enumerable: true });
    const cycle: EngineValue[] = [];
    cycle.push(cycle);
    const sparse: EngineValue[] = [];
    sparse.length = 10;
    for (const a of [cycle, getter, sparse]) {
      expect(() => engine.importState({ ...saved, values: { a } })).toThrow(
        expect.objectContaining({ code: ErrorCode.InvalidCommand }),
      );
      expect(engine.exportState().values.a).toEqual([1]);
    }
    expect(get).not.toHaveBeenCalled();
  } finally {
    engine.destroy();
  }
});

it('separates null multiplicity from the exact term budget and uses the same leaf count in Standard mode', () => {
  const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
  try {
    engine.compile({
      x: { value: [repeated(null, 512), 2] },
      total: { rule: 'SUM(x)' },
      n: { rule: 'COUNT(x)' },
      standardCount: { precision: PrecisionMode.Standard, rule: 'COUNT(x)' },
    });
    const { total, n, standardCount } = engine.exportState().values;
    expect([total, n, standardCount]).toEqual(['2', '1', 1]);
  } finally {
    engine.destroy();
  }
});

it('transports only indexed array entries for direct edits, previews, defaults and row creation', () => {
  const engine = new WtEngine();
  const toJSON = vi.fn(() => ['replaced']);
  const leaf = Object.assign([1, 2], { toJSON });
  const payload = Object.assign([leaf, leaf], { toJSON });
  const expected = [
    [1, 2],
    [1, 2],
  ];
  try {
    engine.compile({
      value: { value: [] },
      initial: { value: payload },
      items: { collection: { itemSchema: { data: { value: [] } } } },
    });
    const set = { type: CommandType.SetValue, path: 'value', payload } as const;
    expect(engine.preview([set]).changes.value).toEqual(expected);
    expect(engine.exportState().values.value).toEqual([]);
    engine.dispatch(set);
    engine.appendItem('items', { data: payload });
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'value', payload: { value: [leaf] } });
    expect(engine.getSchema().value?.value).toEqual([[1, 2]]);
    const state = engine.exportState();
    expect(state.values.initial).toEqual(expected);
    expect(state.values['items[0].data']).toEqual(expected);
    expect(toJSON).not.toHaveBeenCalled();
  } finally {
    engine.destroy();
  }
});
