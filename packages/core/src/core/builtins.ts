import { AstNodeType, DateConstant, EngineLimit, ErrorCode } from '../constants';
import type { ASTNode } from '../parser/ast';
import { roundDecimal } from '../precision/decimal';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  type EvalResult,
  type EngineValue,
  type ValueNode,
  type FunctionDefinition,
  type LazyEvalContext,
} from './model';
import { formatUtcIsoDate } from './runtime-clock';

function valueAt(args: readonly EngineValue[], index: number): EngineValue {
  const value = args[index];
  return value === undefined ? null : value;
}

function nodeAt(args: readonly ASTNode[], index: number): ASTNode {
  const node = args[index];
  if (node === undefined) {
    return { type: AstNodeType.Literal, value: null };
  }
  return node;
}

function numericResult(value: EngineValue): EvalResult<EngineValue> {
  return { ok: true, value: value === 0 ? 0 : value };
}

function typeMismatch(
  operation: string,
  value: EngineValue,
  expected: string,
): EvalResult<EngineValue> {
  return {
    ok: false,
    error: {
      code: ErrorCode.EvalTypeMismatch,
      message: `${operation} expected ${expected}, got ${typeof value}`,
    },
  };
}

type NumberCollection =
  | { readonly kind: 'values'; readonly values: number[] }
  | { readonly kind: 'error'; readonly error: EvalResult<EngineValue> };

function collectNumbers(args: readonly EngineValue[], operation: string): NumberCollection {
  const values: number[] = [];
  const add = (value: EngineValue): boolean => {
    if (value === null) return true;
    if (typeof value !== 'number') return false;
    values.push(value);
    return true;
  };
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        if (!add(item)) return { kind: 'error', error: typeMismatch(operation, item, 'number') };
      }
      continue;
    }
    if (!add(arg)) return { kind: 'error', error: typeMismatch(operation, arg, 'number') };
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
    if (
      typeof value !== 'string' ||
      value === '-0' ||
      !/^-?(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/.test(value)
    ) {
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

export const sumDefinition: FunctionDefinition = {
  name: FunctionName.Sum,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args) => {
    let total = 0;
    for (const arg of args) {
      if (arg === null) continue;
      if (typeof arg === 'number') {
        total += arg;
        continue;
      }
      if (!Array.isArray(arg)) {
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalTypeMismatch,
            message: `SUM expected numbers, got ${typeof arg}`,
          },
        };
      }
      for (const item of arg) {
        if (item === null) continue;
        if (typeof item !== 'number') {
          return {
            ok: false,
            error: {
              code: ErrorCode.EvalTypeMismatch,
              message: `SUM expected numbers, got ${typeof item} in array`,
            },
          };
        }
        total += item;
      }
    }
    return numericResult(total);
  },
};

export const countDefinition: FunctionDefinition = {
  name: FunctionName.Count,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args) => {
    let count = 0;
    for (const arg of args) {
      count += Array.isArray(arg) ? arg.length : 1;
    }
    return numericResult(count);
  },
};

export const avgDefinition: FunctionDefinition = {
  name: FunctionName.Avg,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args) => {
    let total = 0;
    let count = 0;
    for (const arg of args) {
      if (arg === null) continue;
      if (typeof arg === 'number') {
        total += arg;
        count++;
        continue;
      }
      if (!Array.isArray(arg)) {
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalTypeMismatch,
            message: `AVG expected numbers, got ${typeof arg}`,
          },
        };
      }
      for (const item of arg) {
        if (item === null) continue;
        if (typeof item !== 'number') {
          return {
            ok: false,
            error: {
              code: ErrorCode.EvalTypeMismatch,
              message: `AVG expected numbers, got ${typeof item} in array`,
            },
          };
        }
        total += item;
        count++;
      }
    }
    if (count === 0) return { ok: true, value: null };
    return numericResult(total / count);
  },
};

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
      value: haystack.some((item) => typeof item === typeof needle && item === needle),
    };
  },
};

export function createElementIterationScope(
  baseScope: LazyEvalContext['scope'],
): Record<string, ValueNode> {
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
    if (!Array.isArray(source.value))
      return typeMismatch(FunctionName.SumIf, source.value, 'array');
    let total = 0;
    const scope = createElementIterationScope(ctx.scope);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item };
      const predicate = ctx.evaluateIn(nodeAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean')
        return typeMismatch(FunctionName.SumIf, predicate.value, 'boolean');
      if (predicate.value !== true) continue;
      const selected =
        args.length === 3
          ? ctx.evaluateIn(nodeAt(args, 2), scope)
          : ({ ok: true, value: item } as EvalResult<EngineValue>);
      if (!selected.ok) return selected;
      if (typeof selected.value !== 'number')
        return typeMismatch(FunctionName.SumIf, selected.value, 'number');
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
    if (!Array.isArray(source.value))
      return typeMismatch(FunctionName.CountIf, source.value, 'array');
    let count = 0;
    const scope = createElementIterationScope(ctx.scope);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item };
      const predicate = ctx.evaluateIn(nodeAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean')
        return typeMismatch(FunctionName.CountIf, predicate.value, 'boolean');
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
      if (typeof predicate.value !== 'boolean')
        return typeMismatch(FunctionName.Any, predicate.value, 'boolean');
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
      if (typeof predicate.value !== 'boolean')
        return typeMismatch(FunctionName.All, predicate.value, 'boolean');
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

const MAX_MATCH_PATTERN_LENGTH = 200;
const MAX_MATCH_QUANTIFIER_BOUND = 100;
const MAX_MATCH_VARIABLE_REPEATS_PER_BRANCH = 3;
const MAX_MATCH_CHOICE_PATHS = 256;
const MAX_MATCH_CACHE_ENTRIES = 256;

interface RegexGroupFrame {
  variableRepeats: number;
  peak: number;
  choices: number;
  priorChoices: number;
  readonly firstRepeats: Set<string>;
  readonly lastRepeats: Set<string>;
  readonly priorBranchEnds: Set<string>;
  nullable: boolean;
  priorNullable: boolean;
  hasQuantifier: boolean;
  hasAlternation: boolean;
  readonly isLookaround: boolean;
}

function regexGroup(isLookaround = false): RegexGroupFrame {
  return {
    isLookaround,
    nullable: true,
    priorNullable: false,
    hasQuantifier: false,
    hasAlternation: false,
    variableRepeats: 0,
    peak: 0,
    choices: 1,
    priorChoices: 0,
    firstRepeats: new Set(),
    lastRepeats: new Set(),
    priorBranchEnds: new Set(),
  };
}

// Flagless MATCH consumes UTF-16 code units. Test only isolated, unquantified atoms over
// this fixed alphabet so escape, range and negated-class semantics agree with RegExp.
const UTF16_ALPHABET_SIZE = 0x10000;
let matchAlphabet: string | undefined;

function overlapsRepeat(left: ReadonlySet<string>, right: string): boolean {
  for (const atom of left) {
    if (atom === right || atom === '.' || right === '.') return true;
    if (atom.length === 1 && right.length === 1) continue;
    try {
      if (atom.length === 1) {
        if (new RegExp(right).test(atom)) return true;
      } else if (right.length === 1) {
        if (new RegExp(atom).test(right)) return true;
      } else {
        matchAlphabet ??= Array.from({ length: UTF16_ALPHABET_SIZE }, (_, i) =>
          String.fromCharCode(i),
        ).join('');
        if (new RegExp(`(?=${atom})${right}`).test(matchAlphabet)) return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

function recordRepeat(
  frame: RegexGroupFrame,
  atom: string,
  nullable: boolean,
  repeating: boolean,
): boolean {
  if (frame.nullable) frame.firstRepeats.add(atom);
  if (repeating) frame.variableRepeats += 1;
  else frame.choices *= 2;
  if (
    frame.variableRepeats > MAX_MATCH_VARIABLE_REPEATS_PER_BRANCH ||
    frame.choices > MAX_MATCH_CHOICE_PATHS ||
    overlapsRepeat(frame.lastRepeats, atom)
  ) {
    return false;
  }
  if (!nullable) frame.lastRepeats.clear();
  frame.lastRepeats.add(atom);
  frame.nullable &&= nullable;
  return true;
}

function readBraceQuantifier(
  pattern: string,
  start: number,
): {
  readonly end: number;
  readonly max: number;
  readonly nullable: boolean;
  readonly repeating: boolean;
  readonly variable: boolean;
  readonly tooLarge: boolean;
} | null {
  if (pattern[start] !== '{') return null;
  const isAsciiDigit = (char: string | undefined): boolean =>
    char !== undefined && char >= '0' && char <= '9';
  let cursor = start + 1;
  const minStart = cursor;
  while (cursor < pattern.length && isAsciiDigit(pattern[cursor])) {
    cursor += 1;
  }
  if (cursor === minStart) return null;
  const minVal = Number(pattern.slice(minStart, cursor));
  let maxVal = minVal;
  if (pattern[cursor] === ',') {
    cursor += 1;
    const maxStart = cursor;
    while (cursor < pattern.length && isAsciiDigit(pattern[cursor])) {
      cursor += 1;
    }
    maxVal =
      cursor === maxStart ? Number.POSITIVE_INFINITY : Number(pattern.slice(maxStart, cursor));
  }
  if (pattern[cursor] !== '}') return null;
  if (
    minVal > MAX_MATCH_QUANTIFIER_BOUND ||
    (Number.isFinite(maxVal) && maxVal > MAX_MATCH_QUANTIFIER_BOUND)
  ) {
    return {
      end: cursor,
      max: Number.POSITIVE_INFINITY,
      nullable: minVal === 0,
      repeating: true,
      variable: true,
      tooLarge: true,
    };
  }
  return {
    end: cursor,
    max: maxVal,
    nullable: minVal === 0,
    repeating: maxVal > 1,
    variable: minVal !== maxVal,
    tooLarge: false,
  };
}

function consumeQuantifierAfter(
  pattern: string,
  index: number,
): {
  readonly nextIndex: number;
  readonly variableRepeat: boolean;
  readonly nullable: boolean;
  readonly repeating: boolean;
  readonly variable: boolean;
  readonly tooLarge: boolean;
} | null {
  const ch = pattern[index];
  if (ch === '+' || ch === '*') {
    const lazy = pattern[index + 1] === '?' ? 1 : 0;
    return {
      nextIndex: index + 1 + lazy,
      variableRepeat: true,
      nullable: ch === '*',
      repeating: true,
      variable: true,
      tooLarge: false,
    };
  }
  if (ch === '?') {
    const lazy = pattern[index + 1] === '?' ? 1 : 0;
    return {
      nextIndex: index + 1 + lazy,
      variableRepeat: false,
      nullable: true,
      repeating: false,
      variable: true,
      tooLarge: false,
    };
  }
  if (ch === '{') {
    const brace = readBraceQuantifier(pattern, index);
    if (!brace) return null;
    const lazy = pattern[brace.end + 1] === '?' ? 1 : 0;
    return {
      nextIndex: brace.end + 1 + lazy,
      variableRepeat: brace.repeating && brace.variable,
      nullable: brace.nullable,
      repeating: brace.repeating,
      variable: brace.variable,
      tooLarge: brace.tooLarge,
    };
  }
  return null;
}

/**
 * Reject regex constructs known to trigger superlinear backtracking in JS RegExp engines: patterns
 * longer than 200 chars, nested/repeated groups containing quantifiers or alternations,
 * backreferences, quantified lookarounds, overlapping repeats and excessive branch counts.
 */
function isSafeRegexPattern(pattern: string): boolean {
  const stack = [regexGroup()];
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    const frame = stack.at(-1);
    if (!frame) return false;
    if (ch === '(') {
      let isLookaround = false;
      if (pattern[i + 1] === '?') {
        const mod = pattern[i + 2];
        const mod2 = pattern[i + 3];
        if (mod === '=' || mod === '!') {
          isLookaround = true;
          i += 2;
        } else if (mod === '<' && (mod2 === '=' || mod2 === '!')) {
          isLookaround = true;
          i += 3;
        } else if (mod === ':') {
          i += 2;
        } else if (mod === '<') {
          const end = pattern.indexOf('>', i + 3);
          if (end < 0) return false;
          i = end;
        } else {
          return false;
        }
      }
      stack.push(regexGroup(isLookaround));
      continue;
    }
    if (ch === '|') {
      frame.hasAlternation = true;
      frame.priorChoices += frame.choices;
      frame.choices = 1;
      frame.peak = Math.max(frame.peak, frame.variableRepeats);
      frame.variableRepeats = 0;
      frame.priorNullable ||= frame.nullable;
      frame.nullable = true;
      for (const last of frame.lastRepeats) frame.priorBranchEnds.add(last);
      frame.lastRepeats.clear();
      continue;
    }
    if (ch === ')') {
      const closed = stack.pop();
      const parent = stack.at(-1);
      if (!closed || !parent) return false;
      const quant = consumeQuantifierAfter(pattern, i + 1);
      if (quant?.tooLarge || (quant && closed.isLookaround)) return false;
      if (quant?.repeating && (closed.hasQuantifier || closed.hasAlternation)) return false;
      // Alternatives add paths, sequential groups multiply them. Count lookarounds too,
      // and include the skip path for an optional group.
      const optional = quant?.variable && !quant.repeating;
      parent.choices *= closed.priorChoices + closed.choices + (optional ? 1 : 0);
      if (parent.choices > MAX_MATCH_CHOICE_PATHS) return false;
      parent.variableRepeats += Math.max(closed.peak, closed.variableRepeats);
      if (parent.variableRepeats > MAX_MATCH_VARIABLE_REPEATS_PER_BRANCH) return false;
      parent.hasQuantifier ||= closed.hasQuantifier || Boolean(quant?.repeating || quant?.variable);
      parent.hasAlternation ||= closed.hasAlternation;
      const nullable =
        closed.isLookaround || closed.nullable || closed.priorNullable || Boolean(quant?.nullable);
      if (quant?.variableRepeat) {
        // A repeated group can contain multiple characters. Conservatively assume overlap.
        if (!recordRepeat(parent, '.', nullable, true)) return false;
      } else {
        for (const first of closed.firstRepeats) {
          if (overlapsRepeat(parent.lastRepeats, first)) return false;
          if (parent.nullable) parent.firstRepeats.add(first);
        }
        if (!nullable) parent.lastRepeats.clear();
        for (const last of closed.priorBranchEnds) parent.lastRepeats.add(last);
        for (const last of closed.lastRepeats) parent.lastRepeats.add(last);
        parent.nullable &&= nullable;
      }
      if (quant) i = quant.nextIndex - 1;
      continue;
    }

    // Consume one complete atom before looking for its quantifier. Optional atoms and
    // zero-width assertions leave the preceding repeats reachable.
    if (ch === '^' || ch === '$') continue;
    const start = i;
    if (ch === '\\') {
      const next = pattern[++i];
      if (!next || (next >= '1' && next <= '9') || next === 'k') return false;
      if (next === 'b' || next === 'B') continue;
      if (next === 'x' || next === 'u') {
        const digits = next === 'x' ? 2 : 4;
        const hex = pattern.slice(i + 1, i + 1 + digits);
        if (hex.length !== digits || !/^[a-fA-F0-9]+$/.test(hex)) return false;
        i += digits;
      } else if (next === 'c') {
        if (!/^[a-zA-Z]$/.test(pattern[++i] ?? '')) return false;
      } else if (next === '0' && /\d/.test(pattern[i + 1] ?? '')) return false;
    } else if (ch === '[') {
      i += 1;
      while (i < pattern.length && pattern[i] !== ']') {
        i += pattern[i] === '\\' ? 2 : 1;
      }
      if (i >= pattern.length) return false;
    } else if (consumeQuantifierAfter(pattern, i)) return false;

    const quant = consumeQuantifierAfter(pattern, i + 1);
    if (quant?.tooLarge) return false;
    if (quant?.variable) {
      if (!recordRepeat(frame, pattern.slice(start, i + 1), quant.nullable, quant.repeating))
        return false;
    } else if (!quant?.nullable) {
      frame.lastRepeats.clear();
      frame.nullable = false;
    }
    if (quant) {
      frame.hasQuantifier ||= quant.repeating || quant.variable;
      i = quant.nextIndex - 1;
    }
  }
  return stack.length === 1;
}

// Flagless expressions have no mutable match position. Never retain oversized keys.
type MatchPattern = RegExp | 'unsafe' | 'invalid';
const matchPatterns = new Map<string, MatchPattern>();

function compileMatchPattern(pattern: string): MatchPattern {
  if (pattern.length > MAX_MATCH_PATTERN_LENGTH) return 'unsafe';
  const cached = matchPatterns.get(pattern);
  if (cached !== undefined) return cached;
  let result: MatchPattern = 'unsafe';
  if (isSafeRegexPattern(pattern)) {
    try {
      result = new RegExp(pattern);
    } catch {
      result = 'invalid';
    }
  }
  if (matchPatterns.size >= MAX_MATCH_CACHE_ENTRIES) {
    const oldest = matchPatterns.keys().next();
    if (!oldest.done) matchPatterns.delete(oldest.value);
  }
  matchPatterns.set(pattern, result);
  return result;
}

export const matchDefinition: FunctionDefinition = {
  name: FunctionName.Match,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Exact, count: 2 },
  evaluate: (args) => {
    const value = valueAt(args, 0);
    const pattern = valueAt(args, 1);
    if (typeof value !== 'string' || typeof pattern !== 'string') {
      return {
        ok: false,
        error: { code: ErrorCode.EvalTypeMismatch, message: 'MATCH expected two strings' },
      };
    }
    const compiled = compileMatchPattern(pattern);
    if (compiled === 'unsafe') {
      return {
        ok: false,
        error: { code: ErrorCode.EvalInvalidArgument, message: 'MATCH received an unsafe pattern' },
      };
    }
    try {
      if (compiled !== 'invalid') return { ok: true, value: compiled.test(value) };
    } catch {
      // Some runtimes defer compilation until the first test.
    }
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalInvalidArgument,
        message: 'MATCH received an invalid pattern',
      },
    };
  },
};

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function createStringTransformDefinition(
  name: FunctionName,
  transform: (value: string) => string,
): FunctionDefinition {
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

export const upperDefinition: FunctionDefinition = createStringTransformDefinition(
  FunctionName.Upper,
  (value) => value.toUpperCase(),
);

export const lowerDefinition: FunctionDefinition = createStringTransformDefinition(
  FunctionName.Lower,
  (value) => value.toLowerCase(),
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
