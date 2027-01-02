import type { SyntaxRequest, ParseReply, EvaluationRequest, EvaluationResult, LazyArguments } from './syntax.mjs';
export type * from './syntax.mjs';

export type StructuredValue = string | number | boolean | null | StructuredData | readonly StructuredValue[];
export interface StructuredData {
  readonly [key: string]: StructuredValue;
}
export interface StructuredImport {
  mode: 'patch' | 'replace';
  applyDefaults?: boolean;
  data: StructuredData;
}
type StructuredAction = Extract<
  Mutation,
  { type: 'SET_VALUE' | 'DELETE' | 'APPEND_ITEM' } | { type: 'REMOVE_ITEM'; index: number }
>;

export type Input = string | number | boolean | null | readonly Input[];
export interface Edit {
  path: string;
  value: Input;
}

export type Precision = 'STANDARD' | 'DECIMAL';

export interface Declaration {
  value?: Input;
  rule?: string;
  group?: boolean;
  validations?: readonly { rule: string; message: string; severity?: 'error' | 'warning' }[];
  visibility?: { rule: string; onHide: 'preserve' | 'omit' | 'reset' };
  precision?: Precision;
  numericInput?: true;
  collection?: { itemSchema: Schema };
}

export type Schema = Record<string, Declaration>;

export interface DecimalOptions {
  maxInputDigits?: number;
  maxScale?: number;
  maxIntermediateDigits?: number;
  maxExponent?: number;
  divisionScale?: number;
  roundingMode?: 'half-up' | 'half-even' | 'floor' | 'ceil';
}

export type Calculation = {
  options?: {
    decimal?: DecimalOptions;
    positionBindings?: boolean;
    defaultPrecision?: Precision;
    schemaVersion?: string;
    allowUnresolvedDependencies?: boolean;
    maxCollectionRows?: number;
    maxTotalCollectionRows?: number;
    maxCollectionIndex?: number;
    maxHiddenResetPasses?: number;
    maxReplyBytes?: number;
    /** Keep the last 50 commits available to undo. Defaults to true for raw sessions. */
    retainHistory?: boolean;
  };
  today?: string | null;
  edits?: readonly Edit[];
} & (
  | { schema: Schema }
  | { inputs?: Record<string, Input>; rules: Record<string, string>; precision?: Record<string, Precision> }
);

export interface Fields {
  diagnostics?: Record<string, Diagnostic>;
  ok: true;
  values: Record<string, Input>;
  errors: Record<string, string>;
  decimals: string[];
}

interface Failure {
  ok: false;
  details?: Record<string, unknown>;
  reason?: string;
  message?: string;
  code: string;
  path: string;
}

export type Result = Fields | Failure;
export type Mutation =
  | Edit
  | { type: 'SET_VALUE'; path: string; payload: Input }
  | { type: 'DELETE'; path: string }
  | { type: 'RESET'; path: string; payload?: { mode?: 'TO_SCHEMA_DEFAULT' | 'DELETE'; scope?: 'PATH' | 'SUBTREE' } }
  | {
      type: 'PATCH_METADATA';
      path: string;
      payload: Pick<Declaration, 'value' | 'rule' | 'precision' | 'validations' | 'visibility'>;
      unset?: readonly string[];
    }
  | { type: 'APPEND_ITEM'; path: string; payload?: Record<string, Input> }
  | { type: 'REMOVE_ITEM'; path: string; index: number }
  | { type: 'REMOVE_ITEM'; path: string; rowKey: string }
  | { type: 'MOVE_ITEM'; path: string; rowKey: string; toPosition: number };

export interface Row {
  key: string;
  index: number;
}

export interface Diagnostic {
  code: string;
  message: string;
  path?: string;
  phase?: 'compile' | 'evaluate' | 'visibility' | 'derive';
  dependencyPath?: string;
  dependencyChain?: string[];
  rowKey?: string;
  patternProblem?: string;
}

export interface ValidationMessage {
  message: string;
  rule: string;
  code?: string;
}

export interface ValidationResult {
  path: string;
  valid: boolean;
  errors: ValidationMessage[];
  warnings: ValidationMessage[];
}

export type ValidationScope =
  | { kind: 'field' | 'object' | 'collection'; path: string }
  | { kind: 'row'; path: string; rowKey: string };

export interface ValidationContext {
  today?: string | null;
  validators?: Record<string, Record<string, boolean | null>>;
  cached?: readonly ValidationResult[];
  supplemental?: readonly ValidationResult[];
  pending?: readonly string[];
  opaque?: boolean;
  preview?: boolean;
}

export type ValidationQuery = { scopes?: readonly ValidationScope[] } | readonly string[] | null;

export type ValidationIssue = { path: string; rowKey?: string } & (
  | { kind: 'incomplete' | 'invalid' | 'unavailable'; messages: ValidationMessage[] }
  | { kind: 'evaluation'; error: Diagnostic; causePaths?: string[] }
  | { kind: 'pending' }
);

export interface ValidationStatus {
  valid: boolean;
  ready: boolean;
  results: ValidationResult[];
  errorsByPath: Record<string, string[]>;
  evaluationErrors: Record<string, Diagnostic>;
  pendingPaths: string[];
  unverifiedPaths?: string[];
  issues: ValidationIssue[];
}

interface SnapshotBase {
  schemaVersion?: string;
  values: Record<string, Input>;
  errors: Record<string, Diagnostic>;
}

export interface LegacySnapshot extends SnapshotBase {
  version: 1;
  rowKeys?: Record<string, Row[]>;
}

export interface OrderedSnapshot extends SnapshotBase {
  version: 2;
  rowKeys: Record<string, Row[]>;
  order: Record<string, string[]>;
  presentContainers: string[];
}

export type Snapshot = LegacySnapshot | OrderedSnapshot;
export type Migration = { type: 'rename'; from: string; to: string } | { type: 'default'; path: string; value: Input };

export interface FieldLookup {
  path: string;
  isGroup: boolean;
  isCollection: boolean;
  isComputed: boolean;
  visible: boolean;
  ancestors: readonly (Row & { collectionPath: string })[];
}

export interface Explanation {
  path: string;
  exists: boolean;
  dependencies: string[];
  dependents: string[];
  visible: boolean;
  validations: NonNullable<Declaration['validations']>;
  value?: Input;
  error?: Diagnostic;
  rule?: string;
  visibilityRule?: string;
}

export type FunctionArity =
  | { readonly kind: 'exact'; readonly count: number }
  | { readonly kind: 'range'; readonly min: number; readonly max: number }
  | { readonly kind: 'variadic'; readonly min: number };

export type FunctionAnswer =
  | { value: Input }
  | { error: Pick<Diagnostic, 'code' | 'message' | 'patternProblem' | 'dependencyPath' | 'path' | 'dependencyChain'> };
export interface Invocation {
  scope: string;
  name: string;
  args: Input[];
  lazy?: LazyArguments;
}
export interface FunctionCommand {
  withFunctions: {
    command: Command;
    revision?: number;
    today?: string | null;
    functions: Record<string, FunctionArity & { lazy?: boolean; builtin?: 'MATCH' }>;
    answers: Record<string, FunctionAnswer[]>;
  };
}

export interface SchemaLintIssue {
  code: string;
  path: string;
  message: string;
  severity: 'error' | 'warning' | 'info';
}

export interface SchemaLintResult {
  ok: boolean;
  issues: SchemaLintIssue[];
}

export interface Updates extends Fields {
  evaluatedPaths?: string[];
  dependencyReads?: string[];
  traceVisibilityErrors?: Diagnostic[];
  skippedNoOpCount?: number;
  writtenPaths?: string[];
  deletedPaths?: string[];
  declarationsAdded?: true;
  removedFields?: string[];
  replacedFields?: string[];
  membershipChangedPaths?: string[];
  orderChangedPaths?: string[];
  presenceChangedPaths?: string[];
  visibilityChanges?: Record<string, boolean>;
  visibilityErrorChanges?: Record<string, Diagnostic | null>;
  metadataChangedPaths?: string[];
  validationChangedPaths?: string[];
}

type Acknowledged = { ok: true };
type Method<Request, Response = Acknowledged> = { request: Request; response: Response };
type Methods = Record<string, Method<unknown, unknown>>;

// Each wire command is a single-key object. Keep the request and reply together.
type Commands<T extends Methods> = {
  [K in keyof T]: Record<K, T[K]['request']>;
}[keyof T];

// Distribute over unions of commands before taking their keys.
type ResponseOf<T extends Methods, C> = C extends unknown ? T[keyof C & keyof T]['response'] : never;

type Selection = readonly string[] | null;
type StatusReply = { ok: true; status: ValidationStatus };
type ImportRequest = {
  state: Snapshot;
  options?: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean };
};
export type RestoreRequest = ImportRequest & { schema?: Schema; sourceRows?: Record<string, Row[]> };
type LintRequest = {
  schema: Schema;
  options?: Calculation['options'];
  custom?: string[];
  matchers?: string[];
  impure?: string[];
};
type VisibilityReply = {
  ok: true;
  visibility: Record<string, boolean>;
  visibilityErrors: Record<string, Diagnostic>;
};

// Queries are available against both the committed session and a savepoint.
type Queries = {
  patternStats: Method<
    null,
    {
      ok: true;
      stats: { entries: number; failures: number; bytes: number; hits: number; misses: number; evictions: number };
    }
  >;
  read: Method<Selection, Fields>;
  schema: Method<Selection, { ok: true; schema: Schema; exact: string[] }>;
  row: Method<
    { path: string } & ({ index: number } | { rowKey: string }),
    { ok: true; row: Row | null; position?: number }
  >;
  rows: Method<string, Fields & { rows: { numeric: Row[]; presentation: Row[] } }>;
  cell: Method<string, { ok: true; cell: Pick<Explanation, 'exists' | 'visible' | 'value' | 'error'> }>;
  lookup: Method<string, { ok: true; field: FieldLookup | null }>;
  precision: Method<readonly string[], { ok: true; exact: string[] }>;
  fieldExpression: Method<{ path: string; source: string; value?: Input }, { ok: true; result: EvaluationResult }>;
  dependencies: Method<string, { ok: true; dependencies: string[] }>;
  explain: Method<string, { ok: true; explanation: Explanation }>;
  visibility: Method<Selection, VisibilityReply>;
  validate: Method<
    { path: string; value?: Input; context?: ValidationContext },
    { ok: true; result: ValidationResult }
  >;
  validationFunctions: Method<null, { ok: true; functions: Record<string, string[]> }>;
  validationInputs: Method<
    { names: readonly string[] } & ({ path: string; value?: Input } | { query: ValidationQuery }),
    { ok: true; inputs: { path: string; rules: string[]; value?: Input }[] }
  >;
  validationPaths: Method<ValidationQuery, { ok: true; paths: string[] }>;
  validationView: Method<{ query: ValidationQuery; context: ValidationContext }, StatusReply>;
};

export type GraphCommand =
  | { op: 'create' }
  | { op: 'clone' | 'release' | 'reset' | 'cycles'; id: number }
  | { op: 'plan'; id: number; paths: readonly string[] }
  | { op: 'has' | 'dependencies' | 'dependents' | 'unregister' | 'clear'; id: number; path: string }
  | { op: 'register' | 'replace'; id: number; path: string; paths: readonly string[] }
  | { op: 'add' | 'remove'; id: number; path: string; member: string }
  | { op: 'wire'; id: number; path: string; columns: Record<string, readonly string[]> };

export type PatternResult = { ok: true; value?: boolean } | { ok: false; reason: string; offset: number };

export type TransitionPlan = { updates: Record<string, string>; condition?: string; validate: string[] };
type Operations = Queries & {
  transitionPlan: Method<
    TransitionPlan,
    { ok: true; commands?: Extract<Mutation, { type: 'SET_VALUE' }>[]; paths?: string[] }
  >;
  pattern: Method<{ source: number[]; subject?: number[] }, { ok: true; result: PatternResult }>;
  graph: Method<GraphCommand, { ok: true; result: number | boolean | string[] | string[][] | null }>;
  parse: Method<SyntaxRequest, ParseReply>;
  evaluate: Method<EvaluationRequest, { ok: true; result: EvaluationResult }>;
  discover: Method<Calculation, { ok: true; functionNames: string[] }>;
  preflight: Method<Calculation, { ok: true; functionNames: string[] }>;
  lint: Method<LintRequest, { ok: true; lint: SchemaLintResult; functionNames: string[] }>;
  validatorName: Method<string, { ok: true; name: string }>;
  checkFunction: Method<{ name: string; arity: FunctionArity }>;
  compile: Method<Calculation, Fields>;
  validationStatus: Method<ValidationQuery, StatusReply>;
  structuredExport: Method<{ includeComputed?: boolean; leafPaths?: boolean }, { ok: true; data: StructuredData }>;
  structuredImport: Method<StructuredImport, Updates>;
  export: Method<null, { ok: true; state: OrderedSnapshot }>;
  migrate: Method<{ state: Snapshot; steps: readonly Migration[] }, { ok: true; state: Snapshot }>;
  import: Method<ImportRequest, Updates>;
  restore: Method<RestoreRequest, Updates>;
  batch: Method<readonly Mutation[], Updates>;
  preview: Method<readonly Mutation[], Updates>;
  undo: Method<null, Updates>;
  redo: Method<null, Updates>;
};

type StageOperations = {
  project: Method<readonly Extract<Mutation, Edit | { type: 'SET_VALUE' }>[], Updates>;
  begin: Method<null | boolean, { ok: true; maxDerivedCommands: number }>;
  apply: Method<Mutation>;
  derive: Method<readonly Mutation[], { ok: true; action: Mutation | null }>;
  structuredImport: Method<StructuredImport>;
  structuredBegin: Method<StructuredImport>;
  structuredNext: Method<null, { ok: true; action: StructuredAction | null }>;
  planImport: Method<ImportRequest, { ok: true; removals: Record<string, number[]> }>;
  import: Method<ImportRequest>;
  restore: Method<RestoreRequest>;
  seal: Method<null, Updates>;
  finish: Method<null, Updates>;
  commit: Method<null, Updates>;
  publish: Method<null>;
  discard: Method<null>;
};

type AsyncOperations = {
  register: Method<{ path: string }>;
  unregister: Method<{ path: string }>;
  cancel: Method<{ path: string; ticket?: number }>;
  pending: Method<{ path: string; ticket: number }, { ok: true; pending: boolean }>;
  begin: Method<{ path: string; value: Input }, { ok: true; ticket: number | null }>;
  resolve: Method<
    { path: string; ticket: number; errors: readonly string[]; context?: ValidationContext },
    { ok: true } & ({ accepted: false } | { accepted: true; result: ValidationResult })
  >;
  inspect: Method<unknown, { ok: true; pending: Record<string, number>; resolved: ValidationResult[] }>;
};

export type AsyncRequest = {
  [K in keyof AsyncOperations]: { type: K } & AsyncOperations[K]['request'];
}[keyof AsyncOperations];

export type ReadCommand = Commands<Queries>;
export type StageRequest = Commands<StageOperations> | { read: ReadCommand };
export type Command = Commands<Operations> | { stage: StageRequest } | { asyncValidation: AsyncRequest };

type StageReply<S> = S extends { read: infer Q } ? ResponseOf<Queries, Q> : ResponseOf<StageOperations, S>;
type Reply<C> = C extends { stage: infer S }
  ? StageReply<S>
  : C extends { asyncValidation: infer A extends AsyncRequest }
    ? AsyncOperations[A['type']]['response']
    : ResponseOf<Operations, C>;

interface Revision {
  revision: number;
  canUndo: boolean;
  canRedo: boolean;
}

type FunctionReply<C extends FunctionCommand> =
  | Reply<C['withFunctions']['command']>
  | { ok: true; calls: Invocation[] };

export type SessionResult<C extends Command | FunctionCommand = Command> =
  | Failure
  | (Revision & (C extends FunctionCommand ? FunctionReply<C> : Reply<C>));

export interface Session {
  readonly closed?: boolean;
  reserveSchema?(fields: number, rules: number): void;
  execute<C extends Command | FunctionCommand>(command: C): SessionResult<C>;
  /** Called after a committed revision, or with null when this session closes. */
  onRevision(listener: (revision: number | null) => void): () => void;
  dispose(): void;
}

export interface Runtime {
  calculate(request: Calculation): Result;
  createSession(): Session;
}
