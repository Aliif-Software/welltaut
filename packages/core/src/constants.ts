// Single source of truth for AST node types
export const AstNodeType = {
  Literal: 'Literal',
  Identifier: 'Identifier',
  UnaryExpression: 'UnaryExpression',
  BinaryExpression: 'BinaryExpression',
  MemberExpression: 'MemberExpression',
  IndexExpression: 'IndexExpression',
  WildcardExpression: 'WildcardExpression',
  CallExpression: 'CallExpression',
  ConditionalExpression: 'ConditionalExpression',
} as const;

export type AstNodeType = (typeof AstNodeType)[keyof typeof AstNodeType];

// Error codes
export const ErrorCode = {
  CompileUndefinedIdentifier: 'COMPILE_UNDEFINED_IDENTIFIER',
  CompileCycleDetected: 'COMPILE_CYCLE_DETECTED',
  CompileInvalidSyntax: 'COMPILE_INVALID_SYNTAX',
  CompileInvalidMetadata: 'COMPILE_INVALID_METADATA',
  EvalTypeMismatch: 'EVAL_TYPE_MISMATCH',
  EvalDivisionByZero: 'EVAL_DIVISION_BY_ZERO',
  EvalNullAccess: 'EVAL_NULL_ACCESS',
  EvalOutOfBounds: 'EVAL_OUT_OF_BOUNDS',
  EvalUndefinedRuntimeValue: 'EVAL_UNDEFINED_RUNTIME_VALUE',
  EvalUnknownFunction: 'EVAL_UNKNOWN_FUNCTION',
  EvalInvalidArguments: 'EVAL_INVALID_ARGUMENTS',
  EvalInvalidArgument: 'EVAL_INVALID_ARGUMENT',
  EvalNullOperand: 'EVAL_NULL_OPERAND',
  EvalNumericOverflow: 'EVAL_NUMERIC_OVERFLOW',
  ParseMaxDepthExceeded: 'PARSE_MAX_DEPTH_EXCEEDED',
  MaxDerivationPassesExceeded: 'MAX_DERIVATION_PASSES_EXCEEDED',
  ReentrantTransaction: 'REENTRANT_TRANSACTION',
  HistorySchemaVersionMismatch: 'HISTORY_SCHEMA_VERSION_MISMATCH',
  UndoInsideBatch: 'WT_UNDO_INSIDE_BATCH',
  RedoInsideBatch: 'WT_REDO_INSIDE_BATCH',
  RecompileInsideBatch: 'WT_RECOMPILE_INSIDE_BATCH',
  EngineNotCompiled: 'WT_ENGINE_NOT_COMPILED',
  UnsupportedStateVersion: 'WT_UNSUPPORTED_STATE_VERSION',
  TransactionAlreadyActive: 'WT_TRANSACTION_ALREADY_ACTIVE',
  NoActiveTransaction: 'WT_NO_ACTIVE_TRANSACTION',
  ReadOnlyBlackboard: 'WT_READONLY_BLACKBOARD',
  RegistryFrozen: 'WT_REGISTRY_FROZEN',
  DuplicateFunction: 'WT_DUPLICATE_FUNCTION',
  InvalidValidatorName: 'WT_INVALID_VALIDATOR_NAME',
  MigrationError: 'WT_MIGRATION_ERROR',
  InvalidSchemaVersion: 'WT_INVALID_SCHEMA_VERSION',
  SchemaVersionMismatch: 'WT_SCHEMA_VERSION_MISMATCH',
  InvalidTimeZone: 'WT_INVALID_TIME_ZONE',
  InvalidCommand: 'WT_INVALID_COMMAND',
  PreviewValidator: 'WT_PREVIEW_VALIDATOR',
  ReadOnlyComputedField: 'WT_READONLY_COMPUTED_FIELD',
  CollectionLimitExceeded: 'WT_COLLECTION_LIMIT_EXCEEDED',
  MaxDerivedCommandsExceeded: 'WT_MAX_DERIVED_COMMANDS_EXCEEDED',
  MaxHiddenResetPassesExceeded: 'MAX_HIDDEN_RESET_PASSES_EXCEEDED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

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

export const SchemaLintCode = {
  CycleDetected: 'CYCLE_DETECTED',
  UnusedComputed: 'UNUSED_COMPUTED',
  EmptyRule: 'EMPTY_RULE',
  PatternInvalid: 'PATTERN_INVALID',
  PatternLimit: 'PATTERN_LIMIT',
  InvalidRuleSyntax: 'INVALID_RULE_SYNTAX',
  UndefinedDependency: 'UNDEFINED_DEPENDENCY',
  EmptyVisibility: 'EMPTY_VISIBILITY',
  InvalidVisibilitySyntax: 'INVALID_VISIBILITY_SYNTAX',
  EmptyValidation: 'EMPTY_VALIDATION',
  InvalidValidationSyntax: 'INVALID_VALIDATION_SYNTAX',
  ImpureFunctionCall: 'IMPURE_FUNCTION_CALL',
  NonDecimalRound: 'NON_DECIMAL_ROUND',
  UnroundedDecimalDivision: 'UNROUNDED_DECIMAL_DIVISION',
  InvalidCollectionField: 'INVALID_COLLECTION_FIELD',
  InvalidGroupField: 'INVALID_GROUP_FIELD',
  InvalidFieldMetadata: 'INVALID_FIELD_METADATA',
  InvalidDefaultValue: 'INVALID_DEFAULT_VALUE',
  InvalidPrecision: 'INVALID_PRECISION',
  InvalidVisibilityBehavior: 'INVALID_VISIBILITY_BEHAVIOR',
  InvalidPath: 'INVALID_PATH',
  ForbiddenProtoSegment: 'FORBIDDEN_PROTO_SEGMENT',
  RedundantFieldValue: 'REDUNDANT_FIELD_VALUE',
} as const;
export type SchemaLintCode = (typeof SchemaLintCode)[keyof typeof SchemaLintCode];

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
export const EngineLimit = {
  MaxDerivationPasses: 10,
  MaxHiddenResetPasses: 10,
  MaxReentrantQueueDepth: 64,
  MaxCollectionRows: 100_000,
  MaxTotalCollectionRows: 100_000,
  MaxCollectionIndex: 1_000_000,
  MaxDerivedCommands: 256,
  MaxEngineHistoryDepth: 50,
  MaxExpressionDepth: 100,
  MaxSchemaDepth: 256,
  MaxSchemaFields: 100_000,
  MaxRoundDigits: 15,
  MaxDecimalPrecisionDigits: 1000,
  MaxDecimalInputDigits: 64,
  MaxDecimalScale: 36,
  MaxDecimalIntermediateDigits: 128,
  DefaultDecimalExponentMagnitude: 100,
  DecimalDivisionScale: 34,
  MaxDecimalExponentMagnitude: 1000,
  AsyncValidationDebounceMs: 300,
  AsyncValidationTimeoutMs: 5000,
  MaxRemoteValidationBodyBytes: 1_048_576,
} as const;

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
