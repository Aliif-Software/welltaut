import { describe, it, expect, expectTypeOf, beforeEach, vi } from 'vitest';

import { AstNodeType, ErrorCode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { ArityKind, type EngineValue, type ValueNode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { BinaryExpressionNode } from '../src/parser/ast';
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

  it('exposes only public decimal options in the constructor signature', () => {
    expectTypeOf<ConstructorParameters<typeof Evaluator>[3]>().toEqualTypeOf<
      DecimalOptions | undefined
    >();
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

  describe('built-in functions', () => {
    it('should evaluate IF with true condition', () => {
      const parseResult = parser.parse('IF(Price > 100, 10, 20)');
      const context = createContext({ Price: 150 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 10 });
      }
    });

    it('should evaluate IF with false condition', () => {
      const parseResult = parser.parse('IF(Price > 100, 10, 20)');
      const context = createContext({ Price: 50 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 20 });
      }
    });

    it('should reject IF with non-boolean condition', () => {
      const parseResult = parser.parse('IF(Price, 10, 20)');
      const context = createContext({ Price: 50 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });

    it('should evaluate COUNT with numbers', () => {
      const parseResult = parser.parse('COUNT(1, 2, 3)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 3 });
      }
    });

    it('should evaluate COUNT with arrays', () => {
      const parseResult = parser.parse('COUNT(Items)');
      const context = createContext({ Items: [1, 2, 3, 4, 5] });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 5 });
      }
    });

    it('should evaluate AVG', () => {
      const parseResult = parser.parse('AVG(10, 20, 30)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 20 });
      }
    });

    it('should reject AVG with non-numbers', () => {
      const parseResult = parser.parse('AVG(10, "bad", 30)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });
  });

  describe('unary operators', () => {
    it('should evaluate unary minus', () => {
      const parseResult = parser.parse('-Price');
      const context = createContext({ Price: 5 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: -5 });
      }
    });

    it('should evaluate unary minus on expression', () => {
      const parseResult = parser.parse('-(Price + 3)');
      const context = createContext({ Price: 5 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: -8 });
      }
    });

    it('should reject unary minus on non-number', () => {
      const parseResult = parser.parse('-"hello"');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });

    it('should evaluate unary NOT', () => {
      const parseResult = parser.parse('!IsActive');
      const context = createContext({ IsActive: true });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: false });
      }
    });

    it('should reject unary NOT on non-boolean', () => {
      const parseResult = parser.parse('!5');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });

    it('should evaluate double unary minus', () => {
      const parseResult = parser.parse('--Price');
      const context = createContext({ Price: 5 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: 5 });
      }
    });
  });

  describe('logical operators', () => {
    it('should evaluate logical AND', () => {
      const parseResult = parser.parse('A > 1 && B > 2');
      const context = createContext({ A: 3, B: 4 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: true });
      }
    });

    it('should evaluate logical AND with false', () => {
      const parseResult = parser.parse('A > 1 && B > 2');
      const context = createContext({ A: 0, B: 4 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: false });
      }
    });

    it('should evaluate logical OR', () => {
      const parseResult = parser.parse('A > 1 || B > 2');
      const context = createContext({ A: 0, B: 4 });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: true });
      }
    });

    it('should reject logical AND with non-booleans', () => {
      const parseResult = parser.parse('5 && 3');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });
  });

  describe('new built-in functions', () => {
    it('should call SQRT', () => {
      const parseResult = parser.parse('SQRT(16)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 4 });
      }
    });

    it('should reject SQRT of negative number', () => {
      const parseResult = parser.parse('SQRT(-1)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalInvalidArgument);
        }
      }
    });

    it('should call POWER', () => {
      const parseResult = parser.parse('POWER(2, 3)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 8 });
      }
    });

    it('should call MOD', () => {
      const parseResult = parser.parse('MOD(10, 3)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 1 });
      }
    });

    it('should reject MOD by zero', () => {
      const parseResult = parser.parse('MOD(10, 0)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalDivisionByZero);
        }
      }
    });

    it('should call CEIL', () => {
      const parseResult = parser.parse('CEIL(3.2)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 4 });
      }
    });

    it('should call FLOOR', () => {
      const parseResult = parser.parse('FLOOR(3.8)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 3 });
      }
    });

    it('should call CONCAT', () => {
      const parseResult = parser.parse('CONCAT("Hello", " ", "World")');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult).toEqual({ ok: true, value: 'Hello World' });
      }
    });

    it('should reject CONCAT with non-strings', () => {
      const parseResult = parser.parse('CONCAT("a", 1)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });

    it('should call CONTAINS with found value', () => {
      const parseResult = parser.parse('CONTAINS(Items, 2)');
      const context = createContext({ Items: [1, 2, 3] });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: true });
      }
    });

    it('should call CONTAINS with missing value', () => {
      const parseResult = parser.parse('CONTAINS(Items, 5)');
      const context = createContext({ Items: [1, 2, 3] });

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, context);
        expect(evalResult).toEqual({ ok: true, value: false });
      }
    });

    it('should reject CONTAINS with a non-array non-string haystack', () => {
      const parseResult = parser.parse('CONTAINS(5, 5)');

      if (parseResult.ok) {
        const evalResult = evaluator.evaluate(parseResult.node, {});
        expect(evalResult.ok).toBe(false);
        if (!evalResult.ok) {
          expect(evalResult.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      }
    });
  });

  describe('handler map coverage', () => {
    it('should return error for unknown AST node type', () => {
      for (const badType of ['UnknownNode', 'toString', 'constructor']) {
        const unknownNode = { type: badType } as unknown as BinaryExpressionNode;
        const result = evaluator.evaluate(unknownNode, {});
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(ErrorCode.EvalInvalidArguments);
          expect(result.error.message).toBe('Unknown AST node type');
        }
      }
    });

    it('should return error for unknown binary operator', () => {
      const node = {
        type: AstNodeType.BinaryExpression,
        operator: '^^' as BinaryExpressionNode['operator'],
        left: { type: AstNodeType.Literal, value: 1 },
        right: { type: AstNodeType.Literal, value: 2 },
      } satisfies BinaryExpressionNode;
      const result = evaluator.evaluate(node, {});
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe(ErrorCode.EvalInvalidArguments);
        expect(result.error.message).toBe('Unknown operator: ^^');
      }
    });
  });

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
      const context = { values: { kind: 'value', value: [5, null, 2] } } as Record<
        string,
        ValueNode
      >;
      expect(evaluateExpression('MIN(values)', context)).toEqual({ ok: true, value: 2 });
      expect(evaluateExpression('MAX(values)', context)).toEqual({ ok: true, value: 5 });
    });

    it('returns null for MIN and MAX over all-null sets', () => {
      const context = { values: { kind: 'value', value: [null, null] } } as Record<
        string,
        ValueNode
      >;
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
