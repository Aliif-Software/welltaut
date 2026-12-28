import { WtProtocolError } from './errors.mts';
import { FunctionHost, type FunctionCallback, type FunctionArity } from './functions.mts';
import { immutable } from './immutable.mts';
export { WtProtocolError } from './errors.mts';
import type {
  Calculation,
  Command,
  Diagnostic,
  Fields,
  Input,
  Mutation,
  OrderedSnapshot,
  Row,
  Runtime,
  Schema,
  Session,
  SessionResult,
  Snapshot,
  Updates,
} from './calculate.mjs';

const defaults = {
  maxCollectionRows: 100_000,
  maxTotalCollectionRows: 100_000,
  maxCollectionIndex: 1_000_000,
  maxHiddenResetPasses: 10,
  maxReentrantQueueDepth: 64,
  maxDerivationPasses: 10,
  maxDerivedCommands: 256,
};

type Limits = typeof defaults;

function readLimits(options: Partial<Limits>): Limits {
  const limits = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof Limits)[]) {
    const value = options[key] ?? defaults[key];
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(key + ' must be a positive integer');
    limits[key] = value;
  }
  return limits;
}

export interface EngineOptions extends Partial<Limits> {
  clock?: () => number;
  logger?: { error?(...args: unknown[]): void; warn?(...args: unknown[]): void };
}

export interface ChangeSet {
  transactionId: string;
  timestamp: number;
  changes: Record<string, Input>;
  errors: Record<string, Diagnostic>;
  deletedPaths: string[];
  visibilityChanges: Record<string, boolean>;
  visibilityErrorChanges?: Record<string, Diagnostic | null>;
  orderChangedPaths?: string[];
  presenceChangedPaths?: string[];
}

export type ValueNode = { kind: 'value'; value: Input; decimal?: true } | { kind: 'error'; error: Diagnostic };

export function request<C extends Command>(session: Session, command: C): Extract<SessionResult<C>, { ok: true }> {
  const result = session.execute(command);
  if (!result.ok) {
    let message = result.code;
    if (result.code === 'WT_ENGINE_NOT_COMPILED') message = 'Engine not compiled';
    else if (result.code === 'COMPILE_INVALID_METADATA' && ('batch' in command || 'preview' in command))
      message = 'Invalid PATCH_METADATA';
    throw new WtProtocolError(result.code, result.path, message);
  }
  return result as Extract<SessionResult<C>, { ok: true }>;
}

function node(fields: Fields, path: string): ValueNode | undefined {
  if (Object.hasOwn(fields.values, path))
    return { kind: 'value', value: fields.values[path]!, ...(fields.decimals.includes(path) ? { decimal: true } : {}) };
  const error = fields.diagnostics?.[path];
  return error && Object.hasOwn(fields.errors, path) ? { kind: 'error', error } : undefined;
}

function readOnly(): never {
  throw new WtProtocolError('WT_READONLY_BLACKBOARD', '', 'Blackboard is read-only');
}

class Board {
  readonly #engine: Engine;
  constructor(engine: Engine) {
    this.#engine = engine;
  }
  get(path: string): ValueNode | undefined {
    if (!this.#engine.isCompiled()) return undefined;
    const response = this.#engine.session.execute({ read: [path] });
    if (!response.ok) return undefined;
    return immutable(node(response, path));
  }
  has(path: string): boolean {
    return this.get(path) !== undefined;
  }
  snapshot(): Record<string, ValueNode> {
    if (!this.#engine.isCompiled()) return {};
    const fields = request(this.#engine.session, { read: null });
    return immutable(
      Object.fromEntries(
        [...Object.keys(fields.values), ...Object.keys(fields.errors)].map((path) => [path, node(fields, path)!]),
      ),
    );
  }
  set = readOnly;
  delete = readOnly;
  clear = readOnly;
  restore = readOnly;
}

export type Action = Mutation & { origin?: string; silent?: boolean };
type Observer = (change: ChangeSet) => void;

function encodeAction(command: Action): Mutation {
  if (!('type' in command) || command.type !== 'PATCH_METADATA') return command;
  const entries = Object.entries(command.payload);
  const unset = [...(command.unset ?? []), ...entries.filter(([, value]) => value === undefined).map(([name]) => name)];
  if (!unset.length) return command;
  return { ...command, unset, payload: Object.fromEntries(entries.filter(([, value]) => value !== undefined)) };
}

function changed(cs: ChangeSet) {
  return (
    Object.keys(cs.changes).length ||
    Object.keys(cs.errors).length ||
    cs.deletedPaths.length ||
    Object.keys(cs.visibilityChanges).length ||
    Object.keys(cs.visibilityErrorChanges ?? {}).length ||
    cs.orderChangedPaths?.length ||
    cs.presenceChangedPaths?.length
  );
}

function synchronous(result: unknown) {
  if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
    throw new WtProtocolError('WT_INVALID_COMMAND', '', 'A transaction callback must be synchronous');
  }
}

/** One application session. Host state holds listeners and pending callback commands only. */
export class Engine {
  readonly session: Session;
  readonly #functions: FunctionHost;
  readonly #limits: Limits;
  readonly #clock: () => number;
  readonly #logger: EngineOptions['logger'];
  readonly #board = new Board(this);
  readonly #observers = new Set<Observer>();
  readonly #updates = new Set<(fields: Updates | null) => void>();
  readonly #compiles = new Set<() => void>();
  readonly #rollback = new Set<() => void>();
  #revision = 0;
  #schemaRevision = 0;
  #version?: string;
  #disposed = false;
  #emitting = false;
  #sequence = 0;
  #commands?: Action[];

  constructor(runtime: Pick<Runtime, 'createSession'>, options: EngineOptions = {}) {
    this.#limits = readLimits(options);
    this.#functions = new FunctionHost(runtime.createSession(), (error) =>
      this.logError('Validation function failed', error),
    );
    this.session = this.#functions;
    this.#clock = options.clock ?? Date.now;
    this.#logger = options.logger;
  }
  registerFunction(name: string, arity: FunctionArity, evaluate: FunctionCallback, options?: { pure?: boolean }) {
    this.#functions.register(name, arity, evaluate, options);
  }
  getFunctionRegistry() {
    return this.#functions.view;
  }
  compile(schema: Schema, options: Calculation['options'] = {}): void {
    if (this.isInTransaction()) throw new WtProtocolError('WT_RECOMPILE_INSIDE_BATCH');
    const today = this.today();
    request(this.session, {
      compile: {
        schema,
        options: { ...options, ...this.getCollectionLimits(), maxHiddenResetPasses: this.#limits.maxHiddenResetPasses },
        today,
      },
    });
    this.#functions.freeze();
    this.#revision++;
    this.#schemaRevision++;
    this.#version = options.schemaVersion;
    for (const listener of [...this.#updates]) this.#deliver(() => listener(null));
    for (const listener of [...this.#compiles]) this.#deliver(listener);
  }
  isCompiled() {
    return !this.#disposed && this.#revision > 0;
  }
  isEmitting() {
    return this.#emitting;
  }
  isInTransaction() {
    return this.#commands !== undefined;
  }
  getCompileRevision() {
    return this.#revision;
  }
  getSchemaRevision() {
    return this.#schemaRevision;
  }
  getSchemaVersion() {
    return this.#version;
  }
  getBlackboard() {
    return this.#board;
  }
  getCollectionLimits() {
    const { maxCollectionRows, maxTotalCollectionRows, maxCollectionIndex } = this.#limits;
    return { maxCollectionRows, maxTotalCollectionRows, maxCollectionIndex };
  }
  getSchema(): Schema {
    return this.isCompiled() ? request(this.session, { schema: null }).schema : {};
  }
  explain(path: string) {
    return request(this.session, { explain: path }).explanation;
  }
  isComputedField(path: string) {
    return this.isCompiled() && this.explain(path).rule !== undefined;
  }
  isDecimalInput(path: string) {
    return this.isCompiled() && this.getSchema()[path]?.precision === 'DECIMAL' && !this.isComputedField(path);
  }
  isDecimalResult(path: string) {
    return this.isComputedField(path) && request(this.session, { schema: [path] }).exact.includes(path);
  }
  isFieldVisible(path: string) {
    return this.explain(path).visible;
  }
  evaluateVisibility() {
    return request(this.session, { visibility: null }).visibility;
  }
  getVisibilityError(path: string) {
    return request(this.session, { visibility: [path] }).visibilityErrors[path];
  }
  exportState(): OrderedSnapshot {
    return request(this.session, { export: null }).state;
  }
  importState(
    state: Snapshot,
    options: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean } = {},
  ): ChangeSet {
    return this.#publish(request(this.session, { import: { state, options } }), false);
  }
  getCollectionRows(path: string): Row[] {
    return request(this.session, { rows: path }).rows!.numeric;
  }
  getPresentationRows(path: string): Row[] {
    return request(this.session, { rows: path }).rows!.presentation;
  }
  exportCollectionRows() {
    return this.exportState().rowKeys;
  }
  getCollectionRowKey(path: string, index: number) {
    return this.getCollectionRows(path).find((row) => row.index === index)?.key;
  }
  resolveCollectionPath(path: string, key: string, field: string) {
    const row = this.getCollectionRows(path).find((row) => row.key === key);
    if (!row) throw new WtProtocolError('WT_INVALID_COMMAND', path);
    return path + '[' + row.index + '].' + field;
  }
  appendItem(path: string, payload: Record<string, Input> = {}) {
    return this.dispatch({ type: 'APPEND_ITEM', path, payload });
  }
  removeItem(path: string, index: number) {
    return this.dispatch({ type: 'REMOVE_ITEM', path, index });
  }
  removeItemByKey(path: string, rowKey: string) {
    return this.dispatch({ type: 'REMOVE_ITEM', path, rowKey });
  }
  moveItemByKey(path: string, rowKey: string, toPosition: number) {
    return this.dispatch({ type: 'MOVE_ITEM', path, rowKey, toPosition });
  }
  today() {
    return new Date(this.#clock()).toISOString().slice(0, 10);
  }
  observeRollback(listener: () => void) {
    this.#rollback.add(listener);
    return () => this.#rollback.delete(listener);
  }
  observeUpdates(listener: (fields: Updates | null) => void) {
    this.#updates.add(listener);
    return () => {
      this.#updates.delete(listener);
    };
  }
  subscribe(listener: Observer) {
    this.#observers.add(listener);
    return () => {
      this.#observers.delete(listener);
    };
  }
  subscribeToCompiles(listener: () => void) {
    this.#compiles.add(listener);
    return () => {
      this.#compiles.delete(listener);
    };
  }
  logError(message: string, error: unknown) {
    try {
      this.#logger?.error?.(message, error);
    } catch {
      // Logging must never interfere with delivery or cleanup.
    }
  }
  #deliver(listener: () => void) {
    try {
      listener();
    } catch (error) {
      this.logError('Listener failed', error);
    }
  }
  #publish(result: Updates, preview: boolean, silent = false): ChangeSet {
    const change: ChangeSet = {
      transactionId: preview ? 'preview' : 'txn-' + ++this.#sequence,
      timestamp: this.#clock(),
      changes: result.values,
      errors: result.diagnostics ?? {},
      deletedPaths: result.deletedPaths ?? [],
      visibilityChanges: result.visibilityChanges ?? {},
      ...(result.visibilityErrorChanges ? { visibilityErrorChanges: result.visibilityErrorChanges } : {}),
      ...(result.orderChangedPaths ? { orderChangedPaths: result.orderChangedPaths } : {}),
      ...(result.presenceChangedPaths ? { presenceChangedPaths: result.presenceChangedPaths } : {}),
    };
    immutable(change);
    if (!preview && (result.orderChangedPaths?.length || result.metadataChangedPaths?.length)) this.#schemaRevision++;
    if (!preview && (changed(change) || result.metadataChangedPaths?.length)) {
      for (const listener of [...this.#updates]) this.#deliver(() => listener(result));
    }
    if (!preview && !silent && changed(change)) {
      this.#emitting = true;
      try {
        for (const observer of [...this.#observers]) this.#deliver(() => observer(change));
      } finally {
        this.#emitting = false;
      }
    }
    return change;
  }

  dispatch(command: Action): ChangeSet {
    return this.execute([command]);
  }
  execute(commands: readonly Action[]): ChangeSet {
    if (this.#commands) {
      this.#commands.push(...structuredClone(commands));
      return this.#publish(request(this.session, { preview: this.#commands.map(encodeAction) }), true);
    }
    return this.#publish(
      request(this.session, { batch: commands.map(encodeAction) }),
      false,
      commands.every((cmd) => cmd.silent),
    );
  }
  preview(commands: readonly Action[]): ChangeSet {
    if (this.isInTransaction()) throw new WtProtocolError('WT_TRANSACTION_ALREADY_ACTIVE');
    return this.#publish(request(this.session, { preview: commands.map(encodeAction) }), true);
  }
  batch(callback: (send: (command: Action) => void) => unknown): ChangeSet {
    const outer = this.#commands;
    const queue = outer ?? [];
    const start = queue.length;
    this.#commands = queue;
    let active = true;
    try {
      synchronous(
        callback((command) => {
          if (!active) throw new WtProtocolError('WT_NO_ACTIVE_TRANSACTION');
          queue.push(structuredClone(command));
        }),
      );
      if (outer) return this.#publish(request(this.session, { preview: queue.map(encodeAction) }), true);
    } catch (error) {
      queue.length = start;
      for (const listener of [...this.#rollback]) this.#deliver(listener);
      throw error;
    } finally {
      active = false;
      this.#commands = outer;
    }
    return this.execute(queue);
  }
  destroy() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#observers.clear();
    this.#updates.clear();
    this.#compiles.clear();
    this.#rollback.clear();
    this.session.dispose();
  }
}
