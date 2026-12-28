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
    for (const a of [cycle, getter, new Array(10)]) {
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

it('separates null multiplicity from the exact term budget and uses shallow Standard counts', () => {
  const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
  try {
    engine.compile({
      x: { value: [repeated(null, 512), 2] },
      total: { rule: 'SUM(x)' },
      n: { rule: 'COUNT(x)' },
      shallow: { precision: PrecisionMode.Standard, rule: 'COUNT(x)' },
    });
    const { total, n, shallow } = engine.exportState().values;
    expect([total, n, shallow]).toEqual(['2', '1', 2]);
  } finally {
    engine.destroy();
  }
});
