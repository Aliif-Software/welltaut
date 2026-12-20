import { ErrorCode } from '../constants';
import { type EvalResult } from '../core/model';
import { type RuntimeValue } from '../precision/decimal-value';
type NumericBinaryHandler = (left: number, right: number) => EvalResult<RuntimeValue>;

export const numericOperators: Readonly<Record<string, NumericBinaryHandler>> = {
  '+': (left, right) => ({ ok: true, value: left + right }),
  '-': (left, right) => ({ ok: true, value: left - right }),
  '*': (left, right) => ({ ok: true, value: left * right }),
  '/': (left, right) => {
    if (right === 0) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalDivisionByZero,
          message: 'Division by zero',
        },
      };
    }
    return { ok: true, value: left / right };
  },
  '>': (left, right) => ({ ok: true, value: left > right }),
  '<': (left, right) => ({ ok: true, value: left < right }),
  '>=': (left, right) => ({ ok: true, value: left >= right }),
  '<=': (left, right) => ({ ok: true, value: left <= right }),
};

export function applyNumericBinary(
  operator: string,
  left: RuntimeValue,
  right: RuntimeValue,
  handler: NumericBinaryHandler,
): EvalResult<RuntimeValue> {
  if (left === null || right === null) {
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalNullOperand,
        message: `Operator ${operator} cannot be applied to null`,
      },
    };
  }
  if (typeof left !== 'number' || typeof right !== 'number') {
    return typeMismatchError(operator, left, right);
  }
  return handler(left, right);
}

export function evaluateEquality(left: RuntimeValue, right: RuntimeValue): EvalResult<RuntimeValue> {
  if (left === null || right === null) {
    return { ok: true, value: left === right };
  }
  if (typeof left !== typeof right) {
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `Cannot compare ${typeof left} with ${typeof right} using ==`,
      },
    };
  }
  return { ok: true, value: left === right };
}

export function evaluateInequality(left: RuntimeValue, right: RuntimeValue): EvalResult<RuntimeValue> {
  if (left === null || right === null) {
    return { ok: true, value: left !== right };
  }
  if (typeof left !== typeof right) {
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `Cannot compare ${typeof left} with ${typeof right} using !=`,
      },
    };
  }
  return { ok: true, value: left !== right };
}

function typeMismatchError(operator: string, left: RuntimeValue, right: RuntimeValue): EvalResult<never> {
  return {
    ok: false,
    error: {
      code: ErrorCode.EvalTypeMismatch,
      message: `Operator ${operator} requires numbers, got ${typeof left} and ${typeof right}`,
    },
  };
}
