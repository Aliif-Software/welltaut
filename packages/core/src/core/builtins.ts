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
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        const error = add(item);
        if (error !== null) return { kind: 'error', error };
      }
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

/** COUNT skips null scalars and null entries in each array argument. */
export function countValues(args: readonly unknown[]): number {
  let count = 0;
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) if (item !== null) count++;
    } else if (arg !== null) count++;
  }
  return count;
}

export const countDefinition: FunctionDefinition = {
  name: FunctionName.Count,
  mode: FunctionMode.Eager,
  arity: { kind: ArityKind.Variadic, min: 1 },
  evaluate: (args) => numericResult(countValues(args)),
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
const MAX_MATCH_BRIDGE_SETS = 16;

interface EntryRepeat {
  readonly atom: string;
  readonly bridges: readonly string[];
}

interface RegexGroupFrame {
  readonly contentStart: number;
  variableRepeats: number;
  peak: number;
  choices: number;
  priorChoices: number;
  readonly entryRepeats: EntryRepeat[];
  readonly lastRepeats: Set<string>;
  readonly bridgedRepeats: Map<string, string[][]>;
  readonly priorBranchEnds: Set<string>;
  readonly priorBranchBridged: Map<string, string[][]>;
  entryBridges: string[];
  passThroughBridges: string[][];
  nullable: boolean;
  priorNullable: boolean;
  hasQuantifier: boolean;
  hasAlternation: boolean;
  readonly isLookaround: boolean;
}

function regexGroup(contentStart = 0, isLookaround = false): RegexGroupFrame {
  return {
    contentStart,
    isLookaround,
    nullable: true,
    priorNullable: false,
    hasQuantifier: false,
    hasAlternation: false,
    variableRepeats: 0,
    peak: 0,
    choices: 1,
    priorChoices: 0,
    entryRepeats: [],
    lastRepeats: new Set(),
    bridgedRepeats: new Map(),
    priorBranchEnds: new Set(),
    priorBranchBridged: new Map(),
    entryBridges: [],
    passThroughBridges: [],
  };
}

// Flagless MATCH consumes UTF-16 code units. Test only isolated, unquantified atoms over
// this fixed alphabet so escape, range and negated-class semantics agree with RegExp.
const UTF16_ALPHABET_SIZE = 0x10000;
let matchAlphabet: string | undefined;

function atomsOverlap(left: string, right: string): boolean {
  if (left === right || left === '.' || right === '.') return true;
  if (left.length === 1 && right.length === 1) return false;
  try {
    if (left.length === 1) return new RegExp(right).test(left);
    if (right.length === 1) return new RegExp(left).test(right);
    matchAlphabet ??= Array.from({ length: UTF16_ALPHABET_SIZE }, (_, i) =>
      String.fromCharCode(i),
    ).join('');
    return new RegExp(`(?=${left})${right}`).test(matchAlphabet);
  } catch {
    return true;
  }
}

function addBridgeSet(target: Map<string, string[][]>, rep: string, bridges: string[]): void {
  const existing = target.get(rep);
  if (!existing) {
    target.set(rep, [bridges]);
    return;
  }
  if (existing.length === 1 && existing[0]?.length === 0) return;
  if (bridges.length === 0 || existing.length >= MAX_MATCH_BRIDGE_SETS) {
    target.set(rep, [[]]);
    return;
  }
  existing.push(bridges);
}

function mergeBridgeMaps(
  target: Map<string, string[][]>,
  source: ReadonlyMap<string, string[][]>,
): void {
  for (const [rep, sets] of source) {
    for (const bridges of sets) {
      addBridgeSet(target, rep, [...bridges]);
    }
  }
}

function unionBridgeAtoms(left: readonly string[], right: readonly string[]): string[] {
  const merged = [...left];
  for (const atom of right) {
    if (!merged.includes(atom)) merged.push(atom);
  }
  return merged;
}

function advanceRepeatsAcross(
  lastRepeats: ReadonlySet<string>,
  bridgedRepeats: ReadonlyMap<string, string[][]>,
  passBridges: readonly (readonly string[])[],
): Map<string, string[][]> {
  const next = new Map<string, string[][]>();
  for (const step of passBridges) {
    for (const [rep, existingSets] of bridgedRepeats) {
      if (!step.every((atom) => atomsOverlap(rep, atom))) continue;
      for (const existing of existingSets) {
        addBridgeSet(next, rep, unionBridgeAtoms(existing, step));
      }
    }
    for (const rep of lastRepeats) {
      if (!step.every((atom) => atomsOverlap(rep, atom))) continue;
      addBridgeSet(next, rep, [...step]);
    }
  }
  return next;
}

function conflictsWithActiveRepeats(
  frame: RegexGroupFrame,
  atom: string,
  bridges: readonly string[],
): boolean {
  for (const rep of frame.lastRepeats) {
    if (
      atomsOverlap(rep, atom) &&
      bridges.every((bridge) => atomsOverlap(rep, bridge) && atomsOverlap(bridge, atom))
    ) {
      return true;
    }
  }
  for (const [rep, bridgeSets] of frame.bridgedRepeats) {
    if (!atomsOverlap(rep, atom)) continue;
    if (!bridges.every((bridge) => atomsOverlap(rep, bridge) && atomsOverlap(bridge, atom))) {
      continue;
    }
    if (bridgeSets.some((existing) => existing.every((bridge) => atomsOverlap(bridge, atom)))) {
      return true;
    }
  }
  return false;
}

function recordPassThroughBridge(frame: RegexGroupFrame, bridges: readonly string[]): void {
  if (frame.passThroughBridges.length === 1 && frame.passThroughBridges[0]?.length === 0) return;
  if (bridges.length === 0 || frame.passThroughBridges.length >= MAX_MATCH_BRIDGE_SETS) {
    frame.passThroughBridges = [[]];
    return;
  }
  frame.passThroughBridges.push([...bridges]);
}

function recordRepeat(
  frame: RegexGroupFrame,
  atom: string,
  nullable: boolean,
  repeating: boolean,
): boolean {
  if (repeating) frame.variableRepeats += 1;
  if (
    frame.variableRepeats > MAX_MATCH_VARIABLE_REPEATS_PER_BRANCH ||
    frame.priorChoices + frame.choices > MAX_MATCH_CHOICE_PATHS ||
    conflictsWithActiveRepeats(frame, atom, [])
  ) {
    return false;
  }
  frame.entryRepeats.push({ atom, bridges: [...frame.entryBridges] });
  if (!nullable) {
    // conflictsWithActiveRepeats already proved atom is disjoint from frame.lastRepeats.
    const advanced = advanceRepeatsAcross(new Set(), frame.bridgedRepeats, [[atom]]);
    frame.lastRepeats.clear();
    frame.bridgedRepeats.clear();
    mergeBridgeMaps(frame.bridgedRepeats, advanced);
    if (!frame.entryBridges.includes(atom)) frame.entryBridges.push(atom);
  }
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
      stack.push(regexGroup(i + 1, isLookaround));
      continue;
    }
    if (ch === '|') {
      frame.hasAlternation = true;
      frame.priorChoices += frame.choices;
      frame.choices = 1;
      if (frame.priorChoices + frame.choices > MAX_MATCH_CHOICE_PATHS) return false;
      frame.peak = Math.max(frame.peak, frame.variableRepeats);
      frame.variableRepeats = 0;
      frame.priorNullable ||= frame.nullable;
      frame.nullable = true;
      recordPassThroughBridge(frame, frame.entryBridges);
      frame.entryBridges = [];
      for (const last of frame.lastRepeats) frame.priorBranchEnds.add(last);
      frame.lastRepeats.clear();
      mergeBridgeMaps(frame.priorBranchBridged, frame.bridgedRepeats);
      frame.bridgedRepeats.clear();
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
      const optional = quant?.variable === true && quant.repeating === false;
      parent.choices *= closed.priorChoices + closed.choices + (optional ? 1 : 0);
      if (parent.priorChoices + parent.choices > MAX_MATCH_CHOICE_PATHS) return false;
      parent.variableRepeats += Math.max(closed.peak, closed.variableRepeats);
      if (parent.variableRepeats > MAX_MATCH_VARIABLE_REPEATS_PER_BRANCH) return false;
      parent.hasQuantifier ||= closed.hasQuantifier || Boolean(quant?.repeating || quant?.variable);
      parent.hasAlternation ||= closed.hasAlternation;
      const nullable =
        closed.isLookaround || closed.nullable || closed.priorNullable || Boolean(quant?.nullable);
      // A multi-atom optional group keeps both its skip path and its literal bridges.
      const first = closed.entryBridges[0];
      const singleAtom = first?.length === i - closed.contentStart;
      const optionalAtom =
        optional && closed.isLookaround === false && closed.entryRepeats.length === 0 && singleAtom;
      if (quant?.variableRepeat || optionalAtom) {
        const atom = singleAtom ? first : '.';
        if (recordRepeat(parent, atom, nullable, quant.variableRepeat) === false) return false;
      } else {
        for (const entry of closed.entryRepeats) {
          if (conflictsWithActiveRepeats(parent, entry.atom, entry.bridges)) return false;
          parent.entryRepeats.push({
            atom: entry.atom,
            bridges: unionBridgeAtoms(parent.entryBridges, entry.bridges),
          });
        }
        recordPassThroughBridge(closed, closed.entryBridges);
        const closedEnds = new Set(closed.priorBranchEnds);
        for (const last of closed.lastRepeats) closedEnds.add(last);
        const closedBridged = new Map<string, string[][]>();
        mergeBridgeMaps(closedBridged, closed.priorBranchBridged);
        mergeBridgeMaps(closedBridged, closed.bridgedRepeats);

        if (!nullable) {
          const advanced = advanceRepeatsAcross(
            parent.lastRepeats,
            parent.bridgedRepeats,
            closed.passThroughBridges,
          );
          parent.lastRepeats.clear();
          parent.bridgedRepeats.clear();
          mergeBridgeMaps(parent.bridgedRepeats, advanced);
          const firstPass = closed.passThroughBridges[0];
          if (closed.passThroughBridges.length === 1 && firstPass !== undefined) {
            parent.entryBridges = unionBridgeAtoms(parent.entryBridges, firstPass);
          } else if (firstPass !== undefined) {
            const common = firstPass.filter((atom) =>
              closed.passThroughBridges.every((branch) => branch.includes(atom)),
            );
            parent.entryBridges = unionBridgeAtoms(parent.entryBridges, common);
          }
        } else if (!closed.isLookaround) {
          const advanced = advanceRepeatsAcross(
            parent.lastRepeats,
            parent.bridgedRepeats,
            closed.passThroughBridges,
          );
          mergeBridgeMaps(parent.bridgedRepeats, advanced);
        }
        if (!closed.isLookaround) {
          for (const last of closedEnds) parent.lastRepeats.add(last);
          mergeBridgeMaps(parent.bridgedRepeats, closedBridged);
        }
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

    const atom = pattern.slice(start, i + 1);
    const quant = consumeQuantifierAfter(pattern, i + 1);
    if (quant?.tooLarge) return false;
    if (quant?.variable) {
      // Optional groups already counted their skip path when the group closed.
      if (quant.repeating === false) frame.choices *= 2;
      if (!recordRepeat(frame, atom, quant.nullable, quant.repeating)) return false;
    } else if (!quant?.nullable) {
      const advanced = advanceRepeatsAcross(frame.lastRepeats, frame.bridgedRepeats, [[atom]]);
      frame.lastRepeats.clear();
      frame.bridgedRepeats.clear();
      mergeBridgeMaps(frame.bridgedRepeats, advanced);
      if (!frame.entryBridges.includes(atom)) frame.entryBridges.push(atom);
      frame.nullable = false;
    }
    if (quant) {
      frame.hasQuantifier ||= quant.repeating || quant.variable;
      i = quant.nextIndex - 1;
    }
  }
  const root = stack[0];
  return (
    stack.length === 1 &&
    root !== undefined &&
    root.priorChoices + root.choices <= MAX_MATCH_CHOICE_PATHS
  );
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

// ESM and CommonJS evaluate the module separately. Brand the callback itself so
// copied definitions retain their identity only while they keep the built-in implementation.
const BUILTIN_NAME = Symbol.for('welltaut.builtin.v1');
for (const { name, evaluate } of allBuiltins) {
  Object.defineProperty(evaluate, BUILTIN_NAME, { value: name });
}

export function isBuiltinEvaluator(
  name: string,
  evaluate: FunctionDefinition['evaluate'] | undefined,
): boolean {
  return evaluate !== undefined && BUILTIN_NAME in evaluate && evaluate[BUILTIN_NAME] === name;
}
