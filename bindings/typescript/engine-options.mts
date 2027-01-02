import type { FunctionRegistration, Registry } from './functions.mjs';
import type { PluginInput } from './plugins.mjs';
import type { Calculation, DecimalOptions, Diagnostic, Edit, Input, Mutation, Updates } from './protocol.mjs';

const defaults = {
  maxCollectionRows: 100_000,
  maxTotalCollectionRows: 100_000,
  maxCollectionIndex: 1_000_000,
  maxHiddenResetPasses: 10,
  maxReentrantQueueDepth: 64,
  maxDerivationPasses: 10,
  maxDerivedCommands: 256,
};

export type Limits = typeof defaults;

export function readLimits(options: Partial<Limits>): Limits {
  const limits = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof Limits)[]) {
    const value = options[key] ?? defaults[key];
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(key + ' must be a positive integer');
    limits[key] = value;
  }
  return limits;
}

export interface BlackboardSink {
  get?(path: string): ValueNode | undefined;
  set(path: string, value: ValueNode): void;
  delete(path: string): void;
  snapshot(): Readonly<Record<string, ValueNode>>;
}

export type CompileExtensions = NonNullable<Calculation['options']> & {
  functions?: readonly FunctionRegistration[];
  plugins?: readonly PluginInput[];
};

export const compileExtensions = Symbol.for('welltaut.adapter.compile.v1');
export interface EngineOptions extends Partial<Limits> {
  decimal?: DecimalOptions;
  blackboard?: BlackboardSink;
  registry?: Registry;
  defaultPrecision?: 'STANDARD' | 'DECIMAL';
  clock?: () => number;
  idGenerator?: () => string;
  onQueuedDispatchError?: (action: Action, error: unknown) => void;
  onTrace?: (trace: EvaluationTraceEvent) => void;
  logger?: { error?(...args: unknown[]): void; warn?(...args: unknown[]): void };
}

export interface EvaluationTraceEvent {
  transactionId: string;
  triggeredPaths: readonly string[];
  evaluatedPaths: readonly string[];
  executionPlan: readonly string[];
  skippedNoOpCount: number;
  durationMs: number;
  visibilityErrors?: readonly Diagnostic[];
}

export interface TransactionIdentity {
  transactionId: string;
  timestamp: number;
}

export interface ChangeSet extends TransactionIdentity {
  changes: Record<string, Input>;
  errors: Record<string, Diagnostic>;
  deletedPaths: string[];
  visibilityChanges: Record<string, boolean>;
  visibilityErrorChanges?: Record<string, Diagnostic | null>;
  orderChangedPaths?: string[];
  presenceChangedPaths?: string[];
}

export type ValueNode = { kind: 'value'; value: Input; decimal?: true } | { kind: 'error'; error: Diagnostic };

// The low-level protocol also supports short writes and removal by key.
// Public commands use the 0.3.0 discriminants and concrete row indices.
export type Action = Exclude<Mutation, Edit | { type: 'REMOVE_ITEM'; rowKey: string }> & { origin?: string };
export interface Commit {
  pendingEffects?: boolean;
  fields: Updates | null;
  imported?: boolean;
  effective?: boolean;
  schemaChanged?: boolean;
  actions?: readonly Action[];
}
export type Observer = (change: ChangeSet) => void;
