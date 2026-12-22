import { describe, expect, it } from 'vitest';

import { CommandType, type EngineValue, PrecisionMode, WtEngine, WtValidation } from '../src';
import { sameBuiltinValue } from '../src/core/builtins';
import { DecimalArithmetic } from '../src/precision/big-decimal';
import { overrideDecimalShape } from '../src/precision/decimal-value';

function shared(leaf: EngineValue[], depth = 60): EngineValue[] {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = [value, value];
  return value;
}

// Stop a regression at the leaf before a traversal can expand all 2^60 paths.
function countedLeaf(value: EngineValue) {
  let reads = 0;
  const leaf = new Proxy([value], {
    get(target, key, receiver) {
      if (key === '0' && ++reads > 16) throw new Error('Repeated shared leaf traversal');
      return Reflect.get(target, key, receiver);
    },
  });
  return { leaf, reads: () => reads };
}

describe('shared array work bounds', () => {
  it('reuses decimal overrides with the same prior context', () => {
    const { leaf, reads } = countedLeaf('3.5');
    const shape = overrideDecimalShape(shared(leaf), shared([null]), undefined, new DecimalArithmetic());
    expect(reads()).toBe(1);
    let cursor = shape;
    for (let i = 0; i < 60; i++) {
      if (!Array.isArray(cursor)) throw new Error('Missing decimal shape');
      expect(cursor[0] === cursor[1]).toBe(true);
      cursor = cursor[0];
    }
    expect(cursor).toEqual([true]);
  });

  it('keeps distinct prior values and prior decimal shapes separate', () => {
    const item = ['10'];
    const value = [item, item];
    const prior = ['text'];
    expect(overrideDecimalShape(value, [[null], prior], undefined, new DecimalArithmetic())).toEqual([[true], null]);
    expect(overrideDecimalShape(value, [prior, prior], [null, [true]], undefined)).toEqual([null, [true]]);
  });

  it('bounds validation on initialization, edits, and field overrides', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: shared([1]), validations: [{ rule: 'LEN(value) == 2', message: 'Expected a pair' }] },
    });
    const validation = new WtValidation(engine);
    expect(validation.validateField('a').valid).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: shared([2]) });
    expect(validation.validateField('a').valid).toBe(true);
    expect(validation.validateFieldValue('a', shared([3])).valid).toBe(true);
    validation.destroy();
    engine.destroy();
  });

  it('compares each pair once and still detects differently shared mismatches', () => {
    const { leaf, reads } = countedLeaf(1);
    expect(sameBuiltinValue(shared(leaf), shared([1]))).toBe(true);
    expect(reads()).toBe(1);
    expect(sameBuiltinValue([leaf, leaf], [[2], [1]])).toBe(false);
  });

  it.each([PrecisionMode.Standard, PrecisionMode.Decimal])('bounds CONTAINS in %s mode', (defaultPrecision) => {
    const engine = new WtEngine({ defaultPrecision });
    engine.compile({
      haystack: { value: [shared([1])] },
      needle: { value: shared([1]) },
      found: { rule: 'CONTAINS(haystack, needle)' },
    });
    expect(engine.exportState().values.found).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'needle', payload: shared([2]) });
    expect(engine.exportState().values.found).toBe(false);
    engine.destroy();
  });
});
