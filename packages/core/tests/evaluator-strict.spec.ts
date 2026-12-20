import { describe, it, expect, beforeEach, vi } from 'vitest';

import { AstNodeType, ErrorCode } from '../src/constants';
import { type EngineValue, type ValueNode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { Evaluator } from '../src/parser/evaluator';
import { Parser } from '../src/parser/parser';

describe('Evaluator', () => {
  let registry: FunctionRegistry;
  let evaluator: Evaluator;
  let parser: Parser;

  beforeEach(() => {
    registry = FunctionRegistry.createWithBuiltins();
    registry.freeze();
    evaluator = new Evaluator(registry);
    parser = new Parser();
  });

  const createContext = (values: Record<string, EngineValue>): Record<string, ValueNode> => {
    const context: Record<string, ValueNode> = {};
    for (const [key, value] of Object.entries(values)) {
      context[key] = { kind: 'value', value };
    }
    return context;
  };

  describe('strict evaluation contracts', () => {
    const evaluateExpression = (expression: string, context: Record<string, ValueNode> = {}) => {
      const parsed = parser.parse(expression);
      if (!parsed.ok) throw new Error(parsed.error.message);
      return evaluator.evaluate(parsed.node, context);
    };

    it('fails closed on Object.prototype identifiers', () => {
      for (const name of ['toString', 'constructor', '__proto__']) {
        const result = evaluator.evaluate({ type: AstNodeType.Identifier, name }, {});
        expect(result.ok).toBe(false);
      }
    });

    it('evaluates TEXT, UPPER, LOWER, DATE_ADD, and keeps CONCAT strict', () => {
      const ctx = createContext({
        count: 3,
        zero: -0,
        flag: true,
        label: 'Alif Tax',
        arr: [1, 2],
        startDate: '2026-02-28',
        leapDate: '2024-02-28',
        nullVal: null,
      });

      expect(evaluateExpression('TEXT(count)', ctx)).toEqual({ ok: true, value: '3' });
      expect(evaluateExpression('TEXT(zero)', ctx)).toEqual({ ok: true, value: '0' });
      expect(evaluateExpression('TEXT(flag)', ctx)).toEqual({ ok: true, value: 'true' });
      expect(evaluateExpression('TEXT(label)', ctx)).toEqual({ ok: true, value: 'Alif Tax' });
      expect(evaluateExpression('TEXT(nullVal)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch },
      });
      expect(evaluateExpression('TEXT(arr)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch },
      });

      expect(evaluateExpression('UPPER(label)', ctx)).toEqual({ ok: true, value: 'ALIF TAX' });
      expect(evaluateExpression('LOWER(label)', ctx)).toEqual({ ok: true, value: 'alif tax' });
      expect(evaluateExpression('UPPER(count)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch },
      });
      expect(evaluateExpression('LOWER(flag)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch },
      });

      expect(evaluateExpression('CONCAT("count-", TEXT(LEN(arr)))', ctx)).toEqual({
        ok: true,
        value: 'count-2',
      });
      expect(evaluateExpression('CONCAT("count-", count)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch },
      });

      expect(evaluateExpression('DATE_ADD(startDate, 1)', ctx)).toEqual({
        ok: true,
        value: '2026-03-01',
      });
      expect(evaluateExpression('DATE_ADD(leapDate, 1)', ctx)).toEqual({
        ok: true,
        value: '2024-02-29',
      });
      expect(evaluateExpression('DATE_ADD("2026-03-01", -1)', ctx)).toEqual({
        ok: true,
        value: '2026-02-28',
      });
      expect(evaluateExpression('DATE_ADD("2026-02-29", 1)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalInvalidArgument },
      });
      expect(evaluateExpression('DATE_ADD(startDate, 1.5)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalInvalidArgument },
      });
      expect(evaluateExpression('DATE_ADD("9999-12-31", 1)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalInvalidArgument },
      });
      expect(evaluateExpression('DATE_ADD("0000-01-01", -1)', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalInvalidArgument },
      });
      expect(evaluateExpression('DATE_ADD(startDate, "1")', ctx)).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch },
      });
    });

    it('evaluates IF lazily', () => {
      expect(evaluateExpression('IF(false, 1 / 0, 0)')).toEqual({ ok: true, value: 0 });
    });

    it('evaluates COALESCE lazily and skips null', () => {
      expect(evaluateExpression('COALESCE(null, 2, 1 / 0)')).toEqual({ ok: true, value: 2 });
      expect(evaluateExpression('IS_NULL(null)')).toEqual({ ok: true, value: true });
    });

    it('reports null operands with a distinct error code', () => {
      const result = evaluateExpression('1 + null');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.EvalNullOperand);
    });

    it('fails on non-finite results at every node boundary', () => {
      const result = evaluateExpression('POWER(10, 1000)');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.EvalNumericOverflow);
    });

    it('defines empty aggregate results', () => {
      expect(evaluateExpression('SUM(null)')).toEqual({ ok: true, value: 0 });
      expect(evaluateExpression('AVG(null)')).toEqual({ ok: true, value: null });
    });

    it('rejects arguments that do not match arity', () => {
      const result = evaluateExpression('ROUND(1.5)');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.EvalInvalidArguments);
    });

    it('normalizes negative zero from ROUND', () => {
      const result = evaluateExpression('ROUND(-0.1, 0)');
      expect(result.ok).toBe(true);
      if (result.ok) expect(Object.is(result.value, 0)).toBe(true);
    });

    it('evaluates filtered aggregates with an item binding', () => {
      const context = { values: { kind: 'value', value: [1, 2, 3] } } as Record<string, ValueNode>;
      expect(evaluateExpression('SUM_IF(values, $item > 1, $item * 2)', context)).toEqual({
        ok: true,
        value: 10,
      });
      expect(evaluateExpression('COUNT_IF(values, $item > 1)', context)).toEqual({
        ok: true,
        value: 2,
      });
      expect(evaluateExpression('ANY(values, $item > 2)', context)).toEqual({
        ok: true,
        value: true,
      });
      expect(evaluateExpression('ALL(values, $item > 0)', context)).toEqual({
        ok: true,
        value: true,
      });
    });

    it('evaluates string and date helpers', () => {
      expect(evaluateExpression("LEN('abc')")).toEqual({ ok: true, value: 3 });
      expect(evaluateExpression("TRIM('  a  ')")).toEqual({ ok: true, value: 'a' });
      expect(evaluateExpression("MATCH('abc', 'b+')")).toEqual({ ok: true, value: true });
      expect(evaluateExpression("DATE_DIFF('2024-01-02', '2024-01-01')")).toEqual({
        ok: true,
        value: 1,
      });
      expect(evaluateExpression("DATE_DIFF('2024-01-02garbage', '2024-01-01')").ok).toBe(false);
      expect(evaluateExpression("DATE_DIFF('2024-02-31', '2024-01-01')").ok).toBe(false);
      const today = evaluateExpression('TODAY()');
      expect(today.ok).toBe(true);
      if (today.ok) expect(String(today.value)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it('computes TODAY in UTC by default without calling toISOString', () => {
      const utc = vi.spyOn(Date.prototype, 'toISOString').mockImplementation(() => {
        throw new Error('TODAY should use UTC date parts directly');
      });
      try {
        const result = evaluateExpression('TODAY()');
        expect(result.ok).toBe(true);
        if (result.ok) {
          const now = new Date();
          const month = String(now.getUTCMonth() + 1).padStart(2, '0');
          const day = String(now.getUTCDate()).padStart(2, '0');
          expect(result.value).toBe(`${now.getUTCFullYear()}-${month}-${day}`);
        }
      } finally {
        utc.mockRestore();
      }
    });
  });

  describe('collection and string built-in contracts', () => {
    const evaluateExpression = (expression: string, context: Record<string, ValueNode> = {}) => {
      const parsed = parser.parse(expression);
      if (!parsed.ok) throw new Error(parsed.error.message);
      return evaluator.evaluate(parsed.node, context);
    };

    it('computes MIN and MAX over arrays while skipping null', () => {
      const context = { values: { kind: 'value', value: [5, null, 2] } } as Record<string, ValueNode>;
      expect(evaluateExpression('MIN(values)', context)).toEqual({ ok: true, value: 2 });
      expect(evaluateExpression('MAX(values)', context)).toEqual({ ok: true, value: 5 });
    });

    it('returns null for MIN and MAX over all-null sets', () => {
      const context = { values: { kind: 'value', value: [null, null] } } as Record<string, ValueNode>;
      expect(evaluateExpression('MIN(values)', context)).toEqual({ ok: true, value: null });
      expect(evaluateExpression('MAX(values)', context)).toEqual({ ok: true, value: null });
    });

    it('supports substring and array membership in CONTAINS', () => {
      expect(evaluateExpression("CONTAINS('hello world', 'world')")).toEqual({
        ok: true,
        value: true,
      });
      expect(evaluateExpression("CONTAINS('hello', 'xyz')")).toEqual({ ok: true, value: false });
      const context = { values: { kind: 'value', value: [1, 2] } } as Record<string, ValueNode>;
      expect(evaluateExpression('CONTAINS(values, 2)', context)).toEqual({ ok: true, value: true });
    });

    it('rejects a non-string needle with a string haystack', () => {
      const result = evaluateExpression('CONTAINS("hello", 2)');
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe(ErrorCode.EvalTypeMismatch);
    });
  });

  describe('null equality and logical short-circuiting', () => {
    const evaluateExpression = (expression: string, context: Record<string, ValueNode> = {}) => {
      const parsed = parser.parse(expression);
      if (!parsed.ok) throw new Error(parsed.error.message);
      return evaluator.evaluate(parsed.node, context);
    };

    it('supports == and != with null across scalar and array values', () => {
      const arrContext = { arr: { kind: 'value', value: [1] } } as Record<string, ValueNode>;
      expect(evaluateExpression('null == null')).toEqual({ ok: true, value: true });
      expect(evaluateExpression('null != null')).toEqual({ ok: true, value: false });
      expect(evaluateExpression("null == 'x'")).toEqual({ ok: true, value: false });
      expect(evaluateExpression("'x' == null")).toEqual({ ok: true, value: false });
      expect(evaluateExpression("'x' != null")).toEqual({ ok: true, value: true });
      expect(evaluateExpression('null != 0')).toEqual({ ok: true, value: true });
      expect(evaluateExpression('null == 0')).toEqual({ ok: true, value: false });
      expect(evaluateExpression('null == false')).toEqual({ ok: true, value: false });
      expect(evaluateExpression('null != false')).toEqual({ ok: true, value: true });
      expect(evaluateExpression('null == arr', arrContext)).toEqual({ ok: true, value: false });
      expect(evaluateExpression('null != arr', arrContext)).toEqual({ ok: true, value: true });
    });

    it('still rejects mismatched non-null equality and inequality comparisons', () => {
      for (const expr of ["'100' == 100", 'true == 1', "'100' != 100", 'true != 1']) {
        const result = evaluateExpression(expr);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });

    it('short-circuits && and || before evaluating the right-hand operand', () => {
      const nullX = { x: { kind: 'value', value: null } } as Record<string, ValueNode>;
      const validX = { x: { kind: 'value', value: 1995 } } as Record<string, ValueNode>;
      const highX = { x: { kind: 'value', value: 2020 } } as Record<string, ValueNode>;

      expect(evaluateExpression('!IS_NULL(x) && x < 2000', nullX)).toEqual({
        ok: true,
        value: false,
      });
      expect(evaluateExpression('!IS_NULL(x) && x < 2000', validX)).toEqual({
        ok: true,
        value: true,
      });
      expect(evaluateExpression('!IS_NULL(x) && x < 2000', highX)).toEqual({
        ok: true,
        value: false,
      });

      expect(evaluateExpression('IS_NULL(x) || x >= 10', nullX)).toEqual({
        ok: true,
        value: true,
      });
      expect(evaluateExpression('false && (1 / 0 == 1)')).toEqual({ ok: true, value: false });
      expect(evaluateExpression('true || (1 / 0 == 1)')).toEqual({ ok: true, value: true });
    });

    it('still rejects non-boolean operands in && and ||', () => {
      for (const expr of ['null && true', 'true && null', 'null || false', 'false || null']) {
        const result = evaluateExpression(expr);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });

    it('evaluates scientific notation literals in Standard and exact Decimal modes', () => {
      const decimalEvaluator = new Evaluator(registry, undefined, undefined, {});

      for (const [expr, expected] of [
        ['1e6 + 2.5e+4', 1_025_000],
        ['1E-3 * 2', 0.002],
        ['2.5e+4 / 1e2', 250],
      ] as const) {
        const parsed = parser.parse(expr);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          expect(evaluator.evaluate(parsed.node, {})).toEqual({ ok: true, value: expected });
          expect(decimalEvaluator.evaluate(parsed.node, {})).toEqual({
            ok: true,
            value: String(expected),
            decimal: true,
          });
        }
      }
    });

    it('requires a strict boolean condition in ternary expressions and preserves short-circuiting', () => {
      for (const expr of [
        '1 ? "a" : "b"',
        '0 ? "a" : "b"',
        '"" ? "a" : "b"',
        '"yes" ? "a" : "b"',
        'null ? "a" : "b"',
      ]) {
        const parsed = parser.parse(expr);
        expect(parsed.ok).toBe(true);
        if (parsed.ok) {
          const evaluated = evaluator.evaluate(parsed.node, {});
          expect(evaluated.ok).toBe(false);
          if (!evaluated.ok) {
            expect(evaluated.error.code).toBe(ErrorCode.EvalTypeMismatch);
            expect(evaluated.error.message).toBe('Ternary condition must evaluate to a boolean');
          }
        }
      }

      const trueBranch = parser.parse('true ? 10 : 1 / 0');
      expect(trueBranch.ok).toBe(true);
      if (trueBranch.ok) {
        expect(evaluator.evaluate(trueBranch.node, {})).toEqual({ ok: true, value: 10 });
      }

      const falseBranch = parser.parse('false ? 1 / 0 : 20');
      expect(falseBranch.ok).toBe(true);
      if (falseBranch.ok) {
        expect(evaluator.evaluate(falseBranch.node, {})).toEqual({ ok: true, value: 20 });
      }
    });
  });
});
