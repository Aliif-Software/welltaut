import { EngineLimit, FieldMetadataKey, PrecisionMode } from '@welltaut/core';
import Decimal from 'decimal.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { compile, extended, field, issue, rejects } from './fixtures';

const at = '/properties/x';
const precision = at + '/x-welltaut/precision';
const decimal = (options: object = {}) =>
  field(extended({ precision: { mode: PrecisionMode.Decimal, ...options } }));

function coefficient(text: string) {
  const [raw = '', exp = '0'] = text.split('e');
  const [whole = '', parts = ''] = raw.split('.');
  return { digits: BigInt(whole + parts), scale: parts.length - Number(exp) };
}

// Independent of both Core normalization and Decimal.js. Includes exponent notation.
function stepOracle(value: number, step: number) {
  const a = coefficient(String(value)),
    b = coefficient(String(step));
  const numerator = a.digits * 10n ** BigInt(Math.max(0, b.scale - a.scale));
  const divisor = b.digits * 10n ** BigInt(Math.max(0, a.scale - b.scale));
  return numerator % divisor === 0n;
}

describe('exact numeric profile', () => {
  it('preserves strict, inclusive and contradictory bounds', () => {
    for (const [keyword, pass, fail] of [
      ['minimum', [-1, -0.99], [-1.01]],
      ['maximum', [-1, -1.01], [-0.99]],
      ['exclusiveMinimum', [-0.99], [-1, -1.01]],
      ['exclusiveMaximum', [-1.01], [-1, -0.99]],
    ] as const) {
      const ordinary = compile(field({ type: 'number', [keyword]: -1 }));
      const precise = compile(decimal({ [keyword]: '-1' }));
      for (const x of pass) {
        expect(ordinary.check({ x })).toEqual([]);
        expect(precise.check({ x: String(x) })).toEqual([]);
      }
      for (const x of fail) {
        issue(ordinary.check({ x }), 'bound', keyword, at + '/' + keyword, '/x');
        issue(precise.check({ x: String(x) }), 'bound', keyword, precision + '/' + keyword, '/x');
      }
    }
    const { check } = compile(field({ type: 'integer', minimum: 2, maximum: 1 }));
    for (const x of [0, 1, 2]) expect(check({ x })[0]?.code).toBe('bound');
  });

  it('rejects unsafe numbers and preserves the actual decoded value', () => {
    for (const x of [
      Number.NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      1e-37,
      Number.MIN_VALUE,
    ]) {
      rejects(field({ type: 'number', minimum: x }), 'precision', 'minimum', at + '/minimum');
      issue(
        compile(field({ type: 'number' })).check({ x }),
        'precision',
        'type',
        at + '/type',
        '/x',
      );
    }
    const { check } = compile(field({ type: 'integer', const: 1 }));
    expect(check({ x: JSON.parse('1.00000000000000001') })).toEqual([]);
    expect(compile(field({ type: 'number', multipleOf: 1e-36 })).check({ x: 1e-36 })).toEqual([]);
    expect(compile(field({ type: 'integer' })).check({ x: Number.MAX_SAFE_INTEGER })).toEqual([]);
    const tenths = compile(field({ type: 'number', multipleOf: 0.1 }));
    for (const x of [0.3, -0.3, 0, -0]) expect(tenths.check({ x })).toEqual([]);
    for (const x of [0.31, 0.1 + 0.2])
      issue(tenths.check({ x }), 'multiple', 'multipleOf', at + '/multipleOf', '/x');
  });

  it('requires canonical Decimal strings after ordinary string checks', () => {
    const { check, coreSchema } = compile(decimal({ multipleOf: '0.5' }));
    expect(coreSchema.x).toEqual({ precision: PrecisionMode.Decimal });
    expect(check({ x: '1.5' })).toEqual([]);
    for (const x of [
      '1.0',
      '01',
      '-0',
      '1e3',
      '+1',
      ' 1',
      '0.' + '0'.repeat(EngineLimit.MaxDecimalScale) + '1',
      '9'.repeat(EngineLimit.MaxDecimalInputDigits + 1),
    ])
      issue(check({ x }), 'precision', FieldMetadataKey.Precision, precision, '/x');
    issue(check({ x: 1 }), 'type', 'type', at + '/type', '/x');
    issue(check({ x: '1.1' }), 'multiple', 'multipleOf', precision + '/multipleOf', '/x');
    issue(
      compile(decimal({ integer: true })).check({ x: '1.5' }),
      'precision',
      'integer',
      precision + '/integer',
      '/x',
    );
    expect(compile(decimal({ integer: true })).check({ x: '1' })).toEqual([]);
    const guarded = compile(
      field({
        ...extended({ precision: { mode: PrecisionMode.Decimal } }, ['null', 'string']),
        maxLength: 2,
      }),
    );
    expect(guarded.check({ x: null })).toEqual([]);
    issue(guarded.check({ x: '1.0' }), 'length', 'maxLength', at + '/maxLength', '/x');
    for (const multipleOf of ['0', '-0.2', '00.5', '1.0'])
      rejects(decimal({ multipleOf }), 'precision', 'multipleOf', precision + '/multipleOf');
  });

  it('aligns full-size coefficients at the scale boundary', () => {
    const step = '0.' + '0'.repeat(EngineLimit.MaxDecimalScale - 1) + '1';
    const high = '9'.repeat(EngineLimit.MaxDecimalInputDigits);
    const { check } = compile(decimal({ minimum: step, maximum: high, multipleOf: step }));
    for (const x of [step, high, '1', '1.000000000000000000000000000000000001'])
      expect(check({ x })).toEqual([]);
    issue(check({ x: '0' }), 'bound', 'minimum', precision + '/minimum', '/x');
    rejects(
      decimal({ minimum: '9'.repeat(EngineLimit.MaxDecimalInputDigits + 1) }),
      'precision',
      'minimum',
      precision + '/minimum',
    );
  });

  it('matches integer coefficient and independent Decimal.js arithmetic', () => {
    const Reference = Decimal.clone({
      precision: EngineLimit.MaxDecimalIntermediateDigits,
      toExpNeg: -100,
      toExpPos: 100,
    });
    fc.assert(
      fc.property(
        fc.integer({ min: -100000, max: 100000 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 0, max: 20 }),
        (coefficient, divisor, scale) => {
          const x = Number(`${coefficient}e-${scale}`);
          const step = Number(`${divisor}e-${scale}`);
          const expected = stepOracle(x, step);
          const value = new Reference(x);
          expect(value.mod(step).isZero()).toBe(expected);
          expect(
            compile(field({ type: 'number', multipleOf: step })).check({ x }).length === 0,
          ).toBe(expected);
          const text = new Reference(step).toFixed();
          const precise = compile(
            decimal({ minimum: '-25', exclusiveMaximum: '30', multipleOf: text }),
          );
          expect(precise.check({ x: value.toFixed() }).length === 0).toBe(
            value.gte(-25) && value.lt(30) && expected,
          );
        },
      ),
      { seed: 23017, numRuns: 400 },
    );
  });
});
