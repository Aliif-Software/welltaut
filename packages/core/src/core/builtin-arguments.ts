import { ErrorCode } from '../constants';
import { type EvalResult, type EngineValue } from './model';

export function valueAt(args: readonly EngineValue[], index: number): EngineValue {
  const value = args[index];
  return value === undefined ? null : value;
}

export function numericResult(value: EngineValue): EvalResult<EngineValue> {
  return { ok: true, value: value === 0 ? 0 : value };
}

export function typeMismatch(operation: string, value: EngineValue, expected: string): EvalResult<EngineValue> {
  return {
    ok: false,
    error: {
      code: ErrorCode.EvalTypeMismatch,
      message: `${operation} expected ${expected}, got ${typeof value}`,
    },
  };
}
