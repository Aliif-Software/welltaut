import { describe, it, expect, beforeEach } from 'vitest';

import { ErrorCode } from '../src/constants';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  type FunctionDefinition,
  type EagerFunctionDefinition,
} from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';

function eager(definition: FunctionDefinition | undefined): EagerFunctionDefinition {
  if (!definition || definition.mode !== FunctionMode.Eager) {
    throw new Error('Expected an eager function definition');
  }
  return definition;
}

describe('FunctionRegistry', () => {
  let registry: FunctionRegistry;

  beforeEach(() => {
    registry = new FunctionRegistry();
  });

  describe('basic operations', () => {
    it('should register and retrieve a function', () => {
      const fn: FunctionDefinition = {
        name: 'TEST',
        arity: { kind: ArityKind.Exact, count: 0 },
        mode: FunctionMode.Eager,
        evaluate: () => ({ ok: true, value: 'test' }),
      };

      registry.register(fn);
      const retrieved = registry.get('TEST');

      expect(retrieved).toStrictEqual(fn);
      expect(Object.isFrozen(retrieved)).toBe(true);
      expect(Object.isFrozen(retrieved?.arity)).toBe(true);
      expect(Object.isFrozen(fn)).toBe(false);
    });

    it('should return undefined for unknown function', () => {
      expect(registry.get('UNKNOWN')).toBeUndefined();
    });

    it('should throw when registering duplicate name', () => {
      const fn1: FunctionDefinition = {
        name: 'DUPLICATE',
        arity: { kind: ArityKind.Exact, count: 0 },
        mode: FunctionMode.Eager,
        evaluate: () => ({ ok: true, value: 1 }),
      };

      const fn2: FunctionDefinition = {
        name: 'DUPLICATE',
        arity: { kind: ArityKind.Exact, count: 1 },
        mode: FunctionMode.Eager,
        evaluate: () => ({ ok: true, value: 2 }),
      };

      registry.register(fn1);
      expect(() => registry.register(fn2)).toThrow('already registered');
    });

    it('should register a raw-value function with explicit arity', () => {
      registry.registerFunction(
        'DOUBLE_SUM',
        { kind: ArityKind.Variadic, min: 0 },
        (args) => args.reduce<number>((sum, value) => sum + Number(value), 0) * 2,
      );

      const fn = eager(registry.get('DOUBLE_SUM'));

      expect(fn.arity).toEqual({ kind: ArityKind.Variadic, min: 0 });
      expect(fn.evaluate([1, 2, 3])).toEqual({ ok: true, value: 12 });
    });

    it('should register a raw-value function with exact arity', () => {
      registry.registerFunction('DOUBLE', { kind: ArityKind.Exact, count: 1 }, ([value]) => Number(value) * 2);

      const fn = eager(registry.get('DOUBLE'));

      expect(fn.arity).toEqual({ kind: ArityKind.Exact, count: 1 });
      expect(fn.evaluate([4])).toEqual({ ok: true, value: 8 });
    });

    it('should preserve structured function errors', () => {
      registry.registerFunction('FAIL', { kind: ArityKind.Exact, count: 0 }, () => ({
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArguments,
          message: 'Custom failure',
        },
      }));

      const fn = eager(registry.get('FAIL'));

      expect(fn.evaluate([])).toEqual({
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArguments,
          message: 'Custom failure',
        },
      });
    });
  });

  describe('freeze lifecycle', () => {
    it('should not be frozen initially', () => {
      expect(registry.isFrozen()).toBe(false);
    });

    it('should freeze when freeze() called', () => {
      registry.freeze();
      expect(registry.isFrozen()).toBe(true);
    });

    it('should throw when registering after freeze', () => {
      registry.freeze();

      const fn: FunctionDefinition = {
        name: 'LATE',
        arity: { kind: ArityKind.Exact, count: 0 },
        mode: FunctionMode.Eager,
        evaluate: () => ({ ok: true, value: 'late' }),
      };

      expect(() => registry.register(fn)).toThrow('registry is frozen');
    });
  });

  describe('built-in functions', () => {
    beforeEach(() => {
      registry = FunctionRegistry.createWithBuiltins();
      registry.freeze();
    });

    describe(FunctionName.Abs, () => {
      it('should return absolute value of positive number', () => {
        expect(eager(registry.get(FunctionName.Abs)).evaluate([5])).toEqual({ ok: true, value: 5 });
      });

      it('should return absolute value of negative number', () => {
        expect(eager(registry.get(FunctionName.Abs)).evaluate([-5])).toEqual({
          ok: true,
          value: 5,
        });
      });

      it('should return error for non-number', () => {
        const result = eager(registry.get(FunctionName.Abs)).evaluate(['not a number']);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      });
    });

    describe(FunctionName.Min, () => {
      it('should return minimum of two numbers', () => {
        expect(eager(registry.get(FunctionName.Min)).evaluate([5, 3])).toEqual({
          ok: true,
          value: 3,
        });
      });

      it('should handle negative numbers', () => {
        expect(eager(registry.get(FunctionName.Min)).evaluate([-5, -3])).toEqual({
          ok: true,
          value: -5,
        });
      });

      it('should accept variadic arguments', () => {
        const min = eager(registry.get(FunctionName.Min));
        expect(min.arity).toEqual({ kind: ArityKind.Variadic, min: 1 });
        expect(min.evaluate([9, 3, 7, 1])).toEqual({ ok: true, value: 1 });
      });

      it('should return error for non-numbers', () => {
        const result = eager(registry.get(FunctionName.Min)).evaluate([1, 'two']);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(ErrorCode.EvalTypeMismatch);
        }
      });
    });

    describe(FunctionName.Max, () => {
      it('should return maximum of two numbers', () => {
        expect(eager(registry.get(FunctionName.Max)).evaluate([5, 3])).toEqual({
          ok: true,
          value: 5,
        });
      });

      it('should handle negative numbers', () => {
        expect(eager(registry.get(FunctionName.Max)).evaluate([-5, -3])).toEqual({
          ok: true,
          value: -3,
        });
      });

      it('should accept variadic arguments', () => {
        const max = eager(registry.get(FunctionName.Max));
        expect(max.arity).toEqual({ kind: ArityKind.Variadic, min: 1 });
        expect(max.evaluate([9, 3, 7, 1])).toEqual({ ok: true, value: 9 });
      });
    });

    describe(FunctionName.Round, () => {
      it('should round 1.4 down to 1', () => {
        expect(eager(registry.get(FunctionName.Round)).evaluate([1.4, 0])).toEqual({
          ok: true,
          value: 1,
        });
      });

      it('should round 1.5 up to 2', () => {
        expect(eager(registry.get(FunctionName.Round)).evaluate([1.5, 0])).toEqual({
          ok: true,
          value: 2,
        });
      });

      it('should round negative numbers', () => {
        expect(eager(registry.get(FunctionName.Round)).evaluate([-1.5, 0])).toEqual({
          ok: true,
          value: -2,
        });
      });

      it('should reject non-integer digits', () => {
        const result = eager(registry.get(FunctionName.Round)).evaluate([1.5, 1.2]);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.code).toBe(ErrorCode.EvalInvalidArgument);
        }
      });
    });
  });
});
