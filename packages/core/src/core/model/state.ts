import type { StateVersion } from '../state-version';
import type { ActionCommand } from './command';
import type { WtSchema, EngineValue, EvalError, FieldValidationRule, Primitive, ValueNode } from './value';

/** A published value, including every nested array. Inputs remain mutable EngineValue objects. */
export type ReadonlyEngineValue = Primitive | readonly ReadonlyEngineValue[];

/** The same immutable result is shared by the caller, plugins and subscribers. */
export interface ChangeSet {
  readonly transactionId: string;
  readonly timestamp: number;
  readonly changes: Readonly<Record<string, ReadonlyEngineValue>>;
  readonly errors: Readonly<Record<string, Readonly<EvalError>>>;
  /** Concrete collections with changed keys, slots or presentation order. */
  readonly orderChangedPaths?: readonly string[];
  /** Concrete object and collection paths whose presence changed, in first-touch order. */
  readonly presenceChangedPaths?: readonly string[];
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
  /**
   * Runs after the command is applied, including SET_VALUE writes that repeat the current value. The view reads staged
   * values, so comparing the payload to the view cannot detect a no-op. Return follow-up commands for this transaction.
   * Use afterTransaction for committed changes.
   */
  deriveCommands?(command: ActionCommand, view: ReadonlyEngineView): readonly ActionCommand[];
  afterTransaction?(changeSet: ChangeSet, view: ReadonlyEngineView): void;
  onDestroy(): void;
}

/** Factory returning a fresh `WtPlugin` instance so replacement engines never share plugin state. */
export type WtPluginFactory = () => WtPlugin;

/** Either a concrete `WtPlugin` instance or a per-engine `WtPluginFactory`. */
export type WtPluginInput = WtPlugin | WtPluginFactory;

export interface CompileOptions {
  /** Reserve $position and ancestor positions in row expressions. Defaults to false. */
  positionBindings?: boolean;
  /** Explicit schema version stamped onto ExportedEngineState. */
  schemaVersion?: string;
  /** Defer unresolved calculation, visibility and validation field references to runtime. */
  allowUnresolvedDependencies?: boolean;
}

/** Stable identity pairing a synthetic row key with its concrete engine index. */
export interface CollectionRowEntry {
  readonly key: string;
  readonly index: number;
}

/** Serialized engine state for persistence / rehydration after compile. */
export interface EngineStateV1 {
  version: typeof StateVersion.Legacy;
  schemaVersion?: string;
  values: Record<string, EngineValue>;
  errors: Record<string, EvalError>;
  rowKeys?: Record<string, readonly CollectionRowEntry[]>;
}

/** Ordered snapshots require a complete row map, permutation and container list. */
export interface EngineStateV2 extends Omit<EngineStateV1, 'version' | 'rowKeys'> {
  version: typeof StateVersion.Ordered;
  rowKeys: Record<string, readonly CollectionRowEntry[]>;
  order: Record<string, readonly string[]>;
  presentContainers: readonly string[];
}

export type ExportedEngineState = EngineStateV1 | EngineStateV2;

/** Options for restoring exported engine state. */
export interface ImportStateOptions {
  readonly allowSchemaVersionMismatch?: boolean;
  /** Use schema defaults for missing input paths (true for v1, false for v2). */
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
