import { EngineLimit, ErrorCode } from '../constants';
import { roundDecimal } from '../precision/decimal';
import { valueAt, typeMismatch, numericResult } from './builtin-arguments';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  type EvalResult,
  type EngineValue,
  type FunctionDefinition,
} from './model';

type NumberCollection =
  | { readonly kind: 'values'; readonly values: number[] }
  | { readonly kind: 'error'; readonly error: EvalResult<EngineValue> };

function collectNumbers(args: readonly EngineValue[], operation: string): NumberCollection {
  const values: number[] = [];
  const add = (value: EngineValue): EvalResult<EngineValue> | null => {
    if (value === null) return null;
    if (typeof value !== 'number') return typeMismatch(operation, value, 'number');
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalNumericOverflow,
          message: `${operation} received a non-finite number`,
        },
      };
    }
    values.push(value);
    return null;
  };
  // Duplicate references cannot affect an extremum. Keep deep and shared
  // wildcard arrays bounded by their stored size.
  const pending = [...args].reverse();
  const seen = new Set<EngineValue>();
  while (pending.length) {
    const arg = pending.pop()!;
    if (Array.isArray(arg)) {
      if (seen.has(arg)) continue;
      seen.add(arg);
      for (let i = arg.length - 1; i >= 0; i--) pending.push(arg[i]!);
      continue;
    }
    const error = add(arg);
    if (error !== null) return { kind: 'error', error };
  }
  return { kind: 'values', values };
}

export const toNumberDefinition: FunctionDefinition = {
  name: FunctionName.ToNumber,
  arity: { kind: ArityKind.Exact, count: 1 },
  mode: FunctionMode.Eager,
  evaluate: (args) => {
    const value = valueAt(args, 0);
    if (typeof value === 'number') return numericResult(value);
    if (typeof value === 'string' && value.includes('e') && value.length <= 25) {
      const number = Number(value);
      if (Number.isFinite(number) && String(number) === value) return numericResult(number);
    }
    if (typeof value !== 'string' || value === '-0' || !/^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value)) {
      return typeMismatch(FunctionName.ToNumber, value, 'canonical decimal string or number');
    }
    const number = Number(value);
    return numericResult(number);
  },
};

export const decimalDefinition: FunctionDefinition = {
  name: FunctionName.Decimal,
  arity: { kind: ArityKind.Exact, count: 1 },
  mode: FunctionMode.Eager,
  evaluate: () => ({
    ok: false,
    error: { code: ErrorCode.EvalTypeMismatch, message: 'DECIMAL requires decimal precision' },
  }),
};

export const absDefinition: FunctionDefinition = {
  name: FunctionName.Abs,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => {
    const x = valueAt(args, 0);
    if (typeof x !== 'number') return typeMismatch(FunctionName.Abs, x, 'number');
    return numericResult(Math.abs(x));
  },
};

export const minDefinition: FunctionDefinition = {
  name: FunctionName.Min,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args) => {
    const collected = collectNumbers(args, FunctionName.Min);
    if (collected.kind === 'error') return collected.error;
    if (collected.values.length === 0) return numericResult(null);
    let min = Infinity;
    for (const value of collected.values) {
      if (value < min) min = value;
    }
    return numericResult(min);
  },
};

export const maxDefinition: FunctionDefinition = {
  name: FunctionName.Max,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args) => {
    const collected = collectNumbers(args, FunctionName.Max);
    if (collected.kind === 'error') return collected.error;
    if (collected.values.length === 0) return numericResult(null);
    let max = -Infinity;
    for (const value of collected.values) {
      if (value > max) max = value;
    }
    return numericResult(max);
  },
};

export const roundDefinition: FunctionDefinition = {
  name: FunctionName.Round,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Range, min: 2, max: 3 },
  evaluate: (args) => {
    if (args.length !== 2)
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArguments,
          message: 'Standard ROUND requires two arguments',
        },
      };
    const x = valueAt(args, 0);
    const digits = valueAt(args, 1);
    if (typeof x !== 'number' || typeof digits !== 'number') {
      return {
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch, message: 'ROUND expected two numbers' },
      };
    }
    if (!Number.isInteger(digits) || Math.abs(digits) > EngineLimit.MaxRoundDigits) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: `ROUND digits must be an integer between -${EngineLimit.MaxRoundDigits} and ${EngineLimit.MaxRoundDigits}, got ${digits}`,
        },
      };
    }
    return numericResult(roundDecimal(x, digits));
  },
};

// Each array contributes its subtotal and leaf count once per reference.
// Cache completed subtrees and reject back edges without recursive calls.
function aggregateNumbers(args: readonly unknown[], operation: string): EvalResult<EngineValue> {
  type Frame = { items: readonly unknown[]; next: number; total: number; count: number };
  const stack: Frame[] = [{ items: args, next: 0, total: 0, count: 0 }];
  const memo = new Map<readonly unknown[], Frame>();
  while (stack.length) {
    const frame = stack[stack.length - 1]!;
    if (frame.next === frame.items.length) {
      stack.pop();
      if (!stack.length) {
        if (operation === FunctionName.Count) return numericResult(frame.count);
        if (operation === FunctionName.Avg && !frame.count) return { ok: true, value: null };
        return numericResult(operation === FunctionName.Avg ? frame.total / frame.count : frame.total);
      }
      continue;
    }
    const value = frame.items[frame.next];
    if (Array.isArray(value)) {
      const child = memo.get(value);
      if (!child) {
        const created = { items: value, next: 0, total: 0, count: 0 };
        memo.set(value, created);
        stack.push(created);
        continue;
      }
      if (child.next < child.items.length) return typeMismatch(operation, value, 'acyclic array');
      frame.count += child.count;
      frame.total += child.total;
    } else if (value !== null) {
      frame.count++;
      if (operation !== FunctionName.Count) {
        if (typeof value !== 'number') return typeMismatch(operation, value as EngineValue, 'numbers');
        frame.total += value;
      }
    }
    if (!Number.isSafeInteger(frame.count))
      return {
        ok: false,
        error: { code: ErrorCode.EvalNumericOverflow, message: 'Aggregate count exceeds the safe integer range' },
      };
    frame.next++;
  }
  return numericResult(0);
}

export function countValues(args: readonly unknown[]): number {
  const result = aggregateNumbers(args, FunctionName.Count);
  if (!result.ok) throw new RangeError(result.error.message);
  return result.value as number;
}

function aggregateDefinition(name: string): FunctionDefinition {
  return {
    name,
    mode: FunctionMode.Eager,
    arity: { kind: ArityKind.Variadic, min: 1 },
    evaluate: (args) => aggregateNumbers(args, name),
  };
}
export const sumDefinition = aggregateDefinition(FunctionName.Sum);
export const avgDefinition = aggregateDefinition(FunctionName.Avg);
export const countDefinition = aggregateDefinition(FunctionName.Count);

export const sqrtDefinition: FunctionDefinition = {
  name: FunctionName.Sqrt,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => {
    const x = valueAt(args, 0);
    if (typeof x !== 'number') return typeMismatch(FunctionName.Sqrt, x, 'number');
    if (x < 0) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: 'SQRT cannot take a negative number',
        },
      };
    }
    return numericResult(Math.sqrt(x));
  },
};

export const powerDefinition: FunctionDefinition = {
  name: FunctionName.Power,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args) => {
    const base = valueAt(args, 0);
    const exp = valueAt(args, 1);
    if (typeof base !== 'number' || typeof exp !== 'number') {
      return {
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch, message: 'POWER expected two numbers' },
      };
    }
    if (base === 0 && exp < 0)
      return { ok: false, error: { code: ErrorCode.EvalDivisionByZero, message: 'Division by zero' } };
    if (base < 0 && !Number.isInteger(exp))
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: 'POWER requires an integer exponent for a negative base',
        },
      };
    return numericResult(Math.pow(base, exp));
  },
};

export const modDefinition: FunctionDefinition = {
  name: FunctionName.Mod,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args) => {
    const a = valueAt(args, 0);
    const b = valueAt(args, 1);
    if (typeof a !== 'number' || typeof b !== 'number') {
      return {
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch, message: 'MOD expected two numbers' },
      };
    }
    if (b === 0) {
      return {
        ok: false,
        error: { code: ErrorCode.EvalDivisionByZero, message: 'Modulo by zero' },
      };
    }
    return numericResult(a % b);
  },
};

export const ceilDefinition: FunctionDefinition = {
  name: FunctionName.Ceil,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => {
    const x = valueAt(args, 0);
    if (typeof x !== 'number') return typeMismatch(FunctionName.Ceil, x, 'number');
    return numericResult(Math.ceil(x));
  },
};

export const floorDefinition: FunctionDefinition = {
  name: FunctionName.Floor,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => {
    const x = valueAt(args, 0);
    if (typeof x !== 'number') return typeMismatch(FunctionName.Floor, x, 'number');
    return numericResult(Math.floor(x));
  },
};
