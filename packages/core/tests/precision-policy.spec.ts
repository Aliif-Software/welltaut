import { describe, it, expect, vi } from 'vitest';

import { ErrorCode } from '../src/constants';
import { ArityKind, FunctionName, PrecisionMode, type ValueNode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { Evaluator } from '../src/parser/evaluator';
import { Parser } from '../src/parser/parser';
import { PrecisionPolicy, type DecimalOptions } from '../src/precision';

describe('PrecisionPolicy', () => {
  it('should enforce precision without promotion', () => {
    const policy = new PrecisionPolicy(false);
    expect(policy.getResultPrecision(PrecisionMode.Standard, PrecisionMode.Standard)).toBe(
      PrecisionMode.Standard,
    );
    expect(policy.getResultPrecision(PrecisionMode.Standard, PrecisionMode.Decimal)).toBeNull();
  });

  it('should promote precision when enabled', () => {
    const policy = new PrecisionPolicy(true);
    expect(policy.getResultPrecision(PrecisionMode.Standard, PrecisionMode.Decimal)).toBe(
      PrecisionMode.Decimal,
    );
    expect(policy.getResultPrecision(PrecisionMode.Decimal, PrecisionMode.Standard)).toBe(
      PrecisionMode.Decimal,
    );
    expect(policy.getDefaultPrecision()).toBe(PrecisionMode.Standard);
  });

  it('allows assignment to a higher precision only under promotion', () => {
    for (const enabled of [false, true]) {
      const policy = new PrecisionPolicy(enabled);
      expect(policy.validateAssignment(PrecisionMode.Decimal, PrecisionMode.Standard)).toBe(
        enabled,
      );
      expect(policy.validateAssignment(PrecisionMode.Standard, PrecisionMode.Decimal)).toBe(false);
      expect(policy.validateAssignment(PrecisionMode.Decimal, PrecisionMode.Decimal)).toBe(true);
    }
  });

  it.each([
    ['stdA + decC', '3.5'],
    ['(stdA + stdB) + decC', '5.5'],
    ['decC - (stdA * stdB)', '0.5'],
    ['(-stdA) + decC', '1.5'],
    ['(flag ? stdA : stdB) + decC', '3.5'],
    ['(flag ? stdA : 1 / 0) + decC', '3.5'],
    ['(flag ? 1 : stdB) + decC', '3.5'],
    ['(flag ? stdA : decC) + stdB', '3'],
    ['(stdA / 2) + decC', '3'],
    ['row.cost + amounts[0]', '3.5'],
    ['IF(flag, stdA, stdB) + decC', '3.5'],
    ['IF(flag, 1, stdB) + decC', '3.5'],
    ['COALESCE(stdA, 0) + decC', '3.5'],
    ['ABS(stdA) + decC', '3.5'],
    ['ROUND(stdA, 2) + decC', '3.5'],
    ['FLOOR(stdA) + decC', '3.5'],
    ['CEIL(stdA) + decC', '3.5'],
    ['MIN(stdB, stdA) + decC', '3.5'],
    ['MAX(stdA, stdB) + decC', '4.5'],
    ['SUM(stdA, stdB) + decC', '5.5'],
    ['SUM(stdA, decC)', '3.5'],
    ['AVG(stdA, decC)', '1.75'],
    ['MOD(decC, stdB)', '0.5'],
    ['POWER(decC, stdB)', '6.25'],
    ['IF(flag, decC, stdA)', '2.5'],
    ['flag ? decC : stdA', '2.5'],
    ['AVG(stdA, stdB) + decC', '4'],
    ['MOD(stdA, stdB) + decC', '3.5'],
    ['POWER(stdA, stdB) + decC', '3.5'],
    ['SQRT(stdA) + decC', '3.5'],
    ['SUM_IF(amounts, true) + stdA', '3.5'],
    ['SUM_IF(amounts, true, $item * 2) + stdA', '6'],
    ['SUM_IF(amounts, true, stdB) + decC', '4.5'],
    ['SUM_IF(amounts, true, $item + stdA)', '3.5'],
    ['SUM_IF(amounts, $item > stdA)', '2.5'],
    ['TO_NUMBER(decC) + decC', '5'],
    ["DECIMAL('2.5') + stdA", '3.5'],
  ])('checks nested precisions in %s with and without promotion', (expression, expected) => {
    const values: Record<string, ValueNode> = {
      flag: { kind: 'value', value: true },
      stdA: { kind: 'value', value: 1 },
      stdB: { kind: 'value', value: 2 },
      decC: { kind: 'value', value: '2.5', decimal: true },
      'row.cost': { kind: 'value', value: 1 },
      amounts: { kind: 'value', value: ['2.5'], decimal: [true] },
    };
    const parsed = new Parser().parse(expression);
    if (!parsed.ok) throw new Error(parsed.error.message);
    const policy = new PrecisionPolicy(false);
    const evaluator = new Evaluator(
      FunctionRegistry.createWithBuiltins(),
      {
        policy,
        getPrecision: (path) => {
          if (path === 'decC' || path === 'amounts' || path === 'amounts[0]')
            return PrecisionMode.Decimal;
          if (path === 'stdA' || path === 'stdB' || path === 'row.cost')
            return PrecisionMode.Standard;
          return undefined;
        },
      },
      undefined,
      {},
    );
    expect(evaluator.evaluate(parsed.node, values)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.EvalTypeMismatch, message: expect.stringContaining('Cannot mix') },
    });
    policy.promotionEnabled = true;
    expect(evaluator.evaluate(parsed.node, values)).toEqual({
      ok: true,
      value: expected,
      decimal: true,
    });
  });

  it.each([
    { arithmetic: PrecisionMode.Standard, expected: 5 },
    { arithmetic: PrecisionMode.Decimal, expected: '5' },
  ])(
    'binds iterator precision in $arithmetic predicates and projections',
    ({ arithmetic, expected }) => {
      const exact = arithmetic === PrecisionMode.Decimal;
      const getPrecision = vi.fn((path: string) =>
        path === 'amounts' || path === 'fee' ? PrecisionMode.Decimal : PrecisionMode.Standard,
      );
      const policy = new PrecisionPolicy(false);
      const evaluator = new Evaluator(
        FunctionRegistry.createWithBuiltins(),
        { policy, getPrecision },
        undefined,
        exact ? {} : undefined,
      );
      const values: Record<string, ValueNode> = {
        amounts: exact
          ? { kind: 'value', value: ['3'], decimal: [true] }
          : { kind: 'value', value: [3] },
        fee: exact ? { kind: 'value', value: '2', decimal: true } : { kind: 'value', value: 2 },
        units: { kind: 'value', value: [1] },
        count: { kind: 'value', value: 1 },
      };
      const evaluate = (expression: string) => {
        const parsed = new Parser().parse(expression);
        if (!parsed.ok) throw new Error(parsed.error.message);
        return evaluator.evaluate(parsed.node, values);
      };
      expect(evaluate('SUM_IF(amounts, true, SUM($item, fee))')).toMatchObject({
        ok: true,
        value: expected,
      });
      expect(evaluate('COUNT_IF(amounts, $item == fee)')).toMatchObject({
        ok: true,
        value: exact ? '0' : 0,
      });
      expect(
        evaluate(
          'SUM_IF(amounts, $item > fee && ANY(units, $item == count), IF(true, $item + fee, 1 / 0))',
        ),
      ).toMatchObject({ ok: true, value: expected });
      expect(getPrecision).not.toHaveBeenCalledWith('$item');
      policy.promotionEnabled = true;
      getPrecision.mockClear();
      expect(evaluate('SUM_IF(amounts, $item > count, $item + fee)')).toMatchObject({
        ok: true,
        value: expected,
      });
      expect(getPrecision).not.toHaveBeenCalled();
    },
  );

  it('ignores predicates and rounding options when inferring built-in result precision', () => {
    const evaluator = new Evaluator(
      FunctionRegistry.createWithBuiltins(),
      {
        policy: new PrecisionPolicy(false),
        getPrecision: (path) =>
          path === 'amount' ? PrecisionMode.Decimal : PrecisionMode.Standard,
      },
      undefined,
      {},
    );
    const parsed = new Parser().parse('IF(flag, ROUND(amount, digits), amount) + amount');
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(
      evaluator.evaluate(parsed.node, {
        flag: { kind: 'value', value: true },
        amount: { kind: 'value', value: '2.5', decimal: true },
        digits: { kind: 'value', value: 1 },
      }),
    ).toMatchObject({ ok: true, value: '5' });
  });

  it('does not infer built-in precision for a custom function sharing its name', () => {
    const registry = new FunctionRegistry();
    registry.registerFunction(FunctionName.Abs, { kind: ArityKind.Exact, count: 1 }, () => 2);
    const evaluator = new Evaluator(registry, {
      policy: new PrecisionPolicy(false),
      getPrecision: (path) => (path === 'a' ? PrecisionMode.Standard : PrecisionMode.Decimal),
    });
    const parsed = new Parser().parse('ABS(a) + b');
    if (!parsed.ok) throw new Error(parsed.error.message);
    expect(
      evaluator.evaluate(parsed.node, {
        a: { kind: 'value', value: 1 },
        b: { kind: 'value', value: 3 },
      }),
    ).toEqual({ ok: true, value: 5 });
  });

  it('skips precision lookups only for the built-in promoting policy', () => {
    const getPrecision = vi.fn((path: string) =>
      path === 'a' ? PrecisionMode.Standard : PrecisionMode.Decimal,
    );
    const parsed = new Parser().parse('(a + 1) * b');
    if (!parsed.ok) throw new Error(parsed.error.message);
    const values = { a: { kind: 'value', value: 1 }, b: { kind: 'value', value: 3 } } as const;
    const registry = FunctionRegistry.createWithBuiltins();
    const enabled = new Evaluator(registry, { policy: new PrecisionPolicy(true), getPrecision });
    expect(enabled.evaluate(parsed.node, values)).toEqual({ ok: true, value: 6 });
    expect(getPrecision).not.toHaveBeenCalled();
    const custom = new Evaluator(registry, {
      policy: {
        promotionEnabled: true,
        getResultPrecision: () => null,
        validateAssignment: () => false,
      },
      getPrecision,
    });
    expect(custom.evaluate(parsed.node, values)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.EvalTypeMismatch },
    });
  });

  it('resolves precision again for a reused AST when the owner changes', () => {
    let precision: PrecisionMode = PrecisionMode.Standard;
    const evaluator = new Evaluator(FunctionRegistry.createWithBuiltins(), {
      policy: new PrecisionPolicy(false),
      getPrecision: (path) => (path === 'a' ? precision : PrecisionMode.Standard),
    });
    const parsed = new Parser().parse('(a + 1) * b');
    if (!parsed.ok) throw new Error(parsed.error.message);
    const values = { a: { kind: 'value', value: 1 }, b: { kind: 'value', value: 3 } } as const;
    expect(evaluator.evaluate(parsed.node, values)).toEqual({ ok: true, value: 6 });
    precision = PrecisionMode.Decimal;
    expect(evaluator.evaluate(parsed.node, values)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.EvalTypeMismatch },
    });
  });
});

describe('Evaluator arithmetic', () => {
  const parser = new Parser();
  const registry = FunctionRegistry.createWithBuiltins();
  const decimal = new Evaluator(registry, undefined, undefined, {});
  function evaluate(
    expression: string,
    context: Record<string, ValueNode> = {},
    evaluator = decimal,
  ) {
    const parsed = parser.parse(expression);
    if (!parsed.ok) throw new Error(parsed.error.message);
    return evaluator.evaluate(parsed.node, context);
  }

  it('uses IEEE-754 by default and exact decimal strings with options', () => {
    expect(evaluate('0.1 + 0.2', {}, new Evaluator(registry))).toEqual({
      ok: true,
      value: 0.30000000000000004,
    });
    const options: DecimalOptions = { divisionScale: 3 };
    expect(evaluate('1 / 3', {}, new Evaluator(registry, undefined, undefined, options))).toEqual({
      ok: true,
      value: '0.333',
      decimal: true,
    });
  });

  it.each([
    ['0.1 + 0.2', '0.3'],
    ['1.1 * 3', '3.3'],
    ['100000000 + 250000000.25', '350000000.25'],
    ['1e8 * 0.025', '2500000'],
    ['1e-7 + 0', '0.0000001'],
    ['SUM(900000000, 0.1, 0.2)', '900000000.3'],
    ['SUM(100000000' + ', 0.01'.repeat(100) + ')', '100000001'],
    ['AVG(0.1, 0.2)', '0.15'],
    ['ROUND(1.2345678, 2)', '1.23'],
    ['ROUND(1.2345678, 8)', '1.2345678'],
    ['ROUND(1.12345678, 8)', '1.12345678'],
    ['ROUND(1.2345675, 6)', '1.234568'],
    ['ROUND(-1.2345675, 6)', '-1.234568'],
    ['ROUND(1.005, 2)', '1.01'],
    ['ROUND(-1.005, 2)', '-1.01'],
    ['ROUND(35.855, 2)', '35.86'],
    ['ROUND(125, -1)', '130'],
    ['ROUND(5, -2)', '0'],
    ['ROUND(50, -3)', '0'],
    ['ROUND(9e-7, 2)', '0'],
    ['ROUND(5e-8, 6)', '0'],
    ['ROUND(5e-7, 6)', '0.000001'],
    ['ROUND(-5e-7, 6)', '-0.000001'],
    ['ROUND(0.00000049, 6)', '0'],
    ['ROUND(-0.00000049, 6)', '0'],
    ['ROUND(2.5, 0)', '3'],
    ['ROUND(-2.5, 0)', '-3'],
    ['ROUND(-1.5, 0)', '-2'],
    ['1000000000 + 0', '1000000000'],
    ['-1000000000 + 0', '-1000000000'],
    ['1000000000 * 1000000000', '1000000000000000000'],
    ['1000000000 / 0.000001', '1000000000000000'],
  ])('evaluates %s exactly', (expression, value) => {
    expect(evaluate(expression)).toEqual({ ok: true, value, decimal: true });
  });

  it('uses exact SUM_IF predicates and projections and reports invalid operands', () => {
    const values: ValueNode = {
      kind: 'value',
      value: ['0.1', '0.2', '-1'],
      decimal: [true, true, true],
    };
    expect(evaluate('SUM_IF(values, $item > 0)', { values })).toEqual({
      ok: true,
      value: '0.3',
      decimal: true,
    });
    expect(evaluate('SUM_IF(values, $item > 0, $item * 2)', { values })).toEqual({
      ok: true,
      value: '0.6',
      decimal: true,
    });
    expect(
      evaluate('SUM_IF(items, $item > 0)', { items: { kind: 'value', value: 5 } }),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: expect.stringContaining('expected array'),
      },
    });
    expect(
      evaluate('SUM_IF(items, $item)', { items: { kind: 'value', value: [1] } }),
    ).toMatchObject({
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: expect.stringContaining('expected boolean'),
      },
    });
  });

  it('enforces configured input and intermediate digit bounds', () => {
    const bounded = new Evaluator(registry, undefined, undefined, {
      maxInputDigits: 9,
      maxIntermediateDigits: 9,
    });
    for (const expression of [
      '1000000001 + 0',
      '-1000000001 + 0',
      '999999999 + 1',
      '-999999999 - 1',
      '1e8 * 1e8',
      '1e8 / 0.000001',
      'SUM(600000000, 600000000)',
      'AVG(1e9, 1e9)',
      '1e305 + 1e305',
      '1e305 * 1',
      'POWER(10, 305) + 1',
    ]) {
      expect(evaluate(expression, {}, bounded), expression).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalNumericOverflow },
      });
    }
  });
});
