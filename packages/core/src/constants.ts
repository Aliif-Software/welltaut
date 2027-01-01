import * as AstNodeType from './ast-node-type';
import * as EngineLimit from './engine-limit';
import * as ErrorCode from './error-code';
import * as SchemaLintCode from './schema-lint-code';
// Single source of truth for AST node types
export { AstNodeType };

type AstNodeType = (typeof AstNodeType)[keyof typeof AstNodeType];

// Error codes
export { ErrorCode };

type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const CausePathLimit = {
  MaxCausesPerIssue: 8,
  MaxVisitedNodesPerIssue: 32,
  MaxVisitedNodesPerStatus: 512,
} as const;

export const TimeZone = {
  Utc: 'UTC',
} as const;
export type TimeZone = (typeof TimeZone)[keyof typeof TimeZone];

export const EvalPhase = {
  Compile: 'compile',
  Visibility: 'visibility',
  Evaluate: 'evaluate',
  Derive: 'derive',
} as const;
export type EvalPhase = (typeof EvalPhase)[keyof typeof EvalPhase];

export const DateConstant = {
  MsPerDay: 86_400_000,
  IsoYearLength: 4,
  IsoDatePartLength: 2,
} as const;

export const InvalidNumericDraftMessage = 'Enter a valid number';

export const ValidationRuleName = {
  Required: 'required',
  RequiredTrue: 'requiredTrue',
  Email: 'email',
  Async: 'async',
  Draft: 'draft',
  Unavailable: 'unavailable',
  Numeric: 'numeric',
} as const;
export type ValidationRuleName = (typeof ValidationRuleName)[keyof typeof ValidationRuleName];

export { SchemaLintCode };
type SchemaLintCode = (typeof SchemaLintCode)[keyof typeof SchemaLintCode];

export const ResetMode = {
  ToSchemaDefault: 'TO_SCHEMA_DEFAULT',
  Delete: 'DELETE',
} as const;
export type ResetMode = (typeof ResetMode)[keyof typeof ResetMode];

export const ResetScope = {
  Path: 'PATH',
  Subtree: 'SUBTREE',
} as const;
export type ResetScope = (typeof ResetScope)[keyof typeof ResetScope];

export const CommandOrigin = {
  User: 'USER',
  System: 'SYSTEM',
  Ai: 'AI',
} as const;
export type CommandOrigin = (typeof CommandOrigin)[keyof typeof CommandOrigin];

export const FieldMetadataKey = {
  Value: 'value',
  Rule: 'rule',
  Precision: 'precision',
  Validations: 'validations',
  Visibility: 'visibility',
} as const;
export type FieldMetadataKey = (typeof FieldMetadataKey)[keyof typeof FieldMetadataKey];

// Commands
export const CommandType = {
  SetValue: 'SET_VALUE',
  Delete: 'DELETE',
  Reset: 'RESET',
  PatchMetadata: 'PATCH_METADATA',
  AppendItem: 'APPEND_ITEM',
  RemoveItem: 'REMOVE_ITEM',
  MoveItem: 'MOVE_ITEM',
} as const;

export type CommandType = (typeof CommandType)[keyof typeof CommandType];

// History migration policies
export const MigrationPolicyKind = {
  Clear: 'clear',
  Transform: 'transform',
} as const;
export type MigrationPolicyKind = (typeof MigrationPolicyKind)[keyof typeof MigrationPolicyKind];

// Shared engine and adapter limits
export { EngineLimit };

export const RoundingMode = {
  HalfUp: 'half-up',
  HalfEven: 'half-even',
  Floor: 'floor',
  Ceil: 'ceil',
} as const;
export type RoundingMode = (typeof RoundingMode)[keyof typeof RoundingMode];

export const TransactionConstant = {
  PreviewId: 'preview',
} as const;
