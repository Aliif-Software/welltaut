import type { ActionCommand } from './command';
import type {
  WtSchema,
  EngineValue,
  EvalError,
  FieldValidationRule,
  Primitive,
  ValueNode,
} from './value';

/** A published value, including every nested array. Inputs remain mutable EngineValue objects. */
export type ReadonlyEngineValue = Primitive | readonly ReadonlyEngineValue[];

/** The same immutable result is shared by the caller, plugins and subscribers. */
export interface ChangeSet {
  readonly transactionId: string;
  readonly timestamp: number;
  readonly changes: Readonly<Record<string, ReadonlyEngineValue>>;
  readonly errors: Readonly<Record<string, Readonly<EvalError>>>;
  readonly deletedPaths: readonly string[];
  readonly visibilityChanges: Readonly<Record<string, boolean>>;
  /** A visibility evaluation failed, changed its diagnostics, or recovered (null). */
  readonly visibilityErrorChanges?: Readonly<Record<string, Readonly<EvalError> | null>>;
}

export interface ReadonlyEngineView {
  readonly isCompiled: boolean;
  getValue(path: string): ValueNode | undefined;
  isFieldVisible(path: string): boolean;
  explain(path: string): FieldExplanation;
}

export interface WtPlugin {
  readonly name: string;
  init(view: ReadonlyEngineView): void;
  onCompile?(schema: WtSchema, view: ReadonlyEngineView): void;
  deriveCommands?(command: ActionCommand, view: ReadonlyEngineView): readonly ActionCommand[];
  afterTransaction?(changeSet: ChangeSet, view: ReadonlyEngineView): void;
  onDestroy(): void;
}

/** Factory returning a fresh `WtPlugin` instance so replacement engines never share plugin state. */
export type WtPluginFactory = () => WtPlugin;

/** Either a concrete `WtPlugin` instance or a per-engine `WtPluginFactory`. */
export type WtPluginInput = WtPlugin | WtPluginFactory;

export interface CompileOptions {
  /** Explicit schema version stamped onto ExportedEngineState. */
  schemaVersion?: string;
  /** Defer unresolved calculation, visibility and validation field references to runtime. */
  allowUnresolvedDependencies?: boolean;
}

export interface IExecutionEngine {
  execute(commands: ActionCommand[]): ChangeSet;
}

/** Stable identity pairing a synthetic row key with its concrete engine index. */
export interface CollectionRowEntry {
  readonly key: string;
  readonly index: number;
}

/** Serialized engine state for persistence / rehydration after compile. */
export interface ExportedEngineState {
  version: 1;
  schemaVersion?: string;
  values: Record<string, EngineValue>;
  errors: Record<string, EvalError>;
  rowKeys?: Record<string, readonly CollectionRowEntry[]>;
}

/** Options for restoring exported engine state. */
export interface ImportStateOptions {
  readonly allowSchemaVersionMismatch?: boolean;
  /** Use schema defaults for missing input paths (defaults to true). */
  readonly applyDefaults?: boolean;
}

/** Diagnostic snapshot for a single field path. */
export interface FieldExplanation {
  path: string;
  exists: boolean;
  value?: EngineValue;
  error?: EvalError;
  rule?: string;
  dependencies: string[];
  dependents: string[];
  visibilityRule?: string;
  visible: boolean;
  validations: FieldValidationRule[];
}

/** Opt-in logger used by `WtEngine` and `WtValidation` instead of writing directly to `console`. */
export interface EngineLogger {
  warn?(message: string): void;
  error?(message: string, error?: unknown): void;
}

/** Opt-in per-transaction execution trace emitted to `EngineOptions.onTrace`. */
export interface EvaluationTraceEvent {
  readonly transactionId: string;
  readonly triggeredPaths: readonly string[];
  readonly executionPlan: readonly string[];
  readonly evaluatedPaths: readonly string[];
  readonly skippedNoOpCount: number;
  readonly durationMs: number;
  readonly visibilityErrors?: readonly EvalError[];
}
