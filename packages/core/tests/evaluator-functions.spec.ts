import { describe, it, expect, beforeEach } from 'vitest';

import { AstNodeType, ErrorCode } from '../src/constants';
import { type EngineValue, type ValueNode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { BinaryExpressionNode } from '../src/parser/ast';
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
});
