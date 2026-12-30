import { maxSessionBytes } from './calculate.mts';
import { getCompact, type CompactOps } from './compact.mts';
import { EngineEvents } from './engine-events.mts';
import { createInternalHost, type InternalHost } from './engine-host.mts';
import {
  compileExtensions,
  readLimits,
  type Action,
  type BlackboardSink,
  type ChangeSet,
  type Commit,
  type CompileExtensions,
  type EngineOptions,
  type Limits,
  type Observer,
  type TransactionIdentity,
} from './engine-options.mts';
import { Board, syncBlackboard } from './engine-view.mts';
import { WtProtocolError } from './errors.mts';
import { createExpressionTools, invokeLazy, utcDay } from './expressions.mts';
import { FunctionHost, type FunctionCallback, type FunctionArity, type Registry } from './functions.mts';
import { internalHost, type PublisherFactory } from './lifecycle.mts';
import type { Plugin, PluginInput, PreviewView } from './plugins.mjs';
import type {
  Calculation,
  DecimalOptions,
  Fields,
  Input,
  OrderedSnapshot,
  Row,
  Runtime,
  Schema,
  Session,
  Snapshot,
  StructuredImport,
  Updates,
} from './protocol.mjs';
import { request, structuredContext, importDocument } from './request.mts';
import { RowIndex, RowListings } from './rows.mts';
import { prepareSchema } from './schema-input.mts';
import { snapshotData } from './snapshot.mts';
import { emptyChange, type SyncResult } from './stage.mts';
import { Transactions, type CommitOptions } from './transactions.mts';

export { compileExtensions } from './engine-options.mts';
export type {
  Action,
  ChangeSet,
  Commit,
  CompileExtensions,
  EngineOptions,
  EvaluationTraceEvent,
  ValueNode,
} from './engine-options.mts';
export { WtProtocolError } from './errors.mts';
export type { PreviewView, ReadonlyEngineView, Plugin } from './plugins.mts';

const attachPlugins = Symbol.for('welltaut.adapter.attachPlugins.v1');
const restoreOwned = Symbol.for('welltaut.adapter.restore.v1');
const registryRollback = Symbol.for('welltaut.adapter.registryRollback.v1');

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
  readonly #runtime: Pick<Runtime, 'createSession'> & { reserveSchema?(fields: number, rules: number): void };
  readonly #events: EngineEvents;
  readonly [internalHost]: InternalHost;
  #compact?: CompactOps;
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
  readonly #timeZone: string;
  readonly #formatDate: (epoch: number) => string;
  readonly #rows = new RowListings();
  readonly #rowIndex = new RowIndex(() => this.session);
  readonly #board = new Board(this);
  #revision = 0;
  #schemaRevision = 0;
  #recordRevision = 0;
  #version?: string;
  readonly #transactions: Transactions;
  #disposed = false;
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
    this.#events = new EngineEvents(this, options, this.#limits.maxReentrantQueueDepth, makePublisher);
    this.#transactions = new Transactions(this, {
      events: this.#events,
      limits: this.#limits,
      rows: this.#rows,
      watchCalendar: () => {
        this.#functions.dateForEvaluation = () => this.today();
      },
      publish: (identity, result, options) => this.#publish(identity, result, options),
    });
    this[internalHost] = createInternalHost(
      this,
      runtime,
      this.#events.lifecycle,
      this.#rowIndex,
      () => this.#events.logger,
      (commit, imported) => this.#publish(this.#events.start(), commit(), { imported }),
    );
  }
  #open() {
    const base = this.#runtime.createSession();
    this.#compact = getCompact(base);
    return new FunctionHost(
      base,
      (error) => this.logError('Validation function failed', error),
      this.#registry,
      (evaluate, args) =>
        invokeLazy(this.#runtime, this.getFunctionRegistry(), evaluate, args, {
          clock: () => this.#events.clock(),
          formatDate: this.#formatDate,
          timeZone: this.#timeZone,
        }),
      this.#registry ? undefined : () => builtinRegistry(this.#runtime),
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
    this.#events.updateRuntimeCallbacks(options);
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
    this.#events.plugins.install(plugins, (added) => {
      if (this.#compiled) this.#events.plugins.compiled(this.getSchema(), added);
    });
  }
  [restoreOwned](state: Snapshot) {
    this.assertWritable();
    const identity = this.#events.start();
    const result = request(this.session, {
      restore: { state: snapshotData(state), options: { applyDefaults: false }, schema: this.getSchema() },
    });
    this.#publish(identity, result, { silent: true, imported: true });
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
    if (this.#events.emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    if (this.isInTransaction()) throw new WtProtocolError('WT_RECOMPILE_INSIDE_BATCH');
    if (this.#disposed) {
      this.#functions = this.#open();
      this.#transactions.reopen();
      this.#disposed = false;
    }
    if (
      this.#compact &&
      !this.#sink &&
      !this.#decimal &&
      !this.#defaultPrecision &&
      !this.#registry &&
      !this.#functions.hasExtensions &&
      !functions.length &&
      !plugins.length
    ) {
      const compactOptions = {
        maxReplyBytes: maxSessionBytes,
        ...options,
        ...this.getCollectionLimits(),
        maxHiddenResetPasses: this.#limits.maxHiddenResetPasses,
      };
      if (this.#compact.compile(schema, compactOptions, this.#runtime.reserveSchema)) {
        this.#functions.freeze();
        this.#rows.clear();
        this.#rowIndex.clear();
        this.#compiled = true;
        this.#revision++;
        this.#schemaRevision++;
        this.#recordRevision++;
        this.#functions.dateForEvaluation = undefined;
        this.#version = options.schemaVersion;
        this.#transactions.positionBindings = false;
        this.#precision = options.defaultPrecision;
        install?.();
        this.#events.compiled(schema);
        return;
      }
    }
    const { schema: normalized, calendar } = prepareSchema(schema, this.#runtime.reserveSchema);
    const compile = {
      schema: normalized,
      options: {
        maxReplyBytes: maxSessionBytes,
        ...(this.#decimal && { decimal: this.#decimal }),
        ...(this.#defaultPrecision && { defaultPrecision: this.#defaultPrecision }),
        ...options,
        ...this.getCollectionLimits(),
        maxHiddenResetPasses: this.#limits.maxHiddenResetPasses,
      },
      ...(calendar && { today: this.today() }),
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
        this.#events.plugins.install(plugins, publish);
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
    this.#functions.dateForEvaluation = calendar ? () => this.today() : undefined;
    this.#version = options.schemaVersion;
    this.#transactions.positionBindings = options.positionBindings === true;
    this.#precision = compile.options.defaultPrecision;
    install?.();
    this.#events.compiled(schema);
  }
  #syncBlackboard(fields: Fields & { deletedPaths?: string[] }, replace: boolean) {
    const sink = this.#sink;
    if (sink) this.#events.deliver(() => syncBlackboard(sink, fields, replace), 'Blackboard synchronization error:');
  }
  assertCompiled() {
    if (!this.#compiled) throw new WtProtocolError('WT_ENGINE_NOT_COMPILED', '', 'Engine not compiled');
  }
  isCompiled() {
    return this.#compiled;
  }
  isEmitting() {
    return this.#events.emitting;
  }
  isInTransaction() {
    return this.#transactions.frame !== undefined;
  }
  get readSession(): Session {
    return this.#transactions.readSession;
  }
  inPreview() {
    return this.#transactions.inPreview();
  }
  isProjectingValidation() {
    return this.#transactions.isProjectingValidation();
  }
  beginValidationProjection(): Set<string> {
    return this.#transactions.beginValidationProjection();
  }
  assertWritable() {
    this.#transactions.assertWritable();
  }
  stageEffect(commit: () => void, discard?: () => void) {
    this.#transactions.stageEffect(commit, discard);
  }
  getCompileRevision() {
    return this.#revision;
  }
  getSchemaRevision() {
    return this.#schemaRevision + (this.#transactions.frame?.schemaEdits ?? 0);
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
    this.assertCompiled();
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
    this.assertCompiled();
    const response = this.readSession.execute({ visibility: [path] });
    if (!response.ok && response.code !== 'WT_INVALID_COMMAND') throw new WtProtocolError(response.code, path);
    return response.ok ? (response.visibility[path] ?? true) : true;
  }
  evaluateVisibility() {
    this.assertCompiled();
    return request(this.readSession, { visibility: null }).visibility;
  }
  getVisibilityError(path: string) {
    if (!this.#compiled) return undefined;
    const response = this.session.execute({ visibility: [path] });
    if (!response.ok) {
      if (response.code === 'WT_INVALID_COMMAND') return undefined;
      throw new WtProtocolError(response.code, path);
    }
    return response.visibilityErrors[path];
  }
  [structuredContext]() {
    this.assertCompiled();
    return {
      board: this.#sink,
      precision: this.#precision,
      decimal: this.#decimal,
      recordRevision: this.#recordRevision,
    };
  }
  [importDocument](input: StructuredImport, writtenPaths: string[]): ChangeSet {
    return this.#transactions.importDocument(input, writtenPaths);
  }

  exportState(): OrderedSnapshot {
    this.assertCompiled();
    if (this.#compact && !this.#functions.hasExtensions && !this.#functions.dateForEvaluation) {
      const fast = this.#compact.exportState();
      if (fast) return fast;
    }
    return request(this.session, { export: null }).state;
  }
  importState(state: Snapshot, options?: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean }): ChangeSet {
    return this.#transactions.importState(state, options);
  }
  getCollectionRows(path: string): Row[] {
    if (!this.#compiled) return [];
    return (this.#transactions.frame?.rows ?? this.#rows).read(this.readSession, path, 'numeric');
  }
  getPresentationRows(path: string): Row[] {
    this.assertCompiled();
    return (this.#transactions.frame?.rows ?? this.#rows).read(this.readSession, path, 'presentation');
  }
  exportCollectionRows() {
    if (!this.#compiled) return {};
    const rows = this.exportState().rowKeys;
    return Object.fromEntries(Object.entries(rows).filter(([, entries]) => entries.length));
  }
  getCollectionRowKey(path: string, index: number) {
    if (!this.isCompiled()) return undefined;
    return (this.#transactions.frame?.rowIndex ?? this.#rowIndex).getRowKey(path, index);
  }
  readonly dependencyGraph = Object.freeze({
    getDependencies: (path: string) => request(this.readSession, { dependencies: path }).dependencies,
  });
  resolveCollectionPath(path: string, key: string, field: string) {
    if (!this.isCompiled()) return '';
    const index = (this.#transactions.frame?.rowIndex ?? this.#rowIndex).getIndex(path, key);
    return index === undefined ? '' : path + '[' + index + '].' + field;
  }
  appendItem(path: string, payload: Record<string, Input> = {}) {
    if (this.#events.emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    return this.dispatch({ type: 'APPEND_ITEM', path, payload });
  }
  removeItem(path: string, index: number) {
    return this.execute([{ type: 'REMOVE_ITEM', path, index }]);
  }
  removeItemByKey(path: string, rowKey: string) {
    if (this.#events.emitting) throw new WtProtocolError('REENTRANT_TRANSACTION');
    this.assertWritable();
    this.assertCompiled();
    if (typeof path !== 'string' || typeof rowKey !== 'string' || !rowKey) return emptyChange(this.#events.start());
    // Staged operations, plugins and tracing need the public, indexed command.
    const frame = this.#transactions.frame;
    if (frame || this.#events.plugins.derives || this.#events.trace) {
      const index = (frame?.rowIndex ?? this.#rowIndex).getIndex(path, rowKey);
      return index === undefined ? emptyChange(this.#events.start()) : this.removeItem(path, index);
    }
    const identity = this.#events.start();
    const result = request(this.session, { batch: [{ type: 'REMOVE_ITEM', path, rowKey }] });
    return result.membershipChangedPaths?.length ? this.#publish(identity, result) : emptyChange(identity);
  }
  moveItemByKey(path: string, rowKey: string, toPosition: number) {
    return this.execute([{ type: 'MOVE_ITEM', path, rowKey, toPosition }]);
  }
  today() {
    try {
      const value = this.#formatDate(this.#events.clock());
      return value.length === 10 ? value : null;
    } catch {
      return null;
    }
  }
  observeRollback(listener: () => void) {
    return this.#events.observeRollback(listener);
  }
  observeUpdates(listener: (commit: Commit) => void) {
    return this.#events.observeUpdates(listener);
  }
  subscribe(listener: Observer) {
    return this.#events.subscribe(listener);
  }
  subscribeToCompiles(listener: () => void) {
    return this.#events.subscribeToCompiles(listener);
  }
  logError(message: string, error: unknown) {
    this.#events.logError(message, error);
  }

  #publish(identity: TransactionIdentity, result: Updates, options: CommitOptions = {}): ChangeSet {
    const { silent = false, imported = false, frame, actions = frame?.commands ?? [] } = options;
    if (options.scalar === result) {
      const change = this.#events.scalarChange(identity, result);
      this.#syncBlackboard(result, false);
      this.#events.publishScalar(change, result, actions, !!options.effective);
      return change;
    }
    const change = this.#events.change(identity, result);
    this.#rows.publish(result);
    if (result.membershipChangedPaths?.length || result.removedFields?.length || imported) this.#rowIndex.clear();
    this.#syncBlackboard(result, false);
    const schemaChanged = !!(
      result.metadataChangedPaths?.length ||
      result.removedFields?.length ||
      result.membershipChangedPaths?.length
    );
    let edits = frame?.schemaEdits ?? 0;
    if (!frame) {
      for (const cmd of actions)
        if (cmd.type === 'APPEND_ITEM' || cmd.type === 'REMOVE_ITEM' || cmd.type === 'PATCH_METADATA') edits++;
    }
    this.#schemaRevision += edits || (schemaChanged ? 1 : 0);
    // A checked document creates only rows from existing item templates.
    // Keep the descriptor-copy shape across those writes.
    if (imported || edits || (schemaChanged && !result.writtenPaths)) this.#recordRevision++;
    this.#events.publish({ result, change, actions, schemaChanged, silent, imported, frame });
    return change;
  }

  registerPlugin(plugin: Plugin) {
    this.assertWritable();
    if (this.#compiled) {
      try {
        this.#events.logger?.warn?.('Registering plugin after compile() may miss initial state');
      } catch {
        /* Logging cannot affect registration. */
      }
    }
    this.#events.plugins.register(plugin);
  }

  dispatch(command: Action): ChangeSet {
    return this.#transactions.dispatch(command);
  }
  execute(commands: readonly Action[]): ChangeSet {
    return this.#transactions.execute(commands);
  }
  preview(commands: readonly Action[]): ChangeSet {
    return this.#transactions.preview(commands);
  }
  withPreview<T>(commands: readonly Action[], project: (view: PreviewView, change: ChangeSet) => SyncResult<T>): T {
    return this.#transactions.withPreview(commands, project);
  }
  batch<T>(callback: (send: (action: Action) => void) => SyncResult<T>): ChangeSet {
    return this.#transactions.batch(callback);
  }

  destroy() {
    this.assertWritable();
    if (this.#disposed) return;
    this.#disposed = true;
    this.#events.lifecycle.destroy();
    this.#rows.clear();
    this.#rowIndex.clear();
    this.#compiled = false;
    this.#transactions.close();
    this.#syncBlackboard({ ok: true, values: {}, errors: {}, decimals: [] }, true);
    this.#events.clear();
    this.session.dispose();
  }
}
