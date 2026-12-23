import { AstNodeType, DateConstant, ErrorCode } from '../constants';
import type { ASTNode } from '../parser/ast';
import { valueAt, typeMismatch, numericResult } from './builtin-arguments';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  type EvalResult,
  type EngineValue,
  type ValueNode,
  type FunctionDefinition,
  type EagerFunctionDefinition,
  type FunctionCallback,
  type LazyEvalContext,
} from './model';
import {
  toNumberDefinition,
  decimalDefinition,
  absDefinition,
  minDefinition,
  maxDefinition,
  roundDefinition,
  sumDefinition,
  countDefinition,
  avgDefinition,
  sqrtDefinition,
  powerDefinition,
  modDefinition,
  ceilDefinition,
  floorDefinition,
} from './numeric-builtins';
import { matchPattern } from './pattern-engine';
import { formatUtcIsoDate } from './runtime-clock';
import { isLargeSparseArray, ownArrayIndices } from './transaction-values';
export {
  toNumberDefinition,
  decimalDefinition,
  absDefinition,
  minDefinition,
  maxDefinition,
  roundDefinition,
  sumDefinition,
  countValues,
  countDefinition,
  avgDefinition,
  sqrtDefinition,
  powerDefinition,
  modDefinition,
  ceilDefinition,
  floorDefinition,
} from './numeric-builtins';

function nodeAt(args: readonly ASTNode[], index: number): ASTNode {
  const node = args[index];
  if (node === undefined) {
    return { type: AstNodeType.Literal, value: null };
  }
  return node;
}

export const ifDefinition: FunctionDefinition = {
  name: FunctionName.If,
  mode: FunctionMode.Lazy,
  arity: { kind: ArityKind.Exact, count: 3 },
  evaluate: (args: readonly ASTNode[], ctx: LazyEvalContext): EvalResult<EngineValue> => {
    const condition = ctx.evaluate(nodeAt(args, 0));
    if (!condition.ok) return condition;
    if (typeof condition.value !== 'boolean') {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: `IF expected boolean condition, got ${typeof condition.value}`,
        },
      };
    }
    return ctx.evaluate(condition.value ? nodeAt(args, 1) : nodeAt(args, 2));
  },
};

export const coalesceDefinition: FunctionDefinition = {
  name: FunctionName.Coalesce,
  mode: FunctionMode.Lazy,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args: readonly ASTNode[], ctx: LazyEvalContext): EvalResult<EngineValue> => {
    for (const arg of args) {
      const result = ctx.evaluate(arg);
      if (!result.ok) return result;
      if (result.value !== null) return result;
    }
    return { ok: true, value: null };
  },
};

export const isNullDefinition: FunctionDefinition = {
  name: FunctionName.IsNull,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => ({ ok: true, value: valueAt(args, 0) === null }),
};

export const concatDefinition: FunctionDefinition = {
  name: FunctionName.Concat,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args) => {
    let result = '';
    for (const arg of args) {
      if (typeof arg !== 'string') {
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalTypeMismatch,
            message: `CONCAT expected strings, got ${typeof arg}`,
          },
        };
      }
      result += arg;
    }
    return { ok: true, value: result };
  },
};

export const containsDefinition: FunctionDefinition = {
  name: FunctionName.Contains,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args) => {
    const haystack = valueAt(args, 0);
    const needle = valueAt(args, 1);
    if (typeof haystack === 'string') {
      if (typeof needle !== 'string') return typeMismatch(FunctionName.Contains, needle, 'string');
      return { ok: true, value: haystack.includes(needle) };
    }
    if (!Array.isArray(haystack)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: `CONTAINS expected array as first argument, got ${typeof haystack}`,
        },
      };
    }
    return {
      ok: true,
      value: containsValue(haystack, needle),
    };
  },
};

type ScalarComparison = (left: unknown, right: unknown) => boolean;

function sameScalar(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || (left === 0 && right === 0);
}

export function containsValue(
  haystack: readonly unknown[],
  needle: unknown,
  compare: ScalarComparison = sameScalar,
): boolean {
  if (!Array.isArray(needle)) return haystack.some((item) => compare(item, needle));
  const memo: PairResults = new WeakMap();
  return haystack.some((item) => sameBuiltinValue(item, needle, compare, memo));
}

type PairResults = WeakMap<object, WeakMap<object, boolean | null>>;

export function sameBuiltinValue(
  left: unknown,
  right: unknown,
  compare: ScalarComparison = sameScalar,
  memo: PairResults = new WeakMap(),
): boolean {
  if (!Array.isArray(left) || !Array.isArray(right)) return compare(left, right);
  const stack: {
    a: readonly unknown[];
    b: readonly unknown[];
    results: WeakMap<object, boolean | null>;
    indices: readonly number[] | undefined;
    next: number;
  }[] = [];

  // A completed pair can depend on an open ancestor. Discard those
  // provisional matches if a later comparison disproves the ancestor.
  let provisional: typeof stack | undefined;
  function enter(a: readonly unknown[], b: readonly unknown[]): boolean {
    if (a === b) return true;
    if (a.length !== b.length) return false;
    let results = memo.get(a);
    if (!results) memo.set(a, (results = new WeakMap()));
    const known = results.get(b);
    if (known === null) {
      provisional ??= [];
      return true;
    }
    if (known !== undefined) return known;
    const indices = isLargeSparseArray(a) || isLargeSparseArray(b) ? ownArrayIndices(a) : undefined;
    if (indices && indices.length !== ownArrayIndices(b).length) {
      results.set(b, false);
      return false;
    }
    results.set(b, null);
    stack.push({ a, b, results, indices, next: 0 });
    return true;
  }

  if (!enter(left, right)) return false;
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const { a, b, indices } = frame;
    if (frame.next >= (indices?.length ?? a.length)) {
      frame.results.set(b, true);
      provisional?.push(frame);
      stack.pop();
      continue;
    }
    const i = indices?.[frame.next] ?? frame.next;
    frame.next++;
    if (Object.hasOwn(a, i) === Object.hasOwn(b, i)) {
      const ai = a[i];
      const bi = b[i];
      if (Array.isArray(ai) && Array.isArray(bi) ? enter(ai, bi) : compare(ai, bi)) continue;
    }
    for (const pair of provisional ?? []) pair.results.delete(pair.b);
    for (const open of stack) open.results.set(open.b, false);
    return false;
  }
  return true;
}

export function createElementIterationScope(baseScope: LazyEvalContext['scope']): Record<string, ValueNode> {
  const scope: Record<string, (typeof baseScope)[string]> = Object.create(null) as Record<
    string,
    (typeof baseScope)[string]
  >;
  for (const [key, value] of Object.entries(baseScope)) {
    if (key === '$item' || key.startsWith('$item.')) continue;
    scope[key] = value;
  }
  return scope;
}

export const sumIfDefinition: FunctionDefinition = {
  name: FunctionName.SumIf,
  mode: FunctionMode.Lazy,
  arity: { kind: ArityKind.Range, min: 2, max: 3 },
  evaluate: (args, ctx) => {
    const source = ctx.evaluate(nodeAt(args, 0));
    if (!source.ok) return source;
    if (!Array.isArray(source.value)) return typeMismatch(FunctionName.SumIf, source.value, 'array');
    let total = 0;
    const scope = createElementIterationScope(ctx.scope);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item };
      const predicate = ctx.evaluateIn(nodeAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean') return typeMismatch(FunctionName.SumIf, predicate.value, 'boolean');
      if (predicate.value !== true) continue;
      const selected =
        args.length === 3
          ? ctx.evaluateIn(nodeAt(args, 2), scope)
          : ({ ok: true, value: item } as EvalResult<EngineValue>);
      if (!selected.ok) return selected;
      if (typeof selected.value !== 'number') return typeMismatch(FunctionName.SumIf, selected.value, 'number');
      total += selected.value;
    }
    return numericResult(total);
  },
};

export const countIfDefinition: FunctionDefinition = {
  name: FunctionName.CountIf,
  mode: FunctionMode.Lazy,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args, ctx) => {
    const source = ctx.evaluate(nodeAt(args, 0));
    if (!source.ok) return source;
    if (!Array.isArray(source.value)) return typeMismatch(FunctionName.CountIf, source.value, 'array');
    let count = 0;
    const scope = createElementIterationScope(ctx.scope);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item };
      const predicate = ctx.evaluateIn(nodeAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean') return typeMismatch(FunctionName.CountIf, predicate.value, 'boolean');
      if (predicate.value === true) count++;
    }
    return numericResult(count);
  },
};

export const anyDefinition: FunctionDefinition = {
  name: FunctionName.Any,
  mode: FunctionMode.Lazy,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args, ctx) => {
    const source = ctx.evaluate(nodeAt(args, 0));
    if (!source.ok) return source;
    if (!Array.isArray(source.value)) return typeMismatch(FunctionName.Any, source.value, 'array');
    const scope = createElementIterationScope(ctx.scope);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item };
      const predicate = ctx.evaluateIn(nodeAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean') return typeMismatch(FunctionName.Any, predicate.value, 'boolean');
      if (predicate.value === true) return { ok: true, value: true };
    }
    return { ok: true, value: false };
  },
};

export const allDefinition: FunctionDefinition = {
  name: FunctionName.All,
  mode: FunctionMode.Lazy,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args, ctx) => {
    const source = ctx.evaluate(nodeAt(args, 0));
    if (!source.ok) return source;
    if (!Array.isArray(source.value)) return typeMismatch(FunctionName.All, source.value, 'array');
    const scope = createElementIterationScope(ctx.scope);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item };
      const predicate = ctx.evaluateIn(nodeAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean') return typeMismatch(FunctionName.All, predicate.value, 'boolean');
      if (predicate.value !== true) return { ok: true, value: false };
    }
    return { ok: true, value: true };
  },
};

export const lenDefinition: FunctionDefinition = {
  name: FunctionName.Len,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => {
    const value = valueAt(args, 0);
    if (typeof value === 'string' || Array.isArray(value)) return numericResult(value.length);
    return {
      ok: false,
      error: { code: ErrorCode.EvalTypeMismatch, message: 'LEN expected a string or array' },
    };
  },
};

export const trimDefinition: FunctionDefinition = {
  name: FunctionName.Trim,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => {
    const value = valueAt(args, 0);
    if (typeof value !== 'string') return typeMismatch(FunctionName.Trim, value, 'string');
    return { ok: true, value: value.trim() };
  },
};

export const matchDefinition: EagerFunctionDefinition = {
  name: FunctionName.Match,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args) => matchPattern(args[0], args[1]),
};

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function createStringTransformDefinition(name: FunctionName, transform: (value: string) => string): FunctionDefinition {
  return {
    name,
    mode: FunctionMode.Eager,
    arity: { kind: ArityKind.Exact, count: 1 },
    evaluate: (args) => {
      const value = valueAt(args, 0);
      if (typeof value !== 'string') return typeMismatch(name, value, 'string');
      return { ok: true, value: transform(value) };
    },
  };
}

export const textDefinition: FunctionDefinition = {
  name: FunctionName.Text,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 1 },
  evaluate: (args) => {
    const value = valueAt(args, 0);
    if (typeof value === 'string') return { ok: true, value };
    if (typeof value === 'boolean') return { ok: true, value: String(value) };
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) {
        return typeMismatch(FunctionName.Text, value, 'finite number, boolean, or string');
      }
      return { ok: true, value: Object.is(value, -0) ? '0' : String(value) };
    }
    return typeMismatch(FunctionName.Text, value, 'number, boolean, or string');
  },
};

export const upperDefinition: FunctionDefinition = createStringTransformDefinition(FunctionName.Upper, (value) =>
  value.toUpperCase(),
);

export const lowerDefinition: FunctionDefinition = createStringTransformDefinition(FunctionName.Lower, (value) =>
  value.toLowerCase(),
);

export const dateDiffDefinition: FunctionDefinition = {
  name: FunctionName.DateDiff,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args) => {
    const left = valueAt(args, 0);
    const right = valueAt(args, 1);
    if (typeof left !== 'string' || typeof right !== 'string') {
      return {
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch, message: 'DATE_DIFF expected two strings' },
      };
    }
    if (!isValidIsoDate(left) || !isValidIsoDate(right)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: 'DATE_DIFF received an invalid date',
        },
      };
    }
    const leftTime = Date.parse(`${left}T00:00:00Z`);
    const rightTime = Date.parse(`${right}T00:00:00Z`);
    return numericResult((leftTime - rightTime) / DateConstant.MsPerDay);
  },
};

export const dateAddDefinition: FunctionDefinition = {
  name: FunctionName.DateAdd,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args) => {
    const dateStr = valueAt(args, 0);
    const days = valueAt(args, 1);
    if (typeof dateStr !== 'string') {
      return typeMismatch(FunctionName.DateAdd, dateStr, 'string');
    }
    if (typeof days !== 'number') {
      return typeMismatch(FunctionName.DateAdd, days, 'number');
    }
    if (!isValidIsoDate(dateStr)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: `${FunctionName.DateAdd} received an invalid date`,
        },
      };
    }
    if (!Number.isSafeInteger(days)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: `${FunctionName.DateAdd} expected an integer day offset`,
        },
      };
    }
    const targetMs = Date.parse(`${dateStr}T00:00:00Z`) + days * DateConstant.MsPerDay;
    const shifted = new Date(targetMs);
    const year = shifted.getUTCFullYear();
    if (Number.isNaN(year) || year < 0 || year > 9999) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: `${FunctionName.DateAdd} resulting date is out of supported YYYY-MM-DD range`,
        },
      };
    }
    return { ok: true, value: formatUtcIsoDate(targetMs) };
  },
};

export const todayDefinition: FunctionDefinition = {
  name: FunctionName.Today,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 0 },
  pure: false,
  evaluate: (_args, runtime) => {
    const nowMs = runtime ? runtime.clock() : Date.now();
    if (!Number.isFinite(nowMs) || Number.isNaN(new Date(nowMs).getTime())) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: 'TODAY received an invalid timestamp from clock',
        },
      };
    }
    try {
      const formatted = runtime ? runtime.formatDate(nowMs) : formatUtcIsoDate(nowMs);
      return { ok: true, value: formatted };
    } catch {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArgument,
          message: `${FunctionName.Today} timestamp is out of supported YYYY-MM-DD range [0000, 9999]`,
        },
      };
    }
  },
};

export const allBuiltins: readonly FunctionDefinition[] = [
  decimalDefinition,
  toNumberDefinition,
  absDefinition,
  minDefinition,
  maxDefinition,
  roundDefinition,
  sumDefinition,
  countDefinition,
  avgDefinition,
  ifDefinition,
  coalesceDefinition,
  isNullDefinition,
  sqrtDefinition,
  powerDefinition,
  modDefinition,
  ceilDefinition,
  floorDefinition,
  concatDefinition,
  containsDefinition,
  sumIfDefinition,
  countIfDefinition,
  anyDefinition,
  allDefinition,
  lenDefinition,
  trimDefinition,
  matchDefinition,
  textDefinition,
  upperDefinition,
  lowerDefinition,
  dateDiffDefinition,
  dateAddDefinition,
  todayDefinition,
];

// ESM and CommonJS evaluate the module separately. Brand the callback itself so
// copied definitions retain their identity only while they keep the built-in implementation.
const BUILTIN_NAME = Symbol.for('welltaut.builtin.v1');
for (const { name, evaluate } of allBuiltins) {
  Object.defineProperty(evaluate, BUILTIN_NAME, { value: name });
}

export function isBuiltinEvaluator(
  name: string,
  evaluate: FunctionDefinition['evaluate'] | FunctionCallback | undefined,
): boolean {
  return evaluate !== undefined && Object.getOwnPropertyDescriptor(evaluate, BUILTIN_NAME)?.value === name;
}
