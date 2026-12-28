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

export type Calculation = {
  options?: {
    positionBindings?: boolean;
    defaultPrecision?: Precision;
    schemaVersion?: string;
    allowUnresolvedDependencies?: boolean;
    maxCollectionRows?: number;
    maxTotalCollectionRows?: number;
    maxCollectionIndex?: number;
    maxHiddenResetPasses?: number;
    maxReplyBytes?: number;
  };
  today?: string;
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
  today?: string;
  validators?: Record<string, Record<string, boolean | null>>;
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

type SnapshotCommand = { export: null } | { migrate: { state: Snapshot; steps: readonly Migration[] } };

export type AsyncRequest =
  | { type: 'register' | 'unregister'; path: string }
  | { type: 'cancel'; path: string; ticket?: number }
  | { type: 'inspect' }
  | { type: 'begin'; path: string; value: Input }
  | { type: 'resolve'; path: string; ticket: number; errors: readonly string[]; context?: ValidationContext };

type AsyncResponse<Request> = { ok: true } & (Request extends { type: 'begin' }
  ? { ticket: number | null }
  : Request extends { type: 'resolve' }
    ? { accepted: false } | { accepted: true; result: ValidationResult }
    : Request extends { type: 'inspect' }
      ? { pending: Record<string, number>; resolved: ValidationResult[] }
      : unknown);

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

export type FunctionAnswer = { value: Input } | { error: Pick<Diagnostic, 'code' | 'message'> };
export interface Invocation {
  scope: string;
  name: string;
  args: Input[];
}
export interface FunctionCommand {
  withFunctions: {
    command: Command;
    revision?: number;
    functions: Record<string, FunctionArity>;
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

type Operation =
  | { preflight: Calculation }
  | { lint: { schema: Schema; options?: Calculation['options']; custom?: string[]; impure?: string[] } }
  | { schema: readonly string[] | null }
  | { lookup: string }
  | { validationFunctions: null }
  | { dependencies: string }
  | { explain: string }
  | { asyncValidation: AsyncRequest }
  | SnapshotCommand
  | { compile: Calculation }
  | {
      restore: {
        state: Snapshot;
        schema?: Schema;
        sourceRows?: Record<string, Row[]>;
        options?: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean };
      };
    }
  | { import: { state: Snapshot; options?: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean } } }
  | { read: readonly string[] | null }
  | { visibility: readonly string[] | null }
  | { validate: { path: string; value?: Input; context?: ValidationContext } }
  | { validationPaths: ValidationQuery }
  | { validationStatus: ValidationQuery }
  | { validationView: { query: ValidationQuery; context: ValidationContext } }
  | { rows: string }
  | { batch: readonly Mutation[] }
  | { preview: readonly Mutation[] }
  | { undo: null }
  | { redo: null };

export type ReadCommand = Extract<
  Operation,
  | { schema: unknown }
  | { lookup: string }
  | { validationFunctions: null }
  | { dependencies: string }
  | { explain: string }
  | { read: unknown }
  | { visibility: unknown }
  | { rows: string }
  | { validate: unknown }
  | { validationPaths: unknown }
  | { validationView: unknown }
>;
export type StageRequest =
  | Extract<Operation, { import: unknown }>
  | { planImport: Extract<Operation, { import: unknown }>['import'] }
  | { begin: null | boolean }
  | { apply: Mutation }
  | { read: ReadCommand }
  | { seal: null }
  | { commit: null }
  | { discard: null };
export type Command = Operation | { stage: StageRequest };

export interface Updates extends Fields {
  evaluatedPaths?: string[];
  traceVisibilityErrors?: Diagnostic[];
  skippedNoOpCount?: number;
  rows?: { numeric: Row[]; presentation: Row[] };
  deletedPaths?: string[];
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

type Reply<C> = C extends { stage: { read: infer Q } }
  ? Reply<Q>
  : C extends { stage: { planImport: unknown } }
    ? { ok: true; removals: Record<string, number[]> }
    : C extends { stage: { begin: null | boolean } | { import: unknown } | { apply: Mutation } | { discard: null } }
      ? { ok: true }
      : C extends { preflight: unknown }
        ? { ok: true; functionNames: string[] }
        : C extends { lint: unknown }
          ? { ok: true; lint: SchemaLintResult; functionNames: string[] }
          : C extends { validationFunctions: null }
            ? { ok: true; functions: Record<string, string[]> }
            : C extends { dependencies: string }
              ? { ok: true; dependencies: string[] }
              : C extends { validationPaths: unknown }
                ? { ok: true; paths: string[] }
                : C extends { schema: unknown }
                  ? { ok: true; schema: Schema; exact: string[] }
                  : C extends { lookup: string }
                    ? { ok: true; field: FieldLookup | null }
                    : C extends { explain: string }
                      ? { ok: true; explanation: Explanation }
                      : C extends { asyncValidation: infer Request }
                        ? AsyncResponse<Request>
                        : C extends { validate: unknown }
                          ? { ok: true; result: ValidationResult }
                          : C extends { validationStatus: unknown } | { validationView: unknown }
                            ? { ok: true; status: ValidationStatus }
                            : C extends { visibility: unknown }
                              ? {
                                  ok: true;
                                  visibility: Record<string, boolean>;
                                  visibilityErrors: Record<string, Diagnostic>;
                                }
                              : C extends { export: null }
                                ? { ok: true; state: OrderedSnapshot }
                                : C extends SnapshotCommand
                                  ? { ok: true; state: Snapshot }
                                  : Updates;

export type SessionResult<C extends Command | FunctionCommand = Command> =
  | Failure
  | ((C extends FunctionCommand ? Reply<Command> | { ok: true; calls: Invocation[] } : Reply<C>) & {
      revision: number;
      canUndo: boolean;
      canRedo: boolean;
    });

export interface Session {
  execute<C extends Command | FunctionCommand>(command: C): SessionResult<C>;
  /** Called after a committed revision, or with null when this session closes. */
  onRevision(listener: (revision: number | null) => void): () => void;
  dispose(): void;
}

export interface Runtime {
  calculate(request: Calculation): Result;
  createSession(): Session;
}

interface EngineExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  blood_alloc(size: number, alignment: number): number;
  blood_free(ptr: number, size: number): void;
  wt_calculate_v1(input: number, length: number, output: number, capacity: number): number;
  wt_session_create_v1(): bigint;
  wt_session_submit_v1(handle: bigint, input: number, length: number): number;
  wt_session_take_v1(handle: bigint, output: number, capacity: number): number;
  wt_session_dispose_v1(handle: bigint): number;
}

const maxRequest = 1_048_576;
export const maxSessionBytes = 128 * 1024 * 1024;
const maxResponse = 4_194_304;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function encode(request: Calculation | Command | FunctionCommand, limit = maxRequest): Uint8Array {
  const json = JSON.stringify(request, (_key, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('Expected a finite input');
    if (v === undefined || typeof v === 'symbol' || typeof v === 'function')
      throw new TypeError('Expected a JSON value');
    return v;
  });
  const input = encoder.encode(json);
  if (input.length > limit) throw new RangeError('Request exceeds ' + limit + ' bytes');
  return input;
}

export function createRuntime(module: WebAssembly.Module): Runtime {
  const wasm = new WebAssembly.Instance(module).exports as EngineExports;
  for (const name of [
    'blood_alloc',
    'blood_free',
    'wt_calculate_v1',
    'wt_session_create_v1',
    'wt_session_submit_v1',
    'wt_session_take_v1',
    'wt_session_dispose_v1',
  ]) {
    if (typeof wasm[name] !== 'function') throw new TypeError('Missing WASM export ' + name);
  }
  if (typeof wasm.__wasm_call_ctors === 'function') wasm.__wasm_call_ctors();

  function scratch<T>(size: number, use: (ptr: number) => T): T {
    const ptr = wasm.blood_alloc(size, 16) >>> 0;
    if (!ptr) throw new Error('WASM allocation failed');
    try {
      return use(ptr);
    } finally {
      wasm.blood_free(ptr, size);
    }
  }

  // Calls may grow linear memory and detach all previously created views.
  function bytes(ptr: number, size: number): Uint8Array {
    return new Uint8Array(wasm.memory.buffer, ptr, size);
  }

  function calculate(request: Calculation): Result {
    const input = encode(request);
    let capacity = Math.max(4096, input.length);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = scratch(input.length + capacity, (ptr) => {
        bytes(ptr, input.length).set(input);
        const output = ptr + input.length;
        const n = wasm.wt_calculate_v1(ptr, input.length, output, capacity);
        if (n < -capacity && n >= -maxResponse) return -n;
        if (n <= 0 || n > capacity) throw new RangeError('Invalid calculation response size');
        return JSON.parse(decoder.decode(bytes(output, n))) as Result;
      });
      if (typeof result !== 'number') return result;
      capacity = result;
    }
    throw new Error('Response size changed during retry');
  }

  function createSession(): Session {
    const handle = wasm.wt_session_create_v1();
    if (!handle) throw new Error('Cannot allocate session');
    return createTransportSession(
      (input) => {
        const n = scratch(input.length, (ptr) => {
          bytes(ptr, input.length).set(input);
          return wasm.wt_session_submit_v1(handle, ptr, input.length);
        });
        if (n <= 0 || n > maxSessionBytes) throw new RangeError('Invalid session response size');
        return scratch(n, (ptr) => {
          if (wasm.wt_session_take_v1(handle, ptr, n) !== n) throw new Error('Cannot retrieve session result');
          return decoder.decode(bytes(ptr, n));
        });
      },
      () => {
        if (wasm.wt_session_dispose_v1(handle) !== 1) throw new Error('Invalid session handle');
      },
    );
  }

  return { calculate, createSession };
}

export function createCalculator(module: WebAssembly.Module): Runtime['calculate'] {
  return createRuntime(module).calculate;
}

/** Adapt a synchronous UTF-8 command transport. An exchange owns its response until it returns. */
export function createTransportSession(exchange: (input: Uint8Array) => string, release: () => void): Session {
  let disposed = false;
  let revision = 0;
  const observers = new Set<(revision: number | null) => void>();
  function notify(next: number | null) {
    for (const observer of [...observers]) {
      try {
        observer(next);
      } catch (error) {
        console.error('Session observer failed', error);
      }
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    notify(null);
    observers.clear();
    release();
  }
  return {
    onRevision(listener) {
      if (disposed) throw new Error('Session is disposed');
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
    execute<C extends Command | FunctionCommand>(command: C): SessionResult<C> {
      if (disposed) throw new Error('Session is disposed');
      const input = encode(command, maxSessionBytes);
      try {
        const response = JSON.parse(exchange(input)) as SessionResult<C>;
        if (response.ok && response.revision !== revision) {
          revision = response.revision;
          notify(revision);
        }
        return response;
      } catch (error) {
        // The command may have committed. Never repeat it to recover a lost reply.
        dispose();
        throw error;
      }
    },
    dispose,
  };
}
