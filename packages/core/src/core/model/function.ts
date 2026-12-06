import type { ASTNode } from '../../parser/ast';
import type { EvalResult, EngineValue, ValueNode } from './value';

export const ArityKind = {
  Exact: 'exact',
  Range: 'range',
  Variadic: 'variadic',
} as const;
export type ArityKind = (typeof ArityKind)[keyof typeof ArityKind];

export const FunctionMode = {
  Eager: 'eager',
  Lazy: 'lazy',
} as const;
export type FunctionMode = (typeof FunctionMode)[keyof typeof FunctionMode];

export const FunctionName = {
  Decimal: 'DECIMAL',
  ToNumber: 'TO_NUMBER',
  Abs: 'ABS',
  Min: 'MIN',
  Max: 'MAX',
  Round: 'ROUND',
  Sum: 'SUM',
  Count: 'COUNT',
  Avg: 'AVG',
  If: 'IF',
  Coalesce: 'COALESCE',
  IsNull: 'IS_NULL',
  Sqrt: 'SQRT',
  Power: 'POWER',
  Mod: 'MOD',
  Ceil: 'CEIL',
  Floor: 'FLOOR',
  Concat: 'CONCAT',
  Contains: 'CONTAINS',
  SumIf: 'SUM_IF',
  CountIf: 'COUNT_IF',
  Any: 'ANY',
  All: 'ALL',
  Len: 'LEN',
  Trim: 'TRIM',
  Match: 'MATCH',
  Text: 'TEXT',
  Upper: 'UPPER',
  Lower: 'LOWER',
  DateDiff: 'DATE_DIFF',
  DateAdd: 'DATE_ADD',
  Today: 'TODAY',
} as const;
export type FunctionName = (typeof FunctionName)[keyof typeof FunctionName];

export type FunctionArity =
  | { readonly kind: typeof ArityKind.Exact; readonly count: number }
  | { readonly kind: typeof ArityKind.Range; readonly min: number; readonly max: number }
  | { readonly kind: typeof ArityKind.Variadic; readonly min: number };

export interface EvalRuntimeContext {
  readonly clock: () => number;
  readonly timeZone: string;
  readonly formatDate: (epochMs: number) => string;
}

export interface LazyEvalContext {
  readonly scope: Readonly<Record<string, ValueNode>>;
  readonly runtime: EvalRuntimeContext;
  evaluate(node: ASTNode): EvalResult<EngineValue>;
  evaluateIn(node: ASTNode, scope: Readonly<Record<string, ValueNode>>): EvalResult<EngineValue>;
}

interface BaseFunctionDefinition {
  readonly name: string;
  readonly arity: FunctionArity;
  readonly pure?: boolean;
}

export interface EagerFunctionDefinition extends BaseFunctionDefinition {
  readonly mode: typeof FunctionMode.Eager;
  evaluate(args: readonly EngineValue[], runtime?: EvalRuntimeContext): EvalResult<EngineValue>;
}

export interface LazyFunctionDefinition extends BaseFunctionDefinition {
  readonly mode: typeof FunctionMode.Lazy;
  evaluate(args: readonly ASTNode[], ctx: LazyEvalContext): EvalResult<EngineValue>;
}

export type FunctionDefinition = EagerFunctionDefinition | LazyFunctionDefinition;

export type FunctionCallback = (args: EngineValue[]) => EngineValue | EvalResult<EngineValue>;

export interface FunctionRegistrationOptions {
  readonly pure?: boolean;
}

export interface WtFunctionRegistration {
  readonly name: string;
  readonly arity: FunctionArity;
  readonly evaluate: FunctionCallback;
  readonly pure?: boolean;
}

export interface IFunctionRegistryView {
  get(name: string): FunctionDefinition | undefined;
  isFrozen(): boolean;
}
