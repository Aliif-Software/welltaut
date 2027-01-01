import { withTrustedJson } from './array-transport.mts';
import { maxSessionBytes } from './calculate.mts';
import { captureAction } from './commands.mts';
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
import { Board, readScalarBoard, stageBlackboard, syncBlackboard } from './engine-view.mts';
import { WtProtocolError } from './errors.mts';
import { createRegistryClass, invokeLazy, utcDay } from './expressions.mts';
import {
  FunctionHost,
  type Definition,
  type FunctionCallback,
  type FunctionArity,
  type Registry,
} from './functions.mts';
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
import type { ScalarSession } from './scalar-tier.mts';
import { executeWrite } from './scalar.mts';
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
    registry = createRegistryClass(runtime).createWithBuiltins();
    registry.freeze();
    defaultRegistries.set(runtime, registry);
  }
  return registry;
}

/** One application session. Host state holds listeners and pending callback commands only. */
export class Engine {
  readonly #runtime: Pick<Runtime, 'createSession'> & {
    createScalarSession?(): ScalarSession | undefined;
  };
  readonly #events: EngineEvents;
  readonly [internalHost]: InternalHost;
  #scalar?: ScalarSession;
  #compact?: CompactOps;
  #functions?: FunctionHost;
  readonly #extensions = new Map<string, Definition>();
  #compiled = false;
  get session(): Session {
    return this.#ensureFull();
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
  readonly #board: Board;
  #revision = 0;
  #schemaRevision = 0;
  #recordRevision = 0;
  #version?: string;
  #transactions?: Transactions;
  #disposed = false;
  #precision?: EngineOptions['defaultPrecision'];

  constructor(
    runtime: Pick<Runtime, 'createSession'> & {
      createScalarSession?(): ScalarSession | undefined;
    },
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
    this.#board = new Board(this, this.#sink);
    this.#decimal = options.decimal && { ...options.decimal };
    this.#defaultPrecision = options.defaultPrecision;
    this.#events = new EngineEvents(this, options, this.#limits.maxReentrantQueueDepth, makePublisher);
    if (this.#canStartScalar()) this.#scalar = this.#runtime.createScalarSession?.();
    if (!this.#scalar) this.#ensureFull();
    this[internalHost] = createInternalHost(
      this,
      this.#board,
      runtime,
      this.#events.lifecycle,
      this.#rowIndex,
      () => this.#events.logger,
      (operation) => this.#ensureTransactions().restoreHistory(operation),
    );
  }
  #canStartScalar(): boolean {
    return (
      typeof this.#runtime.createScalarSession === 'function' &&
      !this.#registry &&
      !this.#sink &&
      !this.#decimal &&
      !this.#defaultPrecision &&
      !this.#events.trace
    );
  }
  #ensureFull(): FunctionHost {
    if (this.#functions) return this.#functions;
    this.#disposed = false;
    const scalar = this.#scalar;
    const base = this.#runtime.createSession();
    const compact = getCompact(base);
    const clock = { clock: () => this.#events.clock(), formatDate: this.#formatDate, timeZone: this.#timeZone };
    const functions = new FunctionHost(
      base,
      (error) => this.logError('Validation function failed', error),
      this.#registry,
      (evaluate, args) => invokeLazy(this.#runtime, this.getFunctionRegistry(), evaluate, args, clock, this.#decimal),
      this.#registry ? undefined : () => builtinRegistry(this.#runtime),
      this.#extensions,
      clock,
    );
    if (scalar && this.#compiled) {
      try {
        const promo = scalar.buildPromotion();
        if (!promo) throw new Error('Failed to build scalar promotion');
        base.reserveSchema?.(promo.fieldCount, promo.ruleCount);
        if (!compact?.compileBytes(promo.compileBytes)) throw new Error('Failed to promote scalar session');
        if (promo.edits) {
          // Replay only edited inputs so original schema defaults stay intact
          // without exporting or importing the entire document.
          const reply = executeWrite(functions, { batch: promo.edits });
          if (!reply.ok) throw new Error('Failed to replay scalar edits');
        }
        functions.freeze();
      } catch (error) {
        functions.dispose();
        throw error;
      }
    }
    this.#scalar = undefined;
    this.#compact = compact;
    // The registry outlives the native session, including its registration lock.
    if (this.#revision > 0 && !functions.view.isFrozen()) functions.freeze();
    this.#functions = functions;
    this.#transactions = new Transactions(this, {
      events: this.#events,
      limits: this.#limits,
      rows: this.#rows,
      callbacks: () => functions.hasExtensions || !!this.#registry,
      resolvePatch: ({ payload }) => {
        if (!this.#registry) return;
        for (const source of [
          payload.rule,
          payload.visibility?.rule,
          ...(Array.isArray(payload.validations) ? payload.validations.map((v) => v?.rule) : []),
        ]) {
          if (typeof source !== 'string') continue;
          const result = base.execute({ parse: { source } });
          if (result.ok && 'functions' in result) functions.resolve(result.functions);
        }
      },
      stageBoard: this.#sink ? (fields) => stageBlackboard(this.#sink!, fields) : undefined,
      watchCalendar: () => {
        functions.dateForEvaluation = () => this.today();
      },
      publish: (identity, result, options) => this.#publish(identity, result, options),
    });
    scalar?.dispose();
    return functions;
  }
  #ensureTransactions(): Transactions {
    this.#ensureFull();
    const tx = this.#transactions;
    if (!tx) throw new WtProtocolError('WT_INVALID_COMMAND');
    return tx;
  }
  [readScalarBoard](path: string) {
    return this.#scalar?.readValue(path);
  }
  registerFunction(name: string, arity: FunctionArity, evaluate: FunctionCallback, options?: { pure?: boolean }) {
    this.assertWritable();
    this.#ensureFull().register(name, arity, evaluate, options);
  }
  updateRuntimeCallbacks(
    options: Pick<EngineOptions, 'clock' | 'idGenerator' | 'logger' | 'onTrace' | 'onQueuedDispatchError'> = {},
  ) {
    this.assertWritable();
    if (options.onTrace) this.#ensureFull();
    this.#events.updateRuntimeCallbacks(options);
  }
  getFunctionRegistry() {
    return this.#ensureFull().view;
  }
  [registryRollback]() {
    this.assertWritable();
    if (this.#registry && !this.#registry.captureRegistrationRollback) return undefined;
    return this.#ensureFull().checkpoint();
  }
  [attachPlugins](plugins: readonly PluginInput[]) {
    this.assertWritable();
    this.#ensureFull();
    this.#events.plugins.install(plugins, (added) => {
      if (this.#compiled) this.#events.plugins.compiled(this.getSchema(), added);
    });
  }
  [restoreOwned](state: Snapshot) {
    this.assertWritable();
    this.#ensureTransactions().restoreHistory(
      {
        restore: { state: snapshotData(state), options: { applyDefaults: false }, schema: this.getSchema() },
      },
      true,
    );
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
      if (!this.#functions && !this.#extensions.size && this.#canStartScalar())
        this.#scalar = this.#runtime.createScalarSession?.();
      if (!this.#scalar) this.#ensureFull();
      this.#disposed = false;
    }
    if (
      this.#scalar &&
      !this.#sink &&
      !this.#decimal &&
      !this.#defaultPrecision &&
      !this.#registry &&
      !functions.length &&
      !plugins.length
    ) {
      const compactOptions = {
        maxReplyBytes: maxSessionBytes,
        ...options,
        ...this.getCollectionLimits(),
        maxHiddenResetPasses: this.#limits.maxHiddenResetPasses,
      };
      if (this.#scalar.compile(schema, compactOptions)) {
        this.#rows.clear();
        this.#rowIndex.clear();
        this.#compiled = true;
        this.#revision++;
        this.#schemaRevision++;
        this.#recordRevision++;
        this.#version = options.schemaVersion;
        this.#precision = options.defaultPrecision;
        install?.();
        this.#events.compiled(schema);
        return;
      }
    }
    const fnHost = this.#ensureFull();
    const tx = this.#ensureTransactions();
    if (
      this.#compact &&
      !this.#sink &&
      !this.#decimal &&
      !this.#defaultPrecision &&
      !this.#registry &&
      !fnHost.hasExtensions &&
      !functions.length &&
      !plugins.length
    ) {
      const compactOptions = {
        maxReplyBytes: maxSessionBytes,
        ...options,
        ...this.getCollectionLimits(),
        maxHiddenResetPasses: this.#limits.maxHiddenResetPasses,
      };
      if (this.#compact.compile(schema, compactOptions, fnHost.reserveSchema)) {
        fnHost.freeze();
        this.#rows.clear();
        this.#rowIndex.clear();
        this.#compiled = true;
        this.#revision++;
        this.#schemaRevision++;
        this.#recordRevision++;
        fnHost.dateForEvaluation = undefined;
        this.#version = options.schemaVersion;
        tx.positionBindings = false;
        this.#precision = options.defaultPrecision;
        install?.();
        this.#events.compiled(schema);
        return;
      }
    }
    const { schema: normalized, calendar } = prepareSchema(schema, fnHost.reserveSchema);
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
    };
    const publish = () => {
      const previous = fnHost.dateForEvaluation;
      if (calendar) fnHost.dateForEvaluation = () => this.today();
      const result = (() => {
        try {
          return request(fnHost, { compile });
        } finally {
          fnHost.dateForEvaluation = previous;
        }
      })();
      fnHost.freeze();
      this.#syncBlackboard(result, true);
    };
    if (functions.length || plugins.length || this.#registry) {
      // Discovery must not assign builtin semantics before the registry resolves aliases.
      const { functionNames } = request(fnHost, { discover: compile });
      if (functions.length && this.#registry && !this.#registry.captureRegistrationRollback) {
        throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Custom registry lacks rollback support.');
      }
      const rollback = fnHost.checkpoint();
      try {
        for (const fn of functions)
          this.registerFunction(fn.name, fn.arity, fn.evaluate, fn.pure === undefined ? undefined : { pure: fn.pure });
        fnHost.resolve(functionNames);
        request(fnHost, { preflight: compile });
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
    fnHost.dateForEvaluation = calendar ? () => this.today() : undefined;
    this.#version = options.schemaVersion;
    tx.positionBindings = options.positionBindings === true;
    this.#precision = compile.options.defaultPrecision;
    install?.();
    this.#events.compiled(schema);
  }
  #syncBlackboard(fields: Fields & { deletedPaths?: string[] }, replace: boolean) {
    const sink = this.#sink;
    if (sink) this.#events.deliver(() => syncBlackboard(sink, fields, replace), 'Blackboard synchronization error:');
  }
  assertCompiled() {
    if (!this.isCompiled()) throw new WtProtocolError('WT_ENGINE_NOT_COMPILED', '', 'Engine not compiled');
  }
  isCompiled() {
    return this.#compiled && !this.#functions?.closed && !this.#scalar?.closed;
  }
  isEmitting() {
    return this.#events.emitting;
  }
  isInTransaction() {
    return this.#transactions?.frame !== undefined;
  }
  get readSession(): Session {
    return this.#ensureTransactions().readSession;
  }
  inPreview() {
    return this.#transactions?.inPreview() ?? false;
  }
  isProjectingValidation() {
    return this.#transactions?.isProjectingValidation() ?? false;
  }
  beginValidationProjection(): Set<string> {
    return this.#ensureTransactions().beginValidationProjection();
  }
  assertWritable() {
    this.#transactions?.assertWritable();
  }
  stageEffect(commit: () => void, discard?: () => void) {
    this.assertWritable();
    if (this.#transactions) this.#transactions.stageEffect(commit, discard);
    else commit();
  }
  getCompileRevision() {
    return this.#revision;
  }
  getSchemaRevision() {
    return this.#schemaRevision + (this.#transactions?.frame?.schemaEdits ?? 0);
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
    const command = { explain: path };
    const explanation = (
      typeof path === 'string'
        ? withTrustedJson(command, () => request(this.readSession, command))
        : request(this.readSession, command)
    ).explanation;
    if (!this.#sink?.get || this.isInTransaction()) return explanation;
    const node = this.#board.get(path);
    const { value: _value, error: _error, ...metadata } = explanation;
    return { ...metadata, ...(node?.kind === 'value' ? { value: node.value } : node ? { error: node.error } : {}) };
  }
  isComputedField(path: string) {
    if (!this.isCompiled()) return false;
    const scalar = this.#scalar?.isRule(path);
    if (scalar !== undefined) return scalar;
    return !!request(this.readSession, { lookup: path }).field?.isComputed;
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
    if (!this.isCompiled() || this.#scalar) return undefined;
    const response = this.readSession.execute({ visibility: [path] });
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
    return this.#ensureTransactions().importDocument(input, writtenPaths);
  }

  exportState(): OrderedSnapshot {
    this.assertCompiled();
    if (this.#scalar) {
      const fast = this.#scalar.exportState();
      if (fast) return fast;
    }
    const fnHost = this.#ensureFull();
    if (this.#compact && !fnHost.hasExtensions && !fnHost.dateForEvaluation) {
      const fast = this.#compact.exportState();
      if (fast) return fast;
    }
    return request(fnHost, { export: null }).state;
  }
  importState(state: Snapshot, options?: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean }): ChangeSet {
    return this.#ensureTransactions().importState(state, options);
  }
  getCollectionRows(path: string): Row[] {
    if (!this.isCompiled()) return [];
    return (this.#transactions?.frame?.rows ?? this.#rows).read(this.readSession, path, 'numeric');
  }
  getPresentationRows(path: string): Row[] {
    this.assertCompiled();
    return (this.#transactions?.frame?.rows ?? this.#rows).read(this.readSession, path, 'presentation');
  }
  exportCollectionRows() {
    if (!this.isCompiled()) return {};
    const rows = this.exportState().rowKeys;
    return Object.fromEntries(Object.entries(rows).filter(([, entries]) => entries.length));
  }
  getCollectionRowKey(path: string, index: number) {
    if (!this.isCompiled()) return undefined;
    return (this.#transactions?.frame?.rowIndex ?? this.#rowIndex).getRowKey(path, index);
  }
  readonly dependencyGraph = Object.freeze({
    getDependencies: (path: string) => request(this.readSession, { dependencies: path }).dependencies,
  });
  resolveCollectionPath(path: string, key: string, field: string) {
    if (!this.isCompiled()) return '';
    const index = (this.#transactions?.frame?.rowIndex ?? this.#rowIndex).getIndex(path, key);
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
    const tx = this.#ensureTransactions();
    const frame = tx.frame;
    if (frame || this.#sink || this.#events.plugins.derives || this.#events.trace) {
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
    if (!frame && !options.boardStaged) this.#syncBlackboard(result, false);
    const schemaChanged = !!(
      result.metadataChangedPaths?.length ||
      result.removedFields?.length ||
      result.membershipChangedPaths?.length
    );
    let edits = frame?.schemaEdits ?? 0;
    if (!frame) {
      for (const cmd of actions)
        if (
          cmd.type === 'APPEND_ITEM' ||
          (cmd.type === 'REMOVE_ITEM' && schemaChanged) ||
          cmd.type === 'PATCH_METADATA'
        )
          edits++;
    }
    if (
      !schemaChanged &&
      edits &&
      actions.every((action) => action.type !== 'APPEND_ITEM' && action.type !== 'PATCH_METADATA')
    )
      edits = 0;
    if (result.membershipChangedPaths && actions.some((a) => a.type === 'PATCH_METADATA')) {
      for (const path of result.membershipChangedPaths) {
        if (
          actions.some((a) => a.type === 'PATCH_METADATA' && a.path.startsWith(path + '[')) &&
          !actions.some((a) => a.path === path && (a.type === 'APPEND_ITEM' || a.type === 'REMOVE_ITEM'))
        )
          edits++;
      }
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
    this.#ensureFull();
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
    if (this.#scalar) {
      this.assertWritable();
      this.assertCompiled();
      if (this.#events.emitting) {
        const identity = this.#events.start();
        this.#events.enqueue(command);
        return emptyChange(identity);
      }
      if (!this.#events.plugins.derives && !this.#events.trace) {
        // Run clock and idGenerator before scalar mutation so a throw preserves state.
        // Callbacks may inspect the engine (e.g. getSchema()) and promote it, so
        // re-check this.#scalar after start().
        const identity = this.#events.start();
        if (this.#disposed) throw new WtProtocolError('WT_ENGINE_NOT_COMPILED', '', 'Engine not compiled');
        const action = captureAction(command);
        if (
          this.#scalar &&
          action.type === 'SET_VALUE' &&
          (typeof action.payload === 'number' || typeof action.payload === 'boolean')
        ) {
          const fast = this.#scalar.edit(action.path, action.payload, false);
          if (fast)
            return this.#publish(identity, fast.result, {
              scalar: fast.result,
              effective: fast.effective,
              actions: [action],
            });
        }
        return this.#ensureTransactions().dispatch(action, identity);
      }
    }
    return this.#ensureTransactions().dispatch(command);
  }
  execute(commands: readonly Action[]): ChangeSet {
    if (
      this.#scalar &&
      Array.isArray(commands) &&
      commands.length === 1 &&
      !this.#events.emitting &&
      !this.#events.plugins.derives &&
      !this.#events.trace
    ) {
      return this.dispatch(commands[0]!);
    }
    return this.#ensureTransactions().execute(commands);
  }
  preview(commands: readonly Action[]): ChangeSet {
    if (
      this.#scalar &&
      Array.isArray(commands) &&
      commands.length === 1 &&
      !this.#events.emitting &&
      !this.#events.plugins.derives
    ) {
      this.assertCompiled();
      const action = captureAction(commands[0]!);
      if (action.type === 'SET_VALUE' && (typeof action.payload === 'number' || typeof action.payload === 'boolean')) {
        const fast = this.#scalar?.edit(action.path, action.payload, true);
        if (fast) return this.#events.scalarChange(this.#events.start(true), fast.result);
      }
      return this.#ensureTransactions().preview([action]);
    }
    return this.#ensureTransactions().preview(commands);
  }
  withPreview<T>(commands: readonly Action[], project: (view: PreviewView, change: ChangeSet) => SyncResult<T>): T {
    return this.#ensureTransactions().withPreview(commands, project);
  }
  batch<T>(callback: (send: (action: Action) => void) => SyncResult<T>): ChangeSet {
    return this.#ensureTransactions().batch(callback);
  }

  destroy() {
    this.assertWritable();
    if (this.#disposed) return;
    this.#disposed = true;
    this.#transactions?.close();
    this.#events.lifecycle.destroy();
    this.#events.plugins.destroy();
    this.#version = undefined;
    this.#schemaRevision++;
    this.#recordRevision++;
    this.#rows.clear();
    this.#rowIndex.clear();
    this.#compiled = false;
    this.#syncBlackboard({ ok: true, values: {}, errors: {}, decimals: [] }, true);
    this.#events.clear();
    if (this.#scalar) {
      this.#scalar.dispose();
      this.#scalar = undefined;
    }
    this.#functions?.dispose();
    this.#functions = undefined;
    this.#compact = undefined;
    this.#transactions = undefined;
    this.#disposed = true;
  }
}
