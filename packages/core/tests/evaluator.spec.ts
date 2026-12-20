import { describe, it, expect, expectTypeOf, beforeEach } from 'vitest';

import { ErrorCode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { ArityKind, type EngineValue, type ValueNode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { Evaluator } from '../src/parser/evaluator';
import { Parser } from '../src/parser/parser';
import type { DecimalOptions } from '../src/precision';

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

  it('checks own member values from untyped evaluation contexts', () => {
    const parsed = parser.parse('record.amount');
    if (!parsed.ok) throw new Error(parsed.error.message);
    const read = (record: object) => {
      // @ts-expect-error JavaScript callers can supply records outside EngineValue.
      return evaluator.evaluate(parsed.node, createContext({ record }));
    };
    expect(read({ amount: [1, 2] })).toEqual({ ok: true, value: [1, 2] });
    expect(read(Object.create({ amount: 1 }))).toMatchObject({
      ok: false,
      error: { code: ErrorCode.EvalUndefinedRuntimeValue },
    });
    expect(read({ amount: Infinity })).toMatchObject({ ok: false, error: { code: ErrorCode.EvalNumericOverflow } });
    expect(read({ amount: {} })).toMatchObject({ ok: false, error: { code: ErrorCode.EvalTypeMismatch } });
  });

  it('exposes only public decimal options in the constructor signature', () => {
    expectTypeOf<ConstructorParameters<typeof Evaluator>[3]>().toEqualTypeOf<DecimalOptions | undefined>();
  });

  it.each(['CEIL(-0.5)', 'FLOOR(-0)', 'MOD(-2, 2)', '-0', '-1 * 0', '0 / -1'])(
    'normalizes Standard %s to positive zero before persistence',
    (rule) => {
      const parsed = parser.parse(rule);
      if (!parsed.ok) throw new Error(parsed.error.message);
      const result = evaluator.evaluate(parsed.node, {});
      expect(result.ok && Object.is(result.value, 0)).toBe(true);
      const engine = new WtEngine();
      engine.compile({ output: { rule } });
      const state = engine.exportState();
      expect(Object.is(state.values.output, 0)).toBe(true);
      expect(JSON.parse(JSON.stringify(state))).toEqual(state);
      engine.destroy();
    },
  );

  it('normalizes array results without mutating the callback output', () => {
    const functions = FunctionRegistry.createWithBuiltins();
    const output = [-0];
    functions.registerFunction('ZEROS', { kind: ArityKind.Exact, count: 0 }, () => output);
    const parsed = parser.parse('ZEROS()');
    if (!parsed.ok) throw new Error(parsed.error.message);
    const result = new Evaluator(functions).evaluate(parsed.node, {});
    expect(result.ok && Array.isArray(result.value) && Object.is(result.value[0], 0)).toBe(true);
    expect(Object.is(output[0], -0)).toBe(true);
  });

  it.each<[string, EngineValue[]]>([
    ['MIN(VALUES())', [1, Infinity]],
    ['MAX(VALUES())', [1, -Infinity]],
    ['VALUES()', [1, [Number.NaN]]],
    ['LEN(VALUES())', [[Infinity]]],
  ])('rejects non-finite callback results before evaluating %s', (expression, values) => {
    const functions = FunctionRegistry.createWithBuiltins();
    functions.registerFunction('VALUES', { kind: ArityKind.Exact, count: 0 }, () => values);
    const parsed = parser.parse(expression);
    if (!parsed.ok) throw new Error(parsed.error.message);
    for (const options of [undefined, {}]) {
      const subject = new Evaluator(functions, undefined, undefined, options);
      expect(subject.evaluate(parsed.node, {})).toMatchObject({
        ok: false,
        error: { code: ErrorCode.EvalNumericOverflow },
      });
    }
  });

  it.each([
    ['5[*]', ErrorCode.EvalTypeMismatch],
    ['null[*]', ErrorCode.EvalTypeMismatch],
    ['(1 / 0)[*]', ErrorCode.EvalDivisionByZero],
    ['SUM((1 / 0)[*].amount)', ErrorCode.EvalDivisionByZero],
  ] as const)('reports the operand error for a non-path wildcard in %s', (rule, code) => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { amount: {} } } },
      empty: { rule: 'items[*].amount' },
      invalid: { rule },
    });
    const state = engine.exportState();
    expect(state.values).toEqual({ empty: [] });
    expect(state.errors.invalid?.code).toBe(code);
    engine.destroy();
  });

  it('orders nested canonical wildcard indices numerically and excludes padded names', () => {
    const parsed = parser.parse('groups[*].rows[*].amount');
    if (!parsed.ok) throw new Error(parsed.error.message);
    const values = {
      'groups[1].rows[10].amount': 10,
      'groups[001].rows[3].amount': 3,
      'groups[1].rows[2].amount': 2,
      'groups[01].rows[02].amount': 1,
    };
    for (const entries of [Object.entries(values), Object.entries(values).reverse()]) {
      expect(evaluator.evaluate(parsed.node, createContext(Object.fromEntries(entries)))).toEqual({
        ok: true,
        value: [2, 10],
      });
    }
  });

  describe('literals', () => {
    it('should evaluate number literal', () => {
      const parseResult = parser.parse('42');
      expect(parseResult.ok).toBe(true);

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 42 });
      }
    });

    it('should evaluate string literal', () => {
      const parseResult = parser.parse('"hello"');
      expect(parseResult.ok).toBe(true);

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 'hello' });
      }
    });
  });

  describe('identifiers', () => {
    it('should evaluate defined identifier', () => {
      const parseResult = parser.parse('Price');
      const context = createContext({ Price: 100 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 100 });
      }
    });

    it('should return error for undefined identifier', () => {
      const parseResult = parser.parse('UndefinedVar');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
        }
      }
    });

    it('should propagate error from context', () => {
      const parseResult = parser.parse('ErrorField');
      const context: Record<string, ValueNode> = {
        ErrorField: {
          kind: 'error',
          error: {
            code: ErrorCode.EvalDivisionByZero,
            message: 'Previous error',
          },
        },
      };

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalDivisionByZero);
        }
      }
    });
  });

  describe('arithmetic operations', () => {
    it('should add two numbers', () => {
      const parseResult = parser.parse('10 + 20');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 30 });
      }
    });

    it('should subtract two numbers', () => {
      const parseResult = parser.parse('20 - 10');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 10 });
      }
    });

    it('should multiply two numbers', () => {
      const parseResult = parser.parse('6 * 7');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 42 });
      }
    });

    it('should divide two numbers', () => {
      const parseResult = parser.parse('20 / 4');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 5 });
      }
    });

    it('should return error for division by zero', () => {
      const parseResult = parser.parse('10 / 0');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalDivisionByZero);
        }
      }
    });

    it('should return error for type mismatch in arithmetic', () => {
      const parseResult = parser.parse('10 + "string"');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });

    it('should handle operator precedence', () => {
      const parseResult = parser.parse('1 + 2 * 3');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 7 }); // 1 + (2 * 3), not (1 + 2) * 3
      }
    });
  });

  describe('comparison operations', () => {
    it('should evaluate greater than', () => {
      const parseResult = parser.parse('5 > 3');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: true });
      }
    });

    it('should evaluate less than', () => {
      const parseResult = parser.parse('3 < 5');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: true });
      }
    });

    it('should evaluate equality', () => {
      const parseResult = parser.parse('5 == 5');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: true });
      }
    });

    it('should evaluate inequality', () => {
      const parseResult = parser.parse('5 != 3');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: true });
      }
    });

    it('should return type error for mismatched equality', () => {
      const parseResult = parser.parse('5 == "5"');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });
  });

  describe('function calls', () => {
    it('should call ABS with positive number', () => {
      const parseResult = parser.parse('ABS(5)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 5 });
      }
    });

    it('should call ABS with negative number', () => {
      const parseResult = parser.parse('ABS(-5)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 5 });
      }
    });

    it('should call MIN', () => {
      const parseResult = parser.parse('MIN(10, 20)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 10 });
      }
    });

    it('should call MAX', () => {
      const parseResult = parser.parse('MAX(10, 20)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 20 });
      }
    });

    it('should call ROUND', () => {
      const parseResult = parser.parse('ROUND(3.7, 0)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 4 });
      }
    });

    it('should return error for unknown function', () => {
      const parseResult = parser.parse('UNKNOWN(1)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalUnknownFunction);
        }
      }
    });

    it('should return error for wrong arity', () => {
      const parseResult = parser.parse('ABS(1, 2)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalInvalidArguments);
        }
      }
    });
  });

  describe('complex expressions', () => {
    it('should evaluate Price * Tax', () => {
      const parseResult = parser.parse('Price * Tax');
      const context = createContext({ Price: 100, Tax: 0.1 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 10 });
      }
    });

    it('should evaluate (A + B) * C', () => {
      const parseResult = parser.parse('(A + B) * C');
      const context = createContext({ A: 10, B: 20, C: 2 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 60 });
      }
    });

    it('should evaluate ABS(Price - Discount)', () => {
      const parseResult = parser.parse('ABS(Price - Discount)');
      const context = createContext({ Price: 100, Discount: 120 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 20 });
      }
    });
  });

  describe('undefined handling', () => {
    it('should return EVAL_UNDEFINED_RUNTIME_VALUE when operand is undefined', () => {
      const parseResult = parser.parse('A + 5');
      // A is not in context

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
        }
      }
    });

    it('should propagate undefined through function calls', () => {
      const parseResult = parser.parse('ABS(A)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
        }
      }
    });
  });

  describe('ternary operator', () => {
    it('should evaluate true branch', () => {
      const parseResult = parser.parse('Price > 100 ? 10 : 20');
      const context = createContext({ Price: 150 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 10 });
      }
    });

    it('should evaluate false branch', () => {
      const parseResult = parser.parse('Price > 100 ? 10 : 20');
      const context = createContext({ Price: 50 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 20 });
      }
    });

    it('should evaluate nested ternary', () => {
      const parseResult = parser.parse('a > 1 ? b > 2 ? 30 : 40 : 50');
      const context = createContext({ a: 2, b: 3 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 30 });
      }
    });

    it('should support expressions in branches', () => {
      const parseResult = parser.parse('Price > 100 ? Price * 0.9 : Price');
      const context = createContext({ Price: 200 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 180 });
      }
    });

    it('should propagate undefined from test', () => {
      const parseResult = parser.parse('A > 1 ? 10 : 20');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
        }
      }
    });
  });
});
