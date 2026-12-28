import { maxSessionBytes } from './calculate.mts';
import { DispatchQueue, plainRecord } from './delivery.mts';
import { createExpressionTools, invokeLazy, utcDay } from './expressions.mts';
import { Lifecycle, internalHost, type LifecycleQueries, type PublisherFactory } from './lifecycle.mts';
import { Plugins, type Plugin, type PluginInput, type PreviewView } from './plugins.mts';
import { request, structuredContext, importDocument } from './request.mts';
import { RowIndex, RowListings } from './rows.mts';
import { checkSchemaDepth, usesCalendar } from './schema-input.mts';
import { snapshotData } from './snapshot.mts';
import { Frame, assertSynchronous, emptyChange, stageReader, type SyncResult } from './stage.mts';
import { expressionSource } from './syntax.mts';
import { isInput } from './value-input.mts';
export type { PreviewView, ReadonlyEngineView, Plugin } from './plugins.mts';
import { WtProtocolError } from './errors.mts';
import {
  FunctionHost,
  type FunctionCallback,
  type FunctionArity,
  type FunctionRegistration,
  type Registry,
} from './functions.mts';
import { cloneData, immutable } from './immutable.mts';
export { WtProtocolError } from './errors.mts';
import type {
  Calculation,
  Diagnostic,
  DecimalOptions,
  Fields,
  Input,
  Mutation,
  OrderedSnapshot,
  Row,
  Runtime,
  Schema,
  Session,
  Snapshot,
  StructuredImport,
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

interface BlackboardSink {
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
const attachPlugins = Symbol.for('welltaut.adapter.attachPlugins.v1');
const restoreOwned = Symbol.for('welltaut.adapter.restore.v1');
const registryRollback = Symbol.for('welltaut.adapter.registryRollback.v1');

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
export interface Commit {
  fields: Updates | null;
  imported?: boolean;
  effective?: boolean;
  schemaChanged?: boolean;
  actions?: readonly Action[];
}
type Observer = (change: ChangeSet) => void;

function normalizeSchema(schema: Schema): Schema {
  if (!plainRecord(schema)) throw new WtProtocolError('COMPILE_INVALID_METADATA');
  checkSchemaDepth(schema);
  return normalizeFields(schema);
}

function normalizeFields(schema: Schema): Schema {
  const fields = Object.entries(schema).map(([path, field]) => {
    if (!plainRecord(field)) throw new WtProtocolError('COMPILE_INVALID_METADATA', path);
    const normalized = Object.fromEntries(Object.entries(field).filter(([, value]) => value !== undefined));
    if (Array.isArray(field.value)) normalized.value = cloneData(field.value);
    const collection = schema[path]!.collection;
    if (collection?.itemSchema)
      normalized.collection = { ...collection, itemSchema: normalizeFields(collection.itemSchema) };
    return [path, normalized];
  });
  return Object.fromEntries(fields);
}

function isWrite(command: Action): command is Extract<Action, { value: Input } | { type: 'SET_VALUE' }> {
  return plainRecord(command) && (!('type' in command) || command.type === 'SET_VALUE');
}

function assertAction(command: Action) {
  if (!plainRecord(command as unknown)) throw new WtProtocolError('WT_INVALID_COMMAND');
  const invalid = () => {
    throw new WtProtocolError('WT_INVALID_COMMAND', command.path);
  };
  if (!('type' in command)) {
    if (!isInput(command.value)) invalid();
    return;
  }
  switch (command.type) {
    case 'SET_VALUE':
      if (!isInput(command.payload)) invalid();
      break;
    case 'PATCH_METADATA':
      if (!plainRecord(command.payload) || (command.payload.value !== undefined && !isInput(command.payload.value)))
        invalid();
      break;
    case 'APPEND_ITEM':
      if (
        command.payload !== undefined &&
        (!plainRecord(command.payload) || !Object.values(command.payload).every(isInput))
      )
        invalid();
      break;
  }
}

function encodeAction(command: Action): Mutation {
  assertAction(command);
  if ('type' in command && command.type === 'MOVE_ITEM' && !Number.isSafeInteger(command.toPosition)) {
    throw new WtProtocolError('WT_INVALID_COMMAND', command.path, 'Invalid move position', {
      path: command.path,
      reason: 'position',
    });
  }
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

const defaultRegistries = new WeakMap<Pick<Runtime, 'createSession'>, Registry>();
function builtinRegistry(runtime: Pick<Runtime, 'createSession'>) {
  let registry = defaultRegistries.get(runtime);
  if (!registry) {
    registry = createExpressionTools(runtime).FunctionRegistry.createWithBuiltins();
    registry.freeze();
    defaultRegistries.set(runtime, registry);
  }
  return registry;
}

/** One application session. Host state holds listeners and pending callback commands only. */
export class Engine {
  readonly #runtime: Pick<Runtime, 'createSession'>;
  readonly #lifecycle: Lifecycle;
  readonly [internalHost]: LifecycleQueries & Pick<Lifecycle, 'adapters' | 'attachLifecycleObserver'>;
  #functions: FunctionHost;
  #compiled = false;
  get session(): Session {
    return this.#functions;
  }
  readonly #limits: Limits;
  readonly #registry?: Registry;
  readonly #sink?: BlackboardSink;
  readonly #decimal?: DecimalOptions;
  readonly #defaultPrecision?: EngineOptions['defaultPrecision'];
  #clock: () => number;
  readonly #timeZone: string;
  readonly #formatDate: (epoch: number) => string;
  #logger: EngineOptions['logger'];
  readonly #rows = new RowListings();
  readonly #rowIndex = new RowIndex(() => this.session);
  readonly #board = new Board(this);
  readonly #observers = new Set<Observer>();
  readonly #updates = new Set<(commit: Commit) => void>();
  readonly #compiles = new Set<() => void>();
  readonly #rollback = new Set<() => void>();
  #revision = 0;
  #schemaRevision = 0;
  #recordRevision = 0;
  #version?: string;
  #positionBindings = false;
  #disposed = false;
  #duringCommit = false;
  #publicationDepth = 0;
  get #emitting() {
    return this.#duringCommit || !!this.#lifecycle.adapters?.guarded;
  }
  #sequence = 0;
  #staged: Session;
  readonly #plugins: Plugins;
  readonly #queue: DispatchQueue;
  #id?: () => string;
  #trace?: EngineOptions['onTrace'];
  #onQueuedError?: EngineOptions['onQueuedDispatchError'];
  #frame?: Frame;
  #projecting = false;
  #projectingValidation = false;
  #deriving = false;
  #precision?: EngineOptions['defaultPrecision'];

  constructor(
    runtime: Pick<Runtime, 'createSession'>,
    options: EngineOptions = {},
    makePublisher?: PublisherFactory,
    formatDate: (epoch: number) => string = utcDay,
    timeZone = 'UTC',
  ) {
    this.#timeZone = timeZone;
    this.#formatDate = formatDate;
    this.#runtime = runtime;
    this.#limits = readLimits(options);
    this.#registry = options.registry;
    this.#sink = options.blackboard;
    this.#decimal = options.decimal && { ...options.decimal };
    this.#defaultPrecision = options.defaultPrecision;
    this.#functions = this.#open();
    this.#staged = stageReader(this.session);
    this.#id = options.idGenerator;
    this.#trace = options.onTrace;
    this.#onQueuedError = options.onQueuedDispatchError;
    this.#queue = new DispatchQueue(this.#limits.maxReentrantQueueDepth);
    this.#plugins = new Plugins(
      this.#view(() => {}),
      (fn, label) => this.#deliver(fn, label),
    );
    this.#clock = options.clock ?? Date.now;
    this.#logger = options.logger;
    const invoke = (fn: () => void) => this.#deliver(fn);
    const adapters = makePublisher?.(
      () => this.inPreview(),
      (fn) => this.#emit(fn, false),
      invoke,
    );
    this.#lifecycle = new Lifecycle(invoke, adapters);
    const schema = () => (this.isCompiled() ? request(this.session, { schema: null }).schema : {});
    this[internalHost] = {
      adapters,
      parseExpression: (source) => new (createExpressionTools(runtime).Parser)().parse(source),
      evaluateFieldExpression: (path, node, _dependencies, value) =>
        request(this.readSession, {
          fieldExpression: { path, source: expressionSource(node), ...(value !== undefined && { value }) },
        }).result,
      getVisibilityErrors: () =>
        new Map(Object.entries(request(this.readSession, { visibility: null }).visibilityErrors)),
      attachLifecycleObserver: this.#lifecycle.attachLifecycleObserver,
      getCompileRevision: () => this.getCompileRevision(),
      getLogger: () => this.#logger,
      validationIndex: { rows: this.#rowIndex },
      lookupField: (path) => {
        if (!path || !this.isCompiled() || this.isInTransaction() || this.inPreview()) return undefined;
        const { field } = request(this.session, { lookup: path });
        if (!field) return undefined;
        for (const ancestor of field.ancestors) {
          this.#rowIndex.getRowKey(ancestor.collectionPath, ancestor.index, ancestor);
        }
        return immutable(field);
      },
      getRawBlackboardNode: (path) => this.#board.get(path),
      isInPreview: () => this.inPreview(),
      getReadonlySchema: () => (this.isInTransaction() ? schema() : this.getSchema()),
      captureRuntimeSchema: schema,
      restoreHistoryCheckpoint: (state, schema, options, sourceRows) => {
        this.assertWritable();
        return this.#publish(
          request(this.session, {
            restore: {
              state,
              ...(schema && { schema }),
              ...(options && { options }),
              ...(sourceRows && { sourceRows }),
            },
          }),
          false,
          false,
          undefined,
          true,
        );
      },
      replayHistoryCommands: (commands) => {
        this.assertWritable();
        this.#publish(request(this.session, { batch: commands.map(encodeAction) }), false);
      },
    };
  }
  #open() {
    return new FunctionHost(
      this.#runtime.createSession(),
      (error) => this.logError('Validation function failed', error),
      this.#registry,
      (evaluate, args) =>
        invokeLazy(this.#runtime, this.getFunctionRegistry(), evaluate, args, {
          clock: () => this.#clock(),
          formatDate: this.#formatDate,
          timeZone: this.#timeZone,
        }),
      this.#registry ? undefined : builtinRegistry(this.#runtime),
    );
  }
  registerFunction(name: string, arity: FunctionArity, evaluate: FunctionCallback, options?: { pure?: boolean }) {
    this.assertWritable();
    this.#functions.register(name, arity, evaluate, options);
  }
  updateRuntimeCallbacks(
    options: Pick<EngineOptions, 'clock' | 'idGenerator' | 'logger' | 'onTrace' | 'onQueuedDispatchError'> = {},
  ) {
    this.assertWritable();
    this.#trace = options.onTrace;
    this.#id = options.idGenerator;
    this.#clock = options.clock ?? Date.now;
    this.#onQueuedError = options.onQueuedDispatchError;
    if (options.logger !== undefined) this.#logger = options.logger;
  }
  getFunctionRegistry() {
    return this.#functions.view;
  }
  [registryRollback]() {
    this.assertWritable();
    if (this.#registry && !this.#registry.captureRegistrationRollback) return undefined;
    return this.#functions.checkpoint();
  }
  [attachPlugins](plugins: readonly PluginInput[]) {
    this.assertWritable();
    this.#plugins.install(plugins, (added) => {
      if (this.#compiled) this.#plugins.compiled(this.getSchema(), added);
    });
  }
  [restoreOwned](state: Snapshot) {
    this.assertWritable();
    const result = request(this.session, {
      restore: { state: snapshotData(state), options: { applyDefaults: false }, schema: this.getSchema() },
    });
    this.#publish(result, false, true, undefined, true);
  }
  compile(schema: Schema, options: Calculation['options'] = {}): void {
    this[compileExtensions](schema, options);
  }
  [compileExtensions](
    schema: Schema,
    { plugins = [], functions = [], ...options }: CompileExtensions,
    install?: () => void,
  ): void {
    this.assertWritable();
    if (this.#emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (this.isInTransaction()) throw new WtProtocolError('WT_RECOMPILE_INSIDE_BATCH');
    if (this.#disposed) {
      this.#functions = this.#open();
      this.#staged = stageReader(this.session);
      this.#disposed = false;
    }
    const compile = {
      schema: normalizeSchema(schema),
      options: {
        maxReplyBytes: maxSessionBytes,
        ...(this.#decimal && { decimal: this.#decimal }),
        ...(this.#defaultPrecision && { defaultPrecision: this.#defaultPrecision }),
        ...options,
        ...this.getCollectionLimits(),
        maxHiddenResetPasses: this.#limits.maxHiddenResetPasses,
      },
      today: this.today(),
    };
    const publish = () => {
      const result = request(this.session, { compile });
      this.#functions.freeze();
      this.#syncBlackboard(result, true);
    };
    if (functions.length || plugins.length || this.#registry) {
      // Discovery must not assign builtin semantics before the registry resolves aliases.
      const { functionNames } = request(this.session, { discover: compile });
      const rollback = this.#functions.checkpoint();
      try {
        for (const fn of functions)
          this.registerFunction(fn.name, fn.arity, fn.evaluate, fn.pure === undefined ? undefined : { pure: fn.pure });
        this.#functions.resolve(functionNames);
        request(this.session, { preflight: compile });
        this.#plugins.install(plugins, publish);
      } catch (error) {
        rollback();
        throw error;
      }
    } else publish();
    this.#rows.clear();
    this.#rowIndex.clear();
    this.#compiled = true;
    this.#revision++;
    this.#schemaRevision++;
    this.#recordRevision++;
    this.#functions.dateForEvaluation = usesCalendar(compile.schema) ? () => this.today() : undefined;
    this.#version = options.schemaVersion;
    this.#positionBindings = options.positionBindings === true;
    this.#precision = compile.options.defaultPrecision;
    install?.();
    this.#emit(() => {
      this.#lifecycle.prepare(undefined, true, true, () => {
        this.#lifecycle.notify((o) => o.onCompile?.(schema));
        for (const listener of [...this.#updates]) this.#deliver(() => listener({ fields: null }));
      });
      this.#plugins.compiled(schema);
      for (const listener of [...this.#compiles])
        if (!this.#disposed) this.#deliver(listener, 'Compile listener error:');
    }, false);
  }
  #syncBlackboard(fields: Fields & { deletedPaths?: string[] }, replace: boolean) {
    const sink = this.#sink;
    if (!sink) return;
    this.#deliver(() => {
      for (const path of replace ? Object.keys(sink.snapshot()) : (fields.deletedPaths ?? [])) sink.delete(path);
      for (const path of [...Object.keys(fields.values), ...Object.keys(fields.errors)]) {
        const value = node(fields, path);
        if (value) sink.set(path, immutable(value));
      }
    }, 'Blackboard synchronization error:');
  }
  isCompiled() {
    return this.#compiled;
  }
  isEmitting() {
    return this.#emitting;
  }
  isInTransaction() {
    return this.#frame !== undefined;
  }
  get readSession() {
    return this.#frame ? this.#staged : this.session;
  }
  inPreview() {
    return this.#projecting;
  }
  isProjectingValidation() {
    return this.#projectingValidation;
  }
  beginValidationProjection() {
    if (!this.#projecting || !this.#frame || this.#projectingValidation)
      throw new WtProtocolError('WT_TRANSACTION_ALREADY_ACTIVE');
    this.#projectingValidation = true;
    const paths = new Set<string>();
    for (const command of this.#frame.commands) {
      if ('type' in command && ['REMOVE_ITEM', 'APPEND_ITEM', 'MOVE_ITEM'].includes(command.type)) continue;
      paths.add(command.path);
      if ('type' in command && command.type === 'RESET' && command.payload?.scope === 'SUBTREE') {
        for (const path of Object.keys(this.getSchema()))
          if (path.startsWith(command.path + '.') || path.startsWith(command.path + '[')) paths.add(path);
      }
    }
    return paths;
  }
  assertWritable() {
    if (this.#projecting)
      throw new WtProtocolError('WT_INVALID_COMMAND', '', 'A preview is read-only.', { reason: 'previewMutation' });
  }
  stageEffect(commit: () => void, discard?: () => void) {
    this.assertWritable();
    if (this.#frame) this.#frame.effects.push({ commit, discard });
    else commit();
  }
  getCompileRevision() {
    return this.#revision;
  }
  getSchemaRevision() {
    return this.#schemaRevision + (this.#frame?.schemaEdits ?? 0);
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
    return this.isCompiled() ? request(this.readSession, { schema: null }).schema : {};
  }
  explain(path: string) {
    return request(this.readSession, { explain: path }).explanation;
  }
  isComputedField(path: string) {
    return this.isCompiled() && !!request(this.readSession, { lookup: path }).field?.isComputed;
  }
  isDecimalInput(path: string) {
    if (!this.isCompiled()) return false;
    const response = this.readSession.execute({ schema: [path] });
    if (!response.ok) return false;
    const field = response.schema[path];
    return (
      !!field &&
      field.rule === undefined &&
      !field.group &&
      !field.collection &&
      (field.precision === 'DECIMAL' || (!field.precision && !!field.numericInput && this.#precision === 'DECIMAL'))
    );
  }
  isDecimalResult(path: string) {
    const node = this.#board.get(path);
    return node?.kind === 'value' && node.decimal === true;
  }
  isFieldVisible(path: string) {
    if (!this.isCompiled()) throw new WtProtocolError('WT_ENGINE_NOT_COMPILED', '', 'Engine not compiled');
    const response = this.readSession.execute({ visibility: [path] });
    if (!response.ok && response.code !== 'WT_INVALID_COMMAND') throw new WtProtocolError(response.code, path);
    return response.ok ? (response.visibility[path] ?? true) : true;
  }
  evaluateVisibility() {
    return request(this.readSession, { visibility: null }).visibility;
  }
  getVisibilityError(path: string) {
    return request(this.readSession, { visibility: [path] }).visibilityErrors[path];
  }
  [structuredContext]() {
    if (!this.isCompiled()) throw new WtProtocolError('WT_ENGINE_NOT_COMPILED');
    return {
      board: this.#sink,
      precision: this.#precision,
      decimal: this.#decimal,
      recordRevision: this.#recordRevision,
    };
  }
  [importDocument](input: StructuredImport, writtenPaths: string[]): ChangeSet {
    this.assertWritable();
    if (this.#emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (!this.#frame && !this.#plugins.derives && !this.#trace)
      return this.#publish({ ...request(this.session, { structuredImport: input }), writtenPaths }, false);
    return this.batch(() => {
      const frame = this.#frame!;
      frame.structured = true;
      if (!this.#plugins.derives) {
        request(this.session, { stage: { structuredImport: input } });
        for (const path of writtenPaths) frame.written.push(path);
        frame.rows.clear();
        return;
      }
      request(this.session, { stage: { structuredBegin: input } });
      for (;;) {
        const { action } = request(this.session, { stage: { structuredNext: null } });
        if (!action) break;
        this.#apply(frame, { ...action, origin: 'SYSTEM' }, true);
      }
    });
  }

  exportState(): OrderedSnapshot {
    return request(this.session, { export: null }).state;
  }
  importState(
    state: Snapshot,
    options: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean } = {},
  ): ChangeSet {
    this.assertWritable();
    if (this.#emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    state = snapshotData(state);
    if (this.#frame || this.#plugins.derives || this.#trace) {
      return this.batch((send) => {
        if (this.#plugins.derives) {
          const { removals } = request(this.session, { stage: { planImport: { state, options } } });
          for (const [path, indices] of Object.entries(removals)) {
            for (const index of indices) send({ type: 'REMOVE_ITEM', path, index, origin: 'SYSTEM' });
          }
        }
        request(this.session, { stage: { import: { state, options } } });
        this.#frame!.imported = true;
        this.#frame!.rows.clear();
        this.#frame!.rowIndex?.clear();
        const schema = this.getSchema();
        const input = (path: string) => {
          const field = Object.hasOwn(schema, path) ? schema[path] : undefined;
          return field && !field.rule && !field.group && !field.collection;
        };
        for (const [path, payload] of Object.entries(state.values)) {
          if (input(path)) send({ type: 'SET_VALUE', path, payload, origin: 'SYSTEM' });
        }
        const defaults = options.applyDefaults ?? state.version === 1;
        for (const [path, field] of Object.entries(schema)) {
          if (!input(path) || Object.hasOwn(state.values, path)) continue;
          if (defaults && field.value !== undefined)
            send({ type: 'SET_VALUE', path, payload: field.value, origin: 'SYSTEM' });
          else if (this.#board.has(path)) send({ type: 'DELETE', path, origin: 'SYSTEM' });
        }
      });
    }
    return this.#publish(request(this.session, { import: { state, options } }), false, false, undefined, true);
  }
  getCollectionRows(path: string): Row[] {
    if (this.#disposed) return [];
    return (this.#frame?.rows ?? this.#rows).read(this.readSession, path, 'numeric');
  }
  getPresentationRows(path: string): Row[] {
    return (this.#frame?.rows ?? this.#rows).read(this.readSession, path, 'presentation');
  }
  exportCollectionRows() {
    const rows = this.exportState().rowKeys;
    return Object.fromEntries(Object.entries(rows).filter(([, entries]) => entries.length));
  }
  getCollectionRowKey(path: string, index: number) {
    if (!this.isCompiled()) return undefined;
    return (this.#frame?.rowIndex ?? this.#rowIndex).getRowKey(path, index);
  }
  readonly dependencyGraph = Object.freeze({
    getDependencies: (path: string) => request(this.readSession, { dependencies: path }).dependencies,
  });
  resolveCollectionPath(path: string, key: string, field: string) {
    if (!this.isCompiled()) return '';
    const index = (this.#frame?.rowIndex ?? this.#rowIndex).getIndex(path, key);
    return index === undefined ? '' : path + '[' + index + '].' + field;
  }
  appendItem(path: string, payload: Record<string, Input> = {}) {
    return this.dispatch({ type: 'APPEND_ITEM', path, payload });
  }
  removeItem(path: string, index: number) {
    return this.dispatch({ type: 'REMOVE_ITEM', path, index });
  }
  removeItemByKey(path: string, rowKey: string) {
    if (this.#emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    return this.dispatch({ type: 'REMOVE_ITEM', path, rowKey });
  }
  moveItemByKey(path: string, rowKey: string, toPosition: number) {
    return this.execute([{ type: 'MOVE_ITEM', path, rowKey, toPosition }]);
  }
  today() {
    try {
      const value = this.#formatDate(this.#clock());
      return value.length === 10 ? value : null;
    } catch {
      return null;
    }
  }
  observeRollback(listener: () => void) {
    this.#rollback.add(listener);
    return () => this.#rollback.delete(listener);
  }
  observeUpdates(listener: (commit: Commit) => void) {
    this.#updates.add(listener);
    return () => {
      this.#updates.delete(listener);
    };
  }
  subscribe(listener: Observer) {
    this.assertWritable();
    this.#observers.add(listener);
    return () => {
      this.assertWritable();
      this.#observers.delete(listener);
    };
  }
  subscribeToCompiles(listener: () => void) {
    this.assertWritable();
    this.#compiles.add(listener);
    return () => {
      this.assertWritable();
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
  #deliver(listener: () => void, label = 'Listener failed') {
    try {
      this.#queue.invoke(listener);
    } catch (error) {
      this.logError(label, error);
    }
  }
  #publish(
    result: Updates,
    preview: boolean,
    silent = false,
    frame?: Frame,
    imported = false,
    actions: readonly Action[] = frame?.commands ?? [],
  ): ChangeSet {
    const change: ChangeSet = {
      transactionId: preview ? 'preview' : (this.#id?.() ?? 'txn-' + ++this.#sequence),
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
    if (preview) return change;
    const effective = changed(change);
    this.#rows.publish(result);
    if (result.membershipChangedPaths?.length || result.removedFields?.length || imported) this.#rowIndex.clear();
    this.#syncBlackboard(result, false);
    const schemaChanged = !!(
      result.metadataChangedPaths?.length ||
      result.removedFields?.length ||
      result.membershipChangedPaths?.length
    );
    const edits =
      frame?.schemaEdits ??
      actions.filter((cmd) => 'type' in cmd && ['APPEND_ITEM', 'REMOVE_ITEM', 'PATCH_METADATA'].includes(cmd.type))
        .length;
    this.#schemaRevision += edits || (schemaChanged ? 1 : 0);
    // A checked document creates only rows from existing item templates.
    // Keep the descriptor-copy shape across those writes.
    if (imported || edits || (schemaChanged && !result.writtenPaths)) this.#recordRevision++;
    const declarations = new Set<string>();
    for (const cmd of actions) if ('type' in cmd && cmd.type === 'PATCH_METADATA') declarations.add(cmd.path);
    for (const path of result.metadataChangedPaths ?? []) declarations.add(path);
    this.#emit(() => {
      this.#lifecycle.prepare(
        effective && !silent ? change : undefined,
        schemaChanged,
        false,
        () => {
          if (effective || schemaChanged || imported) {
            for (const path of result.removedFields ?? []) this.#lifecycle.notify((o) => o.onFieldRemoved?.(path));
            if (imported) this.#lifecycle.notify((o) => o.onAfterImportCommit?.());
            if (effective && !silent)
              this.#lifecycle.notify((o) =>
                o.onBeforeEmit?.(
                  change,
                  undefined,
                  undefined,
                  !schemaChanged &&
                    !result.presenceChangedPaths?.length &&
                    !imported &&
                    (!result.orderChangedPaths?.length || !!frame?.moveDelta),
                  { moveDelta: frame?.moveDelta },
                ),
              );
            else this.#lifecycle.notify((o) => o.onAfterSilentCommit?.(change, undefined, undefined, schemaChanged));
          }
          if (effective || schemaChanged || imported || actions.length || result.writtenPaths?.length) {
            const event = { fields: result, imported, schemaChanged, effective: !!effective && !silent, actions };
            for (const listener of [...this.#updates]) this.#deliver(() => listener(event));
          }
          if (frame) for (const effect of frame.effects) this.#deliver(effect.commit);
        },
        imported ? 'all' : [...declarations],
      );
      if (this.#trace && (frame || imported)) this.#emitTrace(change, result, frame ?? new Frame());
      if (effective && !silent) {
        this.#plugins.committed(change);
        for (const observer of [...this.#observers])
          if (!this.#disposed) this.#deliver(() => observer(change), 'ChangeSet listener error:');
      }
    });
    return change;
  }

  #emit(run: () => void, commit = true) {
    const previous = this.#duringCommit;
    this.#duringCommit ||= commit;
    this.#publicationDepth++;
    try {
      run();
    } finally {
      this.#duringCommit = previous;
      if (--this.#publicationDepth === 0) this.#drainQueue();
    }
  }

  #drainQueue() {
    this.#queue.drain(
      (action) => this.dispatch(action),
      (action, error) => {
        if (this.#onQueuedError) this.#deliver(() => this.#onQueuedError!(action, error));
        else this.logError('Queued dispatch failed', error);
      },
    );
  }

  #emitTrace(change: ChangeSet, result: Updates, frame: Frame) {
    const evaluatedPaths = result.evaluatedPaths ?? [];
    const triggeredPaths = [...new Set(frame.commands.map((command) => command.path))];
    const visibilityErrors =
      result.traceVisibilityErrors ??
      Object.values(result.visibilityErrorChanges ?? {}).filter((e): e is Diagnostic => !!e);
    const event = immutable({
      transactionId: change.transactionId,
      triggeredPaths,
      evaluatedPaths,
      executionPlan: evaluatedPaths,
      skippedNoOpCount: result.skippedNoOpCount ?? 0,
      durationMs: Math.max(0, performance.now() - frame.started),
      ...(visibilityErrors.length ? { visibilityErrors } : {}),
    });
    this.#deliver(() => this.#trace!(event), 'Evaluation trace listener error:');
  }

  #view(check: () => void, projected = false): PreviewView {
    const engine = this;
    const source = () => {
      check();
      return projected ? engine.#staged : engine.readSession;
    };
    const explain = (path: string) => request(source(), { explain: path }).explanation;
    return Object.freeze({
      get isCompiled() {
        check();
        return engine.isCompiled();
      },
      getValue(path: string) {
        const current = source();
        if (!engine.isCompiled()) return undefined;
        const response = current.execute({ read: [path] });
        if (!response.ok) {
          if (response.code === 'WT_INVALID_COMMAND') return undefined;
          throw new WtProtocolError(response.code, response.path);
        }
        return node(response, path);
      },
      isFieldVisible(path: string) {
        return explain(path).visible;
      },
      explain,
      getCollectionRows(path: string) {
        check();
        return engine.getCollectionRows(path);
      },
      getPresentationRows(path: string) {
        check();
        return engine.getPresentationRows(path);
      },
    });
  }

  registerPlugin(plugin: Plugin) {
    this.assertWritable();
    if (this.#compiled) {
      try {
        this.#logger?.warn?.('Registering plugin after compile() may miss initial state');
      } catch {
        /* Logging cannot affect registration. */
      }
    }
    this.#plugins.register(plugin);
  }

  #apply(frame: Frame, command: Action, alreadyApplied = false) {
    if (frame !== this.#frame) throw new WtProtocolError('WT_NO_ACTIVE_TRANSACTION');
    frame.check();
    try {
      let pass = 0;
      let commands = [command];
      while (commands.length) {
        const next: Action[] = [];
        for (const action of commands) {
          assertAction(action);
          const isolated = cloneData(action);
          this.#trackDate(isolated);
          if ('type' in isolated && isolated.type === 'MOVE_ITEM' && this.#lifecycle.recordMoves) {
            const { path, rowKey, toPosition } = isolated;
            const { position: from } = request(this.readSession, { row: { path, rowKey } });
            if (from !== undefined && from !== toPosition)
              frame.moves.push({ collectionPath: path, rowKey, from, to: toPosition });
          }
          if (alreadyApplied) alreadyApplied = false;
          else request(this.session, { stage: { apply: encodeAction(isolated) } });
          frame.rows.stage(isolated);
          if ('type' in isolated && ['REMOVE_ITEM', 'APPEND_ITEM', 'PATCH_METADATA'].includes(isolated.type)) {
            frame.rowIndex?.clear();
            frame.schemaEdits++;
          }
          frame.commands.push(isolated);
          if (this.#plugins.derives) {
            const prior = this.#deriving;
            this.#deriving = true;
            try {
              this.#plugins.derive(isolated, (derived) => {
                if (++frame.derived > this.#limits.maxDerivedCommands)
                  throw new WtProtocolError('WT_MAX_DERIVED_COMMANDS_EXCEEDED');
                next.push(derived);
              });
            } finally {
              this.#deriving = prior;
            }
          }
        }
        if (next.length && ++pass > this.#limits.maxDerivationPasses)
          throw new WtProtocolError('MAX_DERIVATION_PASSES_EXCEEDED');
        commands = next;
      }
    } catch (error) {
      frame.failed ??= { error };
      throw error;
    }
  }

  #trackDate(command: Action) {
    if ('type' in command && command.type === 'PATCH_METADATA' && usesCalendar({ [command.path]: command.payload }))
      this.#functions.dateForEvaluation = () => this.today();
  }

  dispatch(command: Action): ChangeSet {
    this.assertWritable();
    if (this.#emitting) {
      this.#queue.add(command);
      return emptyChange();
    }
    // Blood validates and reserves one append atomically. Without a plugin
    // that can derive more edits, a nested copy of the whole form is redundant.
    const frame = this.#frame;
    if (
      frame &&
      !this.#deriving &&
      !this.#plugins.derives &&
      plainRecord(command) &&
      'type' in command &&
      command.type === 'APPEND_ITEM'
    ) {
      frame.check();
      try {
        this.#apply(frame, command);
        return emptyChange();
      } catch (error) {
        frame.failed = undefined;
        this.#notifyRollback();
        throw error;
      }
    }
    // Other imperative dispatches have their own savepoint so a caught
    // rejection does not poison the outer callback's dispatcher.
    if (frame && !this.#deriving) return this.batch((send) => send(command));
    return this.execute([command]);
  }
  execute(commands: readonly Action[]): ChangeSet {
    this.assertWritable();
    if (!Array.isArray(commands)) throw new WtProtocolError('WT_INVALID_COMMAND');
    if (!this.isCompiled()) throw new WtProtocolError('WT_ENGINE_NOT_COMPILED', '', 'Engine not compiled');
    if (this.#emitting || this.#deriving) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (this.#frame) {
      for (const command of commands) this.#apply(this.#frame, command);
      return emptyChange();
    }
    const captureMoves =
      this.#lifecycle.recordMoves && commands.some((cmd) => plainRecord(cmd) && cmd.type === 'MOVE_ITEM');
    const singleMove = captureMoves && commands.length === 1 && !this.#positionBindings;
    if (this.#plugins.derives || this.#trace || (captureMoves && !singleMove))
      return this.batch((send) => {
        for (const command of commands) send(command);
      });
    const batch = commands.map(encodeAction);
    for (const command of commands) this.#trackDate(command);
    const move = batch[0];
    let history: Frame | undefined;
    if (singleMove && 'type' in move && move.type === 'MOVE_ITEM') {
      const { path, rowKey, toPosition: to } = move;
      const { position: from } = request(this.session, { row: { path, rowKey } });
      if (from !== undefined && from !== to) {
        history = new Frame();
        history.moveDelta = { moves: [{ collectionPath: path, rowKey, from, to }], before: new Map() };
      }
    }
    return this.#publish(
      request(this.session, { batch }),
      false,
      commands.every((cmd) => cmd.silent),
      history,
      false,
      commands,
    );
  }

  preview(commands: readonly Action[]): ChangeSet {
    if (!Array.isArray(commands)) throw new WtProtocolError('WT_INVALID_COMMAND');
    this.#assertCanPreview();
    if (this.#plugins.derives) return this.withPreview(commands, (_, change) => change);
    return this.#publish(request(this.session, { preview: commands.map(encodeAction) }), true);
  }
  #assertCanPreview() {
    if (this.#projecting || this.#frame) throw new WtProtocolError('WT_TRANSACTION_ALREADY_ACTIVE');
    if (this.#emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
  }

  #preparePreview(frame: Frame, commands: readonly Action[]): Updates {
    if (!Array.isArray(commands)) throw new WtProtocolError('WT_INVALID_COMMAND');
    if (!this.#plugins.derives && !this.#trace && commands.every(isWrite)) {
      const project = commands.map((command) => {
        assertAction(command);
        const copy = cloneData(command);
        frame.commands.push(copy);
        return copy;
      });
      const result = request(this.session, { stage: { project } });
      this.#frame = frame;
      return result;
    }
    this.#begin(frame);
    for (const command of commands) this.#apply(frame, command);
    return request(this.session, { stage: { seal: null } });
  }

  withPreview<T>(commands: readonly Action[], project: (view: PreviewView, change: ChangeSet) => SyncResult<T>): T {
    this.#assertCanPreview();
    const frame = this.#createFrame();
    let active = true;
    try {
      this.#projecting = true;
      const changes = this.#publish(this.#preparePreview(frame, commands), true);
      const view = this.#view(() => {
        if (!active) throw new WtProtocolError('WT_NO_ACTIVE_TRANSACTION');
      }, true);
      const value = project(view, changes);
      active = false;
      assertSynchronous(value, 'asyncProjection');
      return value;
    } finally {
      active = false;
      this.#projectingValidation = false;
      this.#projecting = false;
      this.#discard(frame);
    }
  }

  // Before a move is published, retain only the old values of affected
  // inputs. Rules are evaluated against the restored positions on replay.
  #recordMoves(frame: Frame, delta: Updates) {
    if (
      !frame.moves.length ||
      !delta.orderChangedPaths?.length ||
      delta.metadataChangedPaths?.length ||
      delta.presenceChangedPaths?.length ||
      delta.removedFields?.length ||
      frame.commands.some(
        (cmd) =>
          'type' in cmd && (cmd.type === 'REMOVE_ITEM' || cmd.type === 'APPEND_ITEM' || cmd.type === 'PATCH_METADATA'),
      )
    )
      return;
    const paths = [...Object.keys(delta.values), ...(delta.deletedPaths ?? [])];
    const before = new Map<string, ValueNode | undefined>();
    if (paths.length) {
      const schema = request(this.session, { schema: paths }).schema;
      const fields = request(this.session, { read: paths });
      for (const path of paths) if (!schema[path]?.rule) before.set(path, node(fields, path));
    }
    frame.moveDelta = { moves: frame.moves, before };
  }

  #createFrame() {
    return new Frame(this.#frame?.rows ?? this.#rows, new RowIndex(() => this.#staged));
  }
  #begin(frame = this.#createFrame()) {
    frame.derived = this.#frame?.derived ?? 0;
    frame.schemaEdits = this.#frame?.schemaEdits ?? 0;
    request(this.session, { stage: { begin: !!this.#trace } });
    this.#frame = frame;
    return frame;
  }
  #notifyRollback() {
    this.#lifecycle.notify((o) => o.onRollback?.());
    for (const listener of [...this.#rollback]) this.#deliver(listener);
  }

  #discard(frame: Frame, parent?: Frame) {
    frame.active = false;
    if (this.#frame !== frame) return;
    this.#frame = parent;
    if (parent) parent.derived = frame.derived;
    request(this.session, { stage: { discard: null } });
    for (const effect of frame.effects) if (effect.discard) this.#deliver(effect.discard);
  }
  batch<T>(callback: (send: (action: Action) => void) => SyncResult<T>): ChangeSet {
    this.assertWritable();
    if (this.#emitting || (this.#deriving && !this.#frame?.structured))
      throw new WtProtocolError('REENTRANT_TRANSACTION');
    const outer = this.#frame;
    const frame = this.#begin();
    let committed: Updates;
    try {
      const value = callback((command) => this.#apply(frame, command));
      frame.active = false;
      if (this.#frame !== frame) return emptyChange();
      if (frame.failed) throw frame.failed.error;
      assertSynchronous(value, 'asyncBatch');
      if (outer) {
        request(this.session, { stage: { commit: null } });
        this.#frame = outer;
        outer.merge(frame);
        return emptyChange();
      }
      const prepared = request(this.session, { stage: { seal: null } });
      this.#recordMoves(frame, prepared);
      const result = request(this.session, { stage: { commit: null } });
      this.#frame = undefined;
      committed = {
        ...result,
        ...(frame.written.length && { writtenPaths: frame.written }),
        evaluatedPaths: prepared.evaluatedPaths,
        traceVisibilityErrors: prepared.traceVisibilityErrors,
        skippedNoOpCount: prepared.skippedNoOpCount,
      };
    } catch (error) {
      const rollback = () => {
        this.#discard(frame, outer);
        this.#notifyRollback();
      };
      if (outer) rollback();
      else this.#emit(() => this.#lifecycle.prepare(undefined, false, false, rollback));
      throw frame.failed?.error ?? error;
    }
    return this.#publish(
      committed,
      false,
      !frame.structured && !frame.imported && frame.commands.every((command) => command.silent),
      frame,
      frame.imported,
    );
  }

  destroy() {
    this.assertWritable();
    if (this.#disposed) return;
    this.#disposed = true;
    this.#lifecycle.destroy();
    this.#rows.clear();
    this.#rowIndex.clear();
    this.#compiled = false;
    const frame = this.#frame;
    this.#frame = undefined;
    if (frame) {
      frame.active = false;
      for (const effect of frame.effects) if (effect.discard) this.#deliver(effect.discard);
    }
    this.#queue.clear();
    this.#syncBlackboard({ ok: true, values: {}, errors: {}, decimals: [] }, true);
    this.#plugins.destroy();
    this.#observers.clear();
    this.#updates.clear();
    this.#compiles.clear();
    this.#rollback.clear();
    this.session.dispose();
  }
}
