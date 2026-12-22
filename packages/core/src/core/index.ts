// Core types and interfaces
export * from './model';

export type { PatternProblem, PatternCheck } from './pattern-limits';
export { checkPattern } from './pattern-parser';
export { testPattern } from './pattern-engine';

// Core implementations
export { InMemoryBlackboard } from './blackboard';
export { TransactionCoordinator } from './transaction';
export type { ITransactionCoordinator } from './transaction';
export { FunctionRegistry } from './registry';
export type { IFunctionRegistry } from './registry';
export { allBuiltins } from './builtins';
export { WtEngine } from './engine';
export { toStructuredData } from './structured-data';
export { importStructuredData } from './structured-import';
export type { EngineOptions } from './engine';
export { WtProtocolError } from './errors';
export type { EngineErrorCode } from './errors';
export { EngineHistory } from './history';
export type { EngineHistoryOptions, HistorySnapshot, MigrationPolicy } from './history';
export { applyMigrations, ensureDefault, migrateLegacyDecimalState, renamePath } from './migration';
export type { MigrationResult, SchemaMigration } from './migration';
