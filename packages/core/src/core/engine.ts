import { type AdapterCompileOptions } from '../adapter';
import { ATTACH_RESTORED_PLUGINS, CAPTURE_REGISTRY_ROLLBACK, RESTORE_OWNED_STATE } from '../adapter-internal';
import { CommandType, ErrorCode, TimeZone } from '../constants';
import { type DecimalOptions } from '../precision/big-decimal';
import { type AuthoringSchema, type SchemaTransformOptions } from '../schema';
import { isBuiltinEvaluator, matchDefinition } from './builtins';
import { inferContainers } from './container-presence';
import { EngineCommands } from './engine-commands';
import { EngineCompiler } from './engine-compiler';
import { EngineEvaluation } from './engine-evaluation';
import { EngineEvents } from './engine-events';
import {
  ENGINE_INTERNAL_HOST,
  type EngineInternalHost,
  type EngineWithInternalHost,
  safeLogError,
  safeLogWarn,
} from './engine-internal';
import { engineLimits, type EngineOptions } from './engine-options';
import { EngineSchema } from './engine-schema';
import { type EngineStateBackup, exportEngineState, type RuntimeCheckpoint } from './engine-state-io';
import { EngineTransactions } from './engine-transactions';
import { WtProtocolError } from './errors';
import {
  IWtEngine,
  WtSchema,
  ActionCommand,
  BatchCallback,
  ChangeSet,
  CollectionRowEntry,
  CompileOptions,
  ImportStateOptions,
  PreviewCallback,
  WtPlugin,
  WtPluginInput,
  EvalError,
  EngineValue,
  FunctionArity,
  FunctionName,
  FunctionCallback,
  WtFunctionRegistration,
  FunctionRegistrationOptions,
  IFunctionRegistryView,
  FieldExplanation,
  ExportedEngineState,
  EngineStateV2,
  ReadonlyBlackboard,
} from './model';
import { parseSnapshotRows } from './path';
import { FunctionRegistry, IFunctionRegistry } from './registry';
import { type SchemaAnalysis } from './schema-analyzer';
import {
  cloneSchema,
  cloneValueNode,
  createReadOnlyBlackboardView,
  validateRegisteredPatterns,
} from './schema-validator';
import { buildFieldExplanation } from './state-io';
import { cloneEvalError, cloneNode } from './transaction';
import { TransactionSession } from './transaction-session';
import { type CompiledField } from './visibility-runtime';

export type { CompiledField, EngineStateBackup };

export type { EngineOptions } from './engine-options';

export class WtEngine implements IWtEngine, EngineWithInternalHost {
  private readonly functionRegistry: IFunctionRegistry;
  private readonly functionRegistryView: IFunctionRegistryView;
  private compiling = false;
  readonly [ENGINE_INTERNAL_HOST]: EngineInternalHost;
  private compileRevision = 0;

  private readonly model: EngineSchema;
  private readonly tx: TransactionSession;
  private readonly events: EngineEvents;
  private readonly compiler: EngineCompiler;
  private readonly evaluation: EngineEvaluation;
  private readonly commands: EngineCommands;
  private readonly transactions: EngineTransactions;

  private get schema() {
    return this.model.schema;
  }

  private get compiled() {
    return this.model.compiled;
  }

  private get compiledFields() {
    return this.model.compiledFields;
  }

  private get dependencyGraph() {
    return this.model.dependencyGraph;
  }

  private get transactionCoordinator() {
    return this.tx.transactionCoordinator;
  }

  private get frameManager() {
    return this.tx.frameManager;
  }

  private get blackboard() {
    return this.tx.blackboard;
  }

  private get listeners() {
    return this.events.listeners;
  }

  constructor(options: EngineOptions = {}) {
    if (arguments.length > 1) {
      throw new TypeError('WtEngine accepts a single options object: new WtEngine(options?)');
    }
    const limits = engineLimits(options);
    this.functionRegistry = options.registry ?? FunctionRegistry.createWithBuiltins();
    this.functionRegistryView = Object.freeze({
      get: (name: string) => this.functionRegistry.get(name),
      isFrozen: () => this.functionRegistry.isFrozen(),
    });

    this.model = new EngineSchema(options, limits, () => this.evaluation.precision.clear(), this.functionRegistryView);
    this.tx = new TransactionSession(options, () => this.schema);
    this.events = new EngineEvents(
      options.logger ?? console,
      limits.depth,
      limits.derivationPasses,
      limits.maxDerivedCommands,
      () =>
        this.evaluation.createView(
          () => this.isCompiled(),
          (path) => this.isFieldVisible(path),
          (path) => this.explain(path),
        ),
      () => this.getSchema(),
      (command) => this.dispatch(command),
      () => this.tx.inPreview,
    );
    this.events.onQueuedDispatchError = options.onQueuedDispatchError;
    this.evaluation = new EngineEvaluation(
      this.model,
      this.tx,
      this.functionRegistry,
      this.events.lifecycleObservers,
      limits.hiddenResetPasses,
      options.timeZone ?? TimeZone.Utc,
    );
    this.compiler = new EngineCompiler(this.model, this.tx, this.evaluation, this.events.lifecycleObservers);
    this.commands = new EngineCommands(this.model, this.tx, this.compiler, this.evaluation, this.events);
    this.transactions = new EngineTransactions(
      this.model,
      this.tx,
      this.events,
      this.evaluation,
      this.compiler,
      (command) => this.commands.applyValidatedCommand(command),
    );
    this[ENGINE_INTERNAL_HOST] = {
      adapters: this.events.adapters,
      validationIndex: { shape: this.model.shape, rows: this.model.rowRegistry },
      isInPreview: () => this.tx.inPreview,
      isProjectingValidation: () =>
        this.tx.inPreview && this.tx.frameManager.currentFrame()?.projectingValidation === true,
      beginValidationProjection: () => this.transactions.beginValidationProjection(),
      toStructuredData: (project, options) => project(this.model, this.blackboard, this.isInTransaction(), options),
      importStructuredData: (ImportPlan, data, options) => {
        this.events.assertNotEmitting(ImportPlan.operation);
        this.transactions.assertWritable();
        this.model.assertCompiled();
        this.commands.assertCanImport();
        const plan = new ImportPlan(this.model, this.evaluation, data, options);
        return this.transactions.batch((send) => this.commands.runStructured(plan, send));
      },
      attachLifecycleObserver: (observer) => this.transactions.attachLifecycleObserver(observer),
      compileWithExtensions: (schema, options, installValidators) =>
        this.compileWithExtensions(schema, options, installValidators),
      parseExpression: (expression) => this.model.parser.parse(expression),
      evaluateFieldExpression: (path, ast, rawDependencies, valueOverride) => {
        this.evaluation.flushDirty();
        return this.evaluation.evaluateFieldExpression(path, ast, rawDependencies, valueOverride);
      },
      positionBindingsEnabled: () => this.model.positionBindings,
      getRawBlackboardNode: (path) => {
        if (this[ENGINE_INTERNAL_HOST].isProjectingValidation()) return this.evaluation.readRawNode(path);
        if (!this.isInTransaction()) return this.blackboard.get(path);
        this.evaluation.flushDirty(path);
        return this.evaluation.readRawNode(path);
      },
      getVisibilityError: (path) =>
        this[ENGINE_INTERNAL_HOST].isProjectingValidation()
          ? this.evaluation.resolveFieldVisibilityLive(path).error
          : this.model.visibilityStore.getError(path),
      getFailureCauses: (path, phase) => this.evaluation.getFailureCauses(path, phase),
      getVisibilityErrors: () => this.model.visibilityStore.getErrors(),
      getReadonlySchema: () => this.schema,
      lookupField: (path) => {
        if (!path || !this.compiled || this.isInTransaction() || this.tx.inPreview) {
          return undefined;
        }
        if (!Object.hasOwn(this.schema, path)) return undefined;
        const field = this.schema[path];
        if (!field) return undefined;
        const hasBracket = path.includes('[');
        const rawAncestors = hasBracket ? parseSnapshotRows(path) : undefined;
        if (hasBracket && rawAncestors === undefined) return undefined;
        const ancestors: Array<{ collectionPath: string; index: number; key: string }> = [];
        if (rawAncestors) {
          for (const segment of rawAncestors) {
            const key = this.model.rowRegistry.getRowKey(segment.collectionPath, segment.index);
            if (key === undefined) return undefined;
            ancestors.push({
              collectionPath: segment.collectionPath,
              index: segment.index,
              key,
            });
          }
        }
        return {
          path,
          isGroup: field.group === true,
          isCollection: field.collection !== undefined,
          isComputed: field.rule !== undefined,
          visible: this.isFieldVisible(path),
          ancestors,
        };
      },
      captureRuntimeSchema: () =>
        this.isInTransaction()
          ? cloneSchema(this.model.committedStructure(this.tx.frameManager.activeFrames).schema)
          : this.getSchema(),
      replayHistoryCommands: (commands) => this.transactions.replay(commands),
      restoreHistoryCheckpoint: (state, schema, options, sourceRows) =>
        this.restoreState(state, options, { schema, sourceRows }),
      getCompileRevision: () => this.compileRevision,
      getLogger: () => this.events.logger,
    };
  }

  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void {
    this.transactions.assertWritable();
    if (this.compiling) {
      throw new WtProtocolError(
        ErrorCode.RegistryFrozen,
        `Cannot register function "${name}": registry cannot be modified during compile().`,
      );
    }
    this.functionRegistry.registerFunction(name, arity, evaluate, options);
  }

  compile(schemaInput: WtSchema | AuthoringSchema, options?: CompileOptions & SchemaTransformOptions): void {
    const { schema, schemaVersion, analysis } = this.prepareSchema(schemaInput, options);
    this.compileSchema(schema, schemaVersion, analysis);
  }

  private compileWithExtensions(
    schemaInput: WtSchema,
    options: AdapterCompileOptions,
    installValidators: () => void,
  ): void {
    const { schema, schemaVersion, analysis } = this.prepareSchema(schemaInput, options);
    // Adapter callbacks have not been installed yet. Check direct aliases
    // before invoking any plugin factory, including those in dormant rows.
    const aliases = options.functions?.filter((fn) => isBuiltinEvaluator(FunctionName.Match, fn.evaluate));
    if (aliases?.length) {
      const names = new Set(aliases.map((fn) => fn.name));
      validateRegisteredPatterns(analysis, {
        get: (name) => (names.has(name) ? matchDefinition : undefined),
      });
    }
    this.events.withPlugins(options.plugins ?? [], () => {
      this.compileSchema(schema, schemaVersion, analysis, options.functions, installValidators);
    });
  }

  private prepareSchema(
    schemaInput: WtSchema | AuthoringSchema,
    options?: CompileOptions & SchemaTransformOptions,
  ): { schema: WtSchema; schemaVersion: string | undefined; analysis: SchemaAnalysis } {
    this.transactions.assertWritable();
    this.events.assertNotEmitting('compile');
    if (this.isInTransaction()) {
      throw new WtProtocolError(ErrorCode.RecompileInsideBatch, 'Cannot call compile() while inside an active batch.');
    }

    return this.model.prepareSchema(schemaInput, options);
  }

  private compileSchema(
    nextSchema: WtSchema,
    nextSchemaVersion: string | undefined,
    analysis: SchemaAnalysis,
    functions?: readonly WtFunctionRegistration[],
    installValidators?: () => void,
  ): void {
    const priorState = this.compiled
      ? {
          containers: new Set(this.model.containers.export()),
          backup: this.model.createStateBackup(),
          blackboardSnapshot: this.blackboard.snapshot(),
          committedVisibility: this.model.visibilityStore.exportCommitted(),
          positionBindings: this.model.positionBindings,
          schemaVersion: this.model.schemaVersion,
          schemaRevision: this.model.schemaRevision,
          hasDecimalEvaluator: this.evaluation.hasDecimalEvaluator,
          failureCauses: this.evaluation.exportFailureCauses(),
        }
      : null;

    const restoreSnapshots = this.model.rowRegistry.resetSnapshots();
    let undoFunctions: (() => void) | undefined;
    const cacheMark = this.tx.patterns.begin();
    this.compiling = true;
    try {
      this.model.compiled = false;
      this.clearState();
      this.model.positionBindings = analysis.positionBindings;
      this.model.schemaVersion = nextSchemaVersion;
      this.model.schema = nextSchema;
      this.model.bumpSchemaRevision();

      this.compiler.compileSchemaFields(true, analysis);
      this.model.rowRegistry.reconcileAll(this.schema);
      this.model.assertCompiledCollectionLimits();
      if (this.model.positionBindings) this.model.positions.rebuild();
      // Let the configured registry apply its own lookup rules during initial evaluation.
      if (functions?.length) {
        undoFunctions = this.functionRegistry.captureRegistrationRollback?.();
        for (const fn of functions) {
          this.functionRegistry.registerFunction(
            fn.name,
            fn.arity,
            fn.evaluate,
            fn.pure === undefined ? undefined : { pure: fn.pure },
          );
        }
        // Custom registries may normalize names or substitute definitions.
        if (this.model.hasCustomRegistry) validateRegisteredPatterns(analysis, this.functionRegistryView);
      }
      this.compiler.initializeComputedValues();
      this.model.compiled = true;
      this.evaluation.applyCompileHiddenResets();
      this.model.containers.replace(
        inferContainers(
          this.schema,
          (path) => this.blackboard.get(path) !== undefined,
          this.model.rowRegistry.getTrackedCollections().keys(),
        ),
      );
      this.model.visibilityStore.initializeCommitted(this.compiledFields, (path) =>
        this.evaluation.resolveFieldVisibilityLive(path),
      );
      if (!this.functionRegistry.isFrozen()) {
        this.functionRegistry.freeze();
      }
      // Replacing a schema cannot displace the previous committed FIFO during compilation.
      this.tx.patterns.end(cacheMark, priorState === null);
    } catch (error) {
      this.tx.patterns.end(cacheMark, false);
      try {
        undoFunctions?.();
      } catch (rollbackError) {
        safeLogError(this.events.logger, 'Function registry rollback error:', rollbackError);
      }
      this.clearState();
      if (priorState) {
        this.model.positionBindings = priorState.positionBindings;
        this.model.containers.replace(priorState.containers);
        this.model.restore(priorState.backup);
        restoreSnapshots();
        for (const [path, node] of Object.entries(priorState.blackboardSnapshot)) {
          this.blackboard.set(path, cloneNode(node));
        }
        this.model.visibilityStore.restoreCommitted(priorState.committedVisibility);
        this.model.schemaVersion = priorState.schemaVersion;
        this.model.schemaRevision = priorState.schemaRevision;
        this.evaluation.precision.clear();
        if (priorState.hasDecimalEvaluator) {
          this.evaluation.ensureDecimalEvaluator();
        }
        this.evaluation.restoreFailureCauses(priorState.failureCauses);
        this.model.compiled = true;
      } else {
        this.model.schema = {};
        this.model.schemaVersion = undefined;
        this.model.compiled = false;
      }
      throw error;
    } finally {
      this.compiling = false;
    }

    installValidators?.();
    this.compileRevision += 1;
    this.events.compiled(this.schema);
  }

  isEmitting(): boolean {
    return this.events.emitting;
  }

  /** During commit notifications, queues the command and returns an empty ChangeSet. */
  dispatch(command: ActionCommand): ChangeSet {
    this.model.assertCompiled();
    if (this.events.emitting) {
      this.events.enqueue(command);
      return this.tx.emptyChangeSet();
    }
    return this.execute([command]);
  }

  batch<Result>(fn: BatchCallback<Result>): ChangeSet {
    return this.transactions.batch(fn);
  }

  execute(commands: ActionCommand[]): ChangeSet {
    return this.transactions.execute(commands);
  }

  preview(commands: ActionCommand[]): ChangeSet {
    return this.transactions.preview(commands);
  }

  withPreview<Result>(commands: ActionCommand[], project: PreviewCallback<Result>): Result {
    if (typeof project !== 'function') {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'withPreview() requires a callback.');
    }
    return this.transactions.preview<Result>(commands, project);
  }

  subscribe(listener: (cs: ChangeSet) => void): () => void {
    this.transactions.assertWritable();
    this.listeners.add(listener);
    return () => {
      this.transactions.assertWritable();
      return this.listeners.delete(listener);
    };
  }

  subscribeToCompiles(listener: () => void): () => void {
    this.transactions.assertWritable();
    const unsubscribe = this.events.subscribeToCompiles(listener);
    return () => {
      this.transactions.assertWritable();
      return unsubscribe();
    };
  }

  registerPlugin(plugin: WtPlugin): void {
    this.transactions.assertWritable();
    if (this.compiled) {
      safeLogWarn(this.events.logger, 'Registering plugin after compile() may miss initial state');
    }
    this.events.initializePlugin(plugin);
  }

  [CAPTURE_REGISTRY_ROLLBACK](): (() => void) | undefined {
    return this.functionRegistry.captureRegistrationRollback?.();
  }

  [ATTACH_RESTORED_PLUGINS](plugins: readonly WtPluginInput[]): void {
    this.transactions.assertWritable();
    this.events.assertNotEmitting('attachRestoredPlugins');
    this.events.withPlugins(plugins, (first) => {
      if (this.compiled) this.events.notifyCompiledPlugins(first, this.events.destroyGeneration);
    });
  }

  destroy(): void {
    this.transactions.assertWritable();
    this.tx.cancel();
    this.events.destroy();
    this.tx.patterns.clear();
    this.model.rowRegistry.resetSnapshots();
    this.model.compiled = false;
    this.model.schema = {};
    this.model.bumpSchemaRevision();
    this.model.schemaVersion = undefined;
    this.clearState();
  }

  private clearState(): void {
    for (const path of Object.keys(this.blackboard.snapshot())) {
      this.blackboard.delete(path);
    }
    this.evaluation.clearDecimalEvaluator();
    this.evaluation.clearFailureCauses();
    this.frameManager.clearAll();
    this.model.clearIndexes();
  }

  /** Whether writes to this input use canonical decimal strings. */
  isDecimalInput(path: string): boolean {
    return this.model.isDecimalInput(path);
  }

  /** Whether the current committed value at this path is a canonical Decimal result. */
  isDecimalResult(path: string): boolean {
    const node = this.blackboard.get(path);
    return node?.kind === 'value' && node.decimal === true;
  }

  /** Effective exact decimal runtime options. */
  getDecimalOptions(): DecimalOptions {
    return this.evaluation.getDecimalOptions();
  }

  isFieldVisible(path: string): boolean {
    this.model.assertCompiled();
    const field = Object.hasOwn(this.schema, path) ? this.schema[path] : undefined;
    const compiled = this.compiledFields.get(path);
    if (!field?.visibility?.rule || !compiled?.visibilityAST?.ok) {
      return !field?.visibility?.rule;
    }
    if (!this.transactionCoordinator.isActive()) {
      const cached = this.model.visibilityStore.getCommitted(path);
      if (cached !== undefined) return cached;
    }
    this.evaluation.flushDirty(path);
    return this.evaluation.evaluateFieldVisibilityLive(path);
  }

  evaluateVisibility(): Record<string, boolean> {
    this.model.assertCompiled();
    this.evaluation.flushDirty();
    const inTransaction = this.transactionCoordinator.isActive();
    const result: Record<string, boolean> = {};
    for (const [path, field] of Object.entries(this.schema)) {
      const compiled = this.compiledFields.get(path);
      if (!field.visibility?.rule || !compiled?.visibilityAST?.ok) {
        result[path] = !field.visibility?.rule;
        continue;
      }
      if (!inTransaction) {
        const cached = this.model.visibilityStore.getCommitted(path);
        if (cached !== undefined) {
          result[path] = cached;
          continue;
        }
      }
      result[path] = this.evaluation.evaluateFieldVisibilityLive(path);
    }
    return result;
  }

  explain(path: string): FieldExplanation {
    this.model.assertCompiled();
    this.evaluation.flushDirty(path);
    const compiled = this.compiledFields.get(path);
    const field = Object.hasOwn(this.schema, path) ? this.schema[path] : undefined;
    const node = this.transactionCoordinator.isActive() ? this.evaluation.readRawNode(path) : this.blackboard.get(path);
    return buildFieldExplanation({
      path,
      field,
      dependencies: compiled?.dependencies ?? [],
      dependents: this.dependencyGraph.getDependents(path),
      node,
      visible: this.isFieldVisible(path),
    });
  }

  exportState(): EngineStateV2 {
    const frames = this.tx.frameManager.activeFrames;
    const { schema, rowRegistry } = this.model.committedStructure(frames);
    return exportEngineState(this, schema, rowRegistry, this.model.containers.export(frames));
  }

  importState(state: ExportedEngineState, options?: ImportStateOptions): ChangeSet {
    return this.restoreState(state, options);
  }

  [RESTORE_OWNED_STATE](state: ExportedEngineState): void {
    this.restoreState(state, { applyDefaults: false }, { schema: this.schema });
  }

  private restoreState(
    state: ExportedEngineState,
    options?: ImportStateOptions,
    checkpoint?: RuntimeCheckpoint,
  ): ChangeSet {
    this.transactions.assertWritable();
    this.events.assertNotEmitting('importState');
    return this.commands.restoreState(this, state, options, checkpoint);
  }

  appendItem(collectionPath: string, overrides: Record<string, EngineValue> = {}): ChangeSet {
    this.model.assertCompiled();
    return this.execute([{ type: CommandType.AppendItem, path: collectionPath, payload: overrides }]);
  }

  /** Reorder a key without changing any concrete index or numeric wildcard. */
  moveItemByKey(collectionPath: string, rowKey: string, toPosition: number): ChangeSet {
    this.events.assertNotEmitting('moveItemByKey');
    return this.execute([{ type: CommandType.MoveItem, path: collectionPath, rowKey, toPosition }]);
  }

  getPresentationRows(collectionPath: string): readonly CollectionRowEntry[] {
    this.model.assertCompiled();
    return this.model.getPresentationRows(collectionPath);
  }

  removeItem(collectionPath: string, index: number): ChangeSet {
    this.model.assertCompiled();
    return this.execute([{ type: CommandType.RemoveItem, path: collectionPath, index }]);
  }

  /** Removes a collection row by its stable transactional row key (no-op if already deleted). */
  removeItemByKey(collectionPath: string, rowKey: string): ChangeSet {
    this.transactions.assertWritable();
    this.events.assertNotEmitting('removeItemByKey');
    this.model.assertCompiled();
    const concreteIndex = this.model.rowRegistry.getConcreteIndex(collectionPath, rowKey);
    if (concreteIndex === undefined) {
      return this.tx.emptyChangeSet();
    }
    return this.removeItem(collectionPath, concreteIndex);
  }

  /** Committed visibility diagnostic, detached from the engine's cached state. */
  getVisibilityError(path: string): Readonly<EvalError> | undefined {
    const error = this.model.visibilityStore.getError(path);
    return error ? cloneEvalError(error) : undefined;
  }

  getBlackboard(): ReadonlyBlackboard {
    return createReadOnlyBlackboardView(this.blackboard, cloneValueNode);
  }

  getCollectionLimits(): {
    readonly maxCollectionRows: number;
    readonly maxTotalCollectionRows: number;
    readonly maxCollectionIndex: number;
  } {
    return this.model.getCollectionLimits();
  }

  getSchema(): WtSchema {
    return cloneSchema(this.schema);
  }

  /** Advanced wrapper support for detached history. Counts successful compilations on this engine. */
  getCompileRevision(): number {
    return this.compileRevision;
  }

  /** Monotonically increasing counter bumped whenever compiled schema entries change. */
  getSchemaRevision(): number {
    return this.model.schemaRevision;
  }

  /** Check whether the current schema defines a calculation at this path. */
  isComputedField(path: string): boolean {
    return this.compiled && this.compiledFields.get(path)?.field.rule !== undefined;
  }

  getSchemaVersion(): string | undefined {
    return this.model.schemaVersion;
  }

  /** Replace runtime callbacks while keeping the compiled schema and values. */
  updateRuntimeCallbacks(
    options?: Pick<EngineOptions, 'clock' | 'idGenerator' | 'onTrace' | 'onQueuedDispatchError' | 'logger'>,
  ): void {
    this.transactions.assertWritable();
    this.tx.updateRuntimeCallbacks(options);
    this.events.onQueuedDispatchError = options?.onQueuedDispatchError;
    if (options?.logger !== undefined) this.events.logger = options.logger;
  }

  getFunctionRegistry(): IFunctionRegistryView {
    return this.functionRegistryView;
  }

  isCompiled(): boolean {
    return this.compiled;
  }

  /** True while a transaction is open. Undo and redo are rejected during that window. */
  isInTransaction(): boolean {
    return this.transactionCoordinator.isActive();
  }

  /**
   * Stable row identity for a collection path. Keys survive removals of other rows and map directly to their sparse
   * concrete engine indices across rollback, undo, redo, and importState.
   */
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[] {
    return this.model.rowRegistry.getRows(collectionPath);
  }

  /** Returns the stable row key assigned to a concrete engine index, or undefined if absent. */
  getCollectionRowKey(collectionPath: string, index: number): string | undefined {
    return this.model.rowRegistry.getRowKey(collectionPath, index);
  }

  /** Builds a sparse-index-safe field path for a row key, or '' when the key was deleted. */
  resolveCollectionPath(collectionPath: string, rowKey: string, fieldName: string): string {
    return this.model.rowRegistry.resolvePath(collectionPath, rowKey, fieldName);
  }

  /** Exported row identity for persistence and history snapshots. */
  exportCollectionRows(): Record<string, readonly CollectionRowEntry[]> {
    return this.model.committedStructure(this.tx.frameManager.activeFrames).rowRegistry.exportRows();
  }
}
