import type { AdapterCompileOptions } from '../adapter';
import { ATTACH_RESTORED_PLUGINS, RESTORE_OWNED_STATE } from '../adapter-internal';
import {
  CommandType,
  EngineLimit,
  EvalPhase,
  ErrorCode,
  FieldMetadataKey,
  TimeZone,
} from '../constants';
import { DependencyGraph, INDEXED_DEPENDENCIES } from '../graph/dependency-graph';
import { Evaluator } from '../parser/evaluator';
import { Parser } from '../parser/parser';
import { PrecisionPolicy } from '../precision';
import { DecimalArithmetic, type DecimalOptions } from '../precision/big-decimal';
import {
  isDecimalInput,
  normalizeDecimalDefaults,
  normalizeDecimalInput,
} from '../precision/decimal-input';
import {
  type AuthoringSchema,
  type SchemaTransformOptions,
  SchemaTransform,
  isAuthoringSchema,
} from '../schema';
import { InMemoryBlackboard } from './blackboard';
import { CollectionRowRegistry } from './collection-runtime';
import {
  type EngineCompilerRuntime,
  applyStructuralUndoOp,
  compileField,
  handleAppendItem,
  handleRemoveItem,
  initializeComputedValues,
  initializePrecision,
  rebindAfterFieldDeclaration,
  rebindFieldDependencies,
  recompileField,
} from './engine-compiler';
import {
  type ActiveTransactionTrace,
  type EngineEvaluationRuntime,
  applyCompileHiddenResets,
  applyHiddenResets,
  captureIndexedPrecision,
  createVisibilityEvaluatorResolver,
  enrichEvalError,
  evaluateFieldExpression,
  resolveFieldVisibilityLive,
  invalidateTxVisibilityCacheFor,
  isEffectiveDecimalPath,
  readRawNode,
  recomputeCollectionDependents,
  recomputeDependents,
  recomputeField,
  resolveFieldPrecision,
  resolveWildcardTemplateField,
  runRecomputePlan,
} from './engine-evaluation';
import {
  ENGINE_INTERNAL_HOST,
  type EngineInternalHost,
  type EngineLifecycleObserver,
  type EngineWithInternalHost,
  safeLogError,
  safeLogWarn,
} from './engine-internal';
import {
  type EngineStateBackup,
  createEngineStateBackup,
  exportEngineState,
  importEngineState,
  restoreEngineStateBackup,
} from './engine-state-io';
import { WtProtocolError } from './errors';
import {
  IWtEngine,
  IExecutionEngine,
  WtSchema,
  WtField,
  ActionCommand,
  BatchCallback,
  ChangeSet,
  CollectionRowEntry,
  CompileOptions,
  ImportStateOptions,
  WtPlugin,
  WtPluginInput,
  ReadonlyEngineView,
  ValueNode,
  EvalRuntimeContext,
  EvalError,
  EvaluationTraceEvent,
  EngineLogger,
  EngineValue,
  SetValueCommand,
  DeleteCommand,
  ResetCommand,
  PatchMetadataCommand,
  AppendItemCommand,
  RemoveItemCommand,
  FunctionArity,
  FunctionCallback,
  WtFunctionRegistration,
  FunctionRegistrationOptions,
  IFunctionRegistryView,
  FieldExplanation,
  ExportedEngineState,
  IBlackboard,
  PrecisionMode,
  ReadonlyBlackboard,
} from './model';
import { innermostRowOwner, normalizeToWildcard, rowSegments, ROW_WILDCARD } from './path';
import { FunctionRegistry, IFunctionRegistry } from './registry';
import { createEvalRuntimeContext } from './runtime-clock';
import type { SchemaAnalysis } from './schema-analyzer';
import {
  cloneField,
  cloneSchema,
  cloneValueNode,
  createReadOnlyBlackboardView,
  validateCommand,
  validateSchemaDefinition,
} from './schema-validator';
import { buildFieldExplanation } from './state-io';
import {
  TransactionCoordinator,
  TransactionFrameManager,
  emptyChangeSet,
  withVisibilityChanges,
  setOwnProperty,
  type TransactionFrameSavepoint,
  cloneValue,
  cloneEvalError,
  cloneNode,
  nodeEquals,
  valuesEqual,
} from './transaction';
import {
  type CompiledField,
  VisibilityStateStore,
  type VisibilityEvaluatorResolver,
} from './visibility-runtime';

export type { CompiledField, EngineStateBackup };

function assertSynchronousBatch(result: unknown): void {
  if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return;
  // Read once, including for foreign thenables with an accessor.
  const then: unknown = Reflect.get(result, 'then');
  if (typeof then !== 'function') return;
  // Observe a rejected continuation even though the transaction itself fails synchronously.
  void new Promise<unknown>((resolve, reject) => {
    Reflect.apply(then, result, [resolve, reject]);
  }).catch(() => {});
  throw new WtProtocolError(ErrorCode.InvalidCommand, 'batch() requires a synchronous callback.');
}

export interface EngineOptions {
  readonly blackboard?: IBlackboard;
  readonly registry?: IFunctionRegistry;
  readonly maxReentrantQueueDepth?: number;
  readonly maxDerivationPasses?: number;
  readonly maxHiddenResetPasses?: number;
  readonly maxCollectionRows?: number;
  readonly maxTotalCollectionRows?: number;
  readonly maxCollectionIndex?: number;
  readonly maxDerivedCommands?: number;
  readonly defaultPrecision?: PrecisionMode;
  readonly decimal?: DecimalOptions;
  readonly clock?: () => number;
  readonly timeZone?: string;
  readonly idGenerator?: () => string;
  readonly onTrace?: (event: EvaluationTraceEvent) => void;
  readonly logger?: EngineLogger;
}

export class WtEngine implements IWtEngine, IExecutionEngine, EngineWithInternalHost {
  private blackboard: IBlackboard;
  private transactionCoordinator: TransactionCoordinator;
  private functionRegistry: IFunctionRegistry;
  private readonly functionRegistryView: IFunctionRegistryView;
  private schema: WtSchema = {};
  private schemaVersion: string | undefined = undefined;
  private compiled = false;
  private compiling = false;
  private listeners: Set<(cs: ChangeSet) => void> = new Set();
  private compileListeners: Set<() => void> = new Set();
  private readonly lifecycleObservers: Set<EngineLifecycleObserver> = new Set();
  readonly [ENGINE_INTERNAL_HOST]: EngineInternalHost;
  private plugins: WtPlugin[] = [];
  private readonlyView: ReadonlyEngineView | null = null;

  private parser: Parser;
  private evaluator: Evaluator;
  private dependencyGraph: DependencyGraph;
  private compiledFields: Map<string, CompiledField> = new Map();
  private decimalEvaluator: Evaluator | null = null;

  private wildcardConcretePaths = new Map<string, Set<string>>();
  private readonly effectiveDecimalCache = new Map<string, boolean>();
  private overriddenWildcardPaths = new Set<string>();
  private readonly visibilityStore = new VisibilityStateStore();
  private readonly rowRegistry = new CollectionRowRegistry();
  private readonly frameManager = new TransactionFrameManager();
  private emitting = false;
  private inPreview = false;
  private schemaRevision = 0;
  private compileRevision = 0;
  private destroyGeneration = 0;
  private readonly queuedCommands: ActionCommand[] = [];
  private drainingQueue = false;
  private queuedDispatchCount = 0;
  private readonly maxQueuedDispatchDepth: number;
  private readonly maxDerivationPasses: number;
  private readonly maxHiddenResetPasses: number;
  private readonly maxCollectionRows: number;
  private readonly maxTotalCollectionRows: number;
  private readonly maxCollectionIndex: number;
  private readonly maxDerivedCommands: number;
  private txDerivedCommandCount = 0;
  private readonly defaultPrecision: PrecisionMode | undefined;
  private readonly decimalArithmetic: DecimalArithmetic;
  private clock: EngineOptions['clock'];
  private readonly clockFn = () => this.clock?.() ?? Date.now();
  private idGeneratorFn: EngineOptions['idGenerator'];
  private onTraceFn: EngineOptions['onTrace'];
  private readonly logger: EngineLogger;
  private activeTrace: ActiveTransactionTrace | null = null;
  private readonly evalRuntime: EvalRuntimeContext;
  private readonly evaluationRuntime: EngineEvaluationRuntime;
  private readonly compilerRuntime: EngineCompilerRuntime;
  private readonly resolveVisibilityEvaluator: VisibilityEvaluatorResolver;
  private readonly precisionContext = {
    policy: new PrecisionPolicy(true),
    ownerPath: undefined as string | undefined,
    getPrecision: (path: string) => {
      const owner = this.precisionContext.ownerPath;
      const itemMatch = owner && innermostRowOwner(owner);
      if (owner && itemMatch) {
        const local = this.compiledFields.get(`${owner.slice(0, itemMatch.end)}.${path}`);
        if (local) return this.resolveFieldPrecision(local.field);
      }
      const direct = this.compiledFields.get(path);
      if (direct) return this.resolveFieldPrecision(direct.field);
      return undefined;
    },
  };

  constructor(options: EngineOptions = {}) {
    if (arguments.length > 1) {
      throw new TypeError('WtEngine accepts a single options object: new WtEngine(options?)');
    }
    const depth = options.maxReentrantQueueDepth ?? EngineLimit.MaxReentrantQueueDepth;
    if (!Number.isInteger(depth) || depth < 1) {
      throw new RangeError('maxReentrantQueueDepth must be a positive integer');
    }
    this.maxQueuedDispatchDepth = depth;
    const derivationPasses = options.maxDerivationPasses ?? EngineLimit.MaxDerivationPasses;
    const hiddenResetPasses = options.maxHiddenResetPasses ?? EngineLimit.MaxHiddenResetPasses;
    const maxCollectionRows = options.maxCollectionRows ?? EngineLimit.MaxCollectionRows;
    const maxTotalCollectionRows =
      options.maxTotalCollectionRows ?? EngineLimit.MaxTotalCollectionRows;
    const maxCollectionIndex = options.maxCollectionIndex ?? EngineLimit.MaxCollectionIndex;
    const maxDerivedCommands = options.maxDerivedCommands ?? EngineLimit.MaxDerivedCommands;
    for (const [name, value] of [
      ['maxDerivationPasses', derivationPasses],
      ['maxHiddenResetPasses', hiddenResetPasses],
      ['maxCollectionRows', maxCollectionRows],
      ['maxTotalCollectionRows', maxTotalCollectionRows],
      ['maxCollectionIndex', maxCollectionIndex],
      ['maxDerivedCommands', maxDerivedCommands],
    ] as const) {
      if (!Number.isInteger(value) || value < 1) {
        throw new RangeError(`${name} must be a positive integer`);
      }
    }
    this.maxDerivationPasses = derivationPasses;
    this.maxHiddenResetPasses = hiddenResetPasses;
    this.maxCollectionRows = maxCollectionRows;
    this.maxTotalCollectionRows = maxTotalCollectionRows;
    this.maxCollectionIndex = maxCollectionIndex;
    this.maxDerivedCommands = maxDerivedCommands;
    this.defaultPrecision = options.defaultPrecision;
    this.decimalArithmetic = new DecimalArithmetic(options.decimal);
    this.clock = options.clock;
    this.idGeneratorFn = options.idGenerator;
    this.onTraceFn = options.onTrace;
    this.logger = options.logger ?? console;
    this.evalRuntime = createEvalRuntimeContext({
      clock: this.clockFn,
      timeZone: options.timeZone ?? TimeZone.Utc,
    });
    this.blackboard = options.blackboard ?? new InMemoryBlackboard();
    this.functionRegistry = options.registry ?? FunctionRegistry.createWithBuiltins();
    this.functionRegistryView = Object.freeze({
      get: (name: string) => this.functionRegistry.get(name),
      isFrozen: () => this.functionRegistry.isFrozen(),
    });
    this.transactionCoordinator = new TransactionCoordinator(
      this.blackboard,
      () => this.generateTransactionId(),
      this.clockFn,
    );
    this.parser = new Parser();
    this.evaluator = new Evaluator(this.functionRegistry, this.precisionContext, this.evalRuntime);
    this.dependencyGraph = new DependencyGraph();
    this.transactionCoordinator.setSchemaProvider(() => this.schema);
    this.evaluationRuntime = {
      getSchema: () => this.schema,
      getCompiledFields: () => this.compiledFields,
      getDependencyGraph: () => this.dependencyGraph,
      blackboard: this.blackboard,
      visibilityStore: this.visibilityStore,
      frameManager: this.frameManager,
      transactionCoordinator: this.transactionCoordinator,
      getWildcardConcretePaths: () => this.wildcardConcretePaths,
      effectiveDecimalCache: this.effectiveDecimalCache,
      hasWildcardPrecisionOverride: (normalizedPath) =>
        this.overriddenWildcardPaths.has(normalizedPath),
      evaluator: this.evaluator,
      parseExpression: (expression) => this.parser.parse(expression),
      decimalArithmetic: this.decimalArithmetic,
      getDecimalEvaluator: () => this.decimalEvaluator,
      precisionContext: this.precisionContext,
      defaultPrecision: this.defaultPrecision,
      getActiveTrace: () => this.activeTrace,
      maxHiddenResetPasses: this.maxHiddenResetPasses,
      getRowKey: (collectionPath, index) => this.getCollectionRowKey(collectionPath, index),
      getRowKeys: (pattern) => this.rowRegistry.getRowKeys(pattern),
      stagePendingValue: (path, node) => this.stagePendingValue(path, node),
    };
    this.resolveVisibilityEvaluator = createVisibilityEvaluatorResolver(this.evaluationRuntime);
    this.compilerRuntime = {
      getSchema: () => this.schema,
      isCompiled: () => this.compiled,
      isInPreview: () => this.inPreview,
      getCompiledFields: () => this.compiledFields,
      getDependencyGraph: () => this.dependencyGraph,
      getWildcardConcretePaths: () => this.wildcardConcretePaths,
      parser: this.parser,
      blackboard: this.blackboard,
      transactionCoordinator: this.transactionCoordinator,
      visibilityStore: this.visibilityStore,
      rowRegistry: this.rowRegistry,
      frameManager: this.frameManager,
      lifecycleObservers: this.lifecycleObservers,
      defaultPrecision: this.defaultPrecision,
      decimalArithmetic: this.decimalArithmetic,
      maxCollectionRows: this.maxCollectionRows,
      maxTotalCollectionRows: this.maxTotalCollectionRows,
      maxCollectionIndex: this.maxCollectionIndex,
      stagePendingValue: (path, node) => this.stagePendingValue(path, node),
      stagePendingDeletion: (path) => this.stagePendingDeletion(path),
      recomputeField: (path) =>
        recomputeField(this.evaluationRuntime, path, this.resolveVisibilityEvaluator),
      ensureDecimalEvaluator: () => this.ensureDecimalEvaluator(),
      clearDecimalEvaluator: () => {
        this.decimalEvaluator = null;
      },
      restoreStateBackup: (backup) => this.restoreStateBackup(backup),
      bumpSchemaRevision: () => {
        this.bumpSchemaRevision();
      },
      markWildcardPrecisionOverride: (normalizedPath) => {
        this.overriddenWildcardPaths.add(normalizedPath);
      },
    };
    this[ENGINE_INTERNAL_HOST] = {
      isInPreview: () => this.inPreview,
      attachLifecycleObserver: (observer) => {
        this.lifecycleObservers.add(observer);
        return () => {
          this.lifecycleObservers.delete(observer);
        };
      },
      compileWithExtensions: (schema, options, installValidators) =>
        this.compileWithExtensions(schema, options, installValidators),
      parseExpression: (expression) => this.parser.parse(expression),
      evaluateFieldExpression: (path, ast, rawDependencies, valueOverride) =>
        evaluateFieldExpression(
          this.evaluationRuntime,
          path,
          ast,
          rawDependencies,
          this.resolveVisibilityEvaluator,
          valueOverride,
        ),
      getRawBlackboardNode: (path) => this.blackboard.get(path),
      getVisibilityError: (path) => this.visibilityStore.getError(path),
      getVisibilityErrors: () => this.visibilityStore.getErrors(),
      getReadonlySchema: () => this.schema,
      captureRuntimeSchema: () => this.getSchema(),
      restoreHistoryCheckpoint: (state, schema, options) =>
        this.restoreState(state, options, { schema }),
      getCompileRevision: () => this.compileRevision,
      getLogger: () => this.logger,
    };
  }

  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void {
    if (this.compiling) {
      throw new WtProtocolError(
        ErrorCode.RegistryFrozen,
        `Cannot register function "${name}": registry cannot be modified during compile().`,
      );
    }
    this.functionRegistry.registerFunction(name, arity, evaluate, options);
  }

  compile(
    schemaInput: WtSchema | AuthoringSchema,
    options?: CompileOptions & SchemaTransformOptions,
  ): void {
    const { schema, schemaVersion, analysis } = this.prepareSchema(schemaInput, options);
    this.compileSchema(schema, schemaVersion, analysis);
  }

  private compileWithExtensions(
    schemaInput: WtSchema,
    options: AdapterCompileOptions,
    installValidators: () => void,
  ): void {
    const { schema, schemaVersion, analysis } = this.prepareSchema(schemaInput, options);
    this.withPlugins(options.plugins ?? [], () => {
      this.compileSchema(schema, schemaVersion, analysis, options.functions, installValidators);
    });
  }

  private withPlugins(plugins: readonly WtPluginInput[], run: (first: number) => void): void {
    const pluginCount = this.plugins.length;
    try {
      for (const entry of plugins) {
        this.initializePlugin(typeof entry === 'function' ? entry() : entry);
      }
      run(pluginCount);
    } catch (error) {
      this.destroyPlugins(this.plugins.splice(pluginCount));
      throw error;
    }
  }

  private prepareSchema(
    schemaInput: WtSchema | AuthoringSchema,
    options?: CompileOptions & SchemaTransformOptions,
  ): { schema: WtSchema; schemaVersion: string | undefined; analysis: SchemaAnalysis } {
    this.assertNotEmitting('compile');
    if (this.isInTransaction()) {
      throw new WtProtocolError(
        ErrorCode.RecompileInsideBatch,
        'Cannot call compile() while inside an active batch.',
      );
    }

    // Validate candidate schema before mutating prior engine state so failed compiles are atomic.
    let schema: WtSchema;
    let nextSchemaVersion: string | undefined;
    if (isAuthoringSchema(schemaInput)) {
      const tx = new SchemaTransform(options);
      const res = tx.transform(schemaInput);
      schema = res.coreSchema;
      nextSchemaVersion = options?.schemaVersion ?? res.schemaVersion;
    } else {
      schema = schemaInput;
      nextSchemaVersion = options?.schemaVersion;
    }
    const analysis = validateSchemaDefinition(
      schema,
      this.parser,
      options?.allowUnresolvedDependencies === true,
    );
    const nextSchema = cloneSchema(schema);
    normalizeDecimalDefaults(nextSchema, this.defaultPrecision, this.decimalArithmetic);
    return { schema: nextSchema, schemaVersion: nextSchemaVersion, analysis };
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
          backup: this.createStateBackup(),
          blackboardSnapshot: this.blackboard.snapshot(),
          committedVisibility: this.visibilityStore.exportCommitted(),
          schemaVersion: this.schemaVersion,
          schemaRevision: this.schemaRevision,
          hasDecimalEvaluator: this.decimalEvaluator !== null,
          overriddenWildcardPaths: new Set(this.overriddenWildcardPaths),
        }
      : null;

    let undoFunctions: (() => void) | undefined;
    this.compiling = true;
    try {
      this.compiled = false;
      this.clearState();
      this.schemaVersion = nextSchemaVersion;
      this.schema = nextSchema;
      this.bumpSchemaRevision();

      this.compileSchemaFields(true, analysis);
      this.rowRegistry.reconcileAll(this.schema);
      this.assertCompiledCollectionLimits();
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
      }
      initializeComputedValues(this.compilerRuntime);
      this.compiled = true;
      applyCompileHiddenResets(this.evaluationRuntime, this.resolveVisibilityEvaluator);
      this.visibilityStore.initializeCommitted(this.compiledFields, (path) =>
        this.resolveFieldVisibilityLive(path),
      );
      if (!this.functionRegistry.isFrozen()) {
        this.functionRegistry.freeze();
      }
    } catch (error) {
      try {
        undoFunctions?.();
      } catch (rollbackError) {
        safeLogError(this.logger, 'Function registry rollback error:', rollbackError);
      }
      this.clearState();
      if (priorState) {
        const restored = restoreEngineStateBackup(
          priorState.backup,
          this.rowRegistry,
          this.visibilityStore,
        );
        this.schema = restored.schema;
        this.compiledFields = restored.compiledFields;
        this.dependencyGraph = restored.dependencyGraph;
        this.wildcardConcretePaths = restored.wildcardConcretePaths;
        for (const [path, node] of Object.entries(priorState.blackboardSnapshot)) {
          this.blackboard.set(path, cloneNode(node));
        }
        this.visibilityStore.restoreCommitted(priorState.committedVisibility);
        this.schemaVersion = priorState.schemaVersion;
        this.schemaRevision = priorState.schemaRevision;
        this.overriddenWildcardPaths = new Set(priorState.overriddenWildcardPaths);
        this.effectiveDecimalCache.clear();
        if (priorState.hasDecimalEvaluator) {
          this.ensureDecimalEvaluator();
        }
        this.compiled = true;
      } else {
        this.schema = {};
        this.schemaVersion = undefined;
        this.compiled = false;
      }
      throw error;
    } finally {
      this.compiling = false;
    }

    installValidators?.();
    this.compileRevision += 1;
    const genAtStart = this.destroyGeneration;
    for (const observer of Array.from(this.lifecycleObservers)) {
      if (this.destroyGeneration !== genAtStart) return;
      try {
        observer.onCompile?.(this.schema);
      } catch (error) {
        safeLogError(this.logger, 'Lifecycle observer onCompile error:', error);
      }
    }

    this.notifyCompiledPlugins(0, genAtStart);
    for (const listener of Array.from(this.compileListeners)) {
      if (this.destroyGeneration !== genAtStart) return;
      try {
        listener();
      } catch (error) {
        safeLogError(this.logger, 'Compile listener error:', error);
      }
    }
  }

  private notifyCompiledPlugins(first: number, genAtStart: number): void {
    for (const plugin of this.plugins.slice(first)) {
      if (this.destroyGeneration !== genAtStart) return;
      if (this.readonlyView && plugin.onCompile) {
        try {
          plugin.onCompile(this.getSchema(), this.readonlyView);
        } catch (error) {
          safeLogError(this.logger, 'Plugin onCompile error:', error);
        }
      }
    }
  }

  private compileSchemaFields(initializeValues: boolean, analysis?: SchemaAnalysis): void {
    if (analysis?.graph) this.dependencyGraph = analysis.graph;
    for (const [path, field] of Object.entries(this.schema)) {
      compileField(this.compilerRuntime, path, field, initializeValues, undefined, analysis);
    }

    if (analysis?.graph === undefined) {
      for (const [wildcardPath, concretePaths] of this.wildcardConcretePaths) {
        this.dependencyGraph.replaceWildcardEdges(wildcardPath, Array.from(concretePaths));
      }
      this.assertAcyclic();
    }
    initializePrecision(this.compilerRuntime);
  }

  private assertAcyclic(): void {
    const cycles = this.dependencyGraph.detectCycles();
    if (cycles.length > 0) {
      throw new WtProtocolError(
        ErrorCode.CompileCycleDetected,
        `COMPILE_CYCLE_DETECTED: Cycles detected: ${cycles.map((c) => c.join(' -> ')).join(', ')}`,
      );
    }
  }

  isEmitting(): boolean {
    return this.emitting;
  }

  private assertCompiled(): void {
    if (!this.compiled) {
      throw new WtProtocolError(
        ErrorCode.EngineNotCompiled,
        'Engine not compiled. Call compile() first.',
      );
    }
  }

  private assertNotEmitting(operation: string): void {
    if (this.emitting) {
      throw new WtProtocolError(
        ErrorCode.ReentrantTransaction,
        `Cannot call ${operation}() while commit listeners are emitting.`,
      );
    }
  }

  dispatch(command: ActionCommand): ChangeSet {
    this.assertCompiled();
    if (this.emitting) {
      this.queuedDispatchCount += 1;
      if (this.queuedDispatchCount > this.maxQueuedDispatchDepth) {
        throw new WtProtocolError(ErrorCode.ReentrantTransaction, ErrorCode.ReentrantTransaction);
      }
      this.queuedCommands.push(command);
      return this.emptyChangeSet();
    }
    return this.execute([command]);
  }

  batch<Result>(fn: BatchCallback<Result>): ChangeSet {
    this.assertNotEmitting('batch');
    this.assertCompiled();
    return this.runTransaction((frame) => {
      const generation = this.destroyGeneration;
      let owner: TransactionFrameSavepoint | undefined = frame;
      let failure: { error: unknown } | undefined;
      const dispatch = (command: ActionCommand) => {
        // Teardown callbacks run before destroy() clears the frame stack.
        if (
          owner === undefined ||
          generation !== this.destroyGeneration ||
          owner !== this.frameManager.currentFrame()
        ) {
          throw new WtProtocolError(
            ErrorCode.NoActiveTransaction,
            'The batch dispatcher requires its original active callback.',
          );
        }
        if (failure) throw failure.error;
        try {
          this.applyWithDerivations(command);
        } catch (error) {
          // A command can fail after staging writes or changing structural indexes.
          // A separate marker also preserves thrown null and undefined values.
          failure ??= { error };
          throw failure.error;
        }
      };
      try {
        let result: unknown;
        try {
          result = fn(dispatch);
        } finally {
          owner = undefined;
        }
        assertSynchronousBatch(result);
      } catch (error) {
        throw failure ? failure.error : error;
      }
      if (failure) throw failure.error;
    });
  }

  execute(commands: ActionCommand[]): ChangeSet {
    this.assertNotEmitting('execute');
    this.assertCompiled();
    if (!Array.isArray(commands)) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Commands must be an array');
    }
    return this.runTransaction(() => {
      for (const command of commands) {
        this.applyWithDerivations(command);
      }
    });
  }

  preview(commands: ActionCommand[]): ChangeSet {
    this.assertNotEmitting('preview');
    this.assertCompiled();
    if (!Array.isArray(commands)) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Commands must be an array');
    }
    if (this.transactionCoordinator.isActive()) {
      throw new WtProtocolError(
        ErrorCode.TransactionAlreadyActive,
        'Cannot call preview() while inside an active transaction.',
      );
    }

    const genAtStart = this.destroyGeneration;
    const frame = this.frameManager.pushFrame();
    const savedRowKeySeq = this.rowRegistry.getRowKeySeq();
    const savedSchemaRevision = this.schemaRevision;
    const savedOverriddenWildcardPaths = new Set(this.overriddenWildcardPaths);
    this.txDerivedCommandCount = 0;
    try {
      this.transactionCoordinator.beginPreview();
      this.frameManager.clearPending();
      this.visibilityStore.beginTransaction();
      this.inPreview = true;
      for (const command of commands) {
        this.applyWithDerivations(command);
        if (this.destroyGeneration !== genAtStart) {
          return this.emptyChangeSet();
        }
      }
      applyHiddenResets(this.evaluationRuntime, this.resolveVisibilityEvaluator);
      const changeSet = this.transactionCoordinator.buildPreviewChangeSet();
      const visibility = this.visibilityStore.prepareVisibilityCommit(
        frame.affectedVisibilityPaths,
        this.transactionCoordinator.getDeletedPaths(),
        this.schema,
        this.compiledFields,
        (path) => this.resolveFieldVisibilityLive(path),
      );
      return withVisibilityChanges(changeSet, visibility);
    } finally {
      if (this.destroyGeneration === genAtStart) {
        if (this.transactionCoordinator.isActive()) {
          this.transactionCoordinator.rollback();
        }
        this.frameManager.popFrame();
        this.rollbackFrameSavepoint(frame, true);
        this.rowRegistry.setRowKeySeq(savedRowKeySeq);
        this.schemaRevision = savedSchemaRevision;
        this.overriddenWildcardPaths = savedOverriddenWildcardPaths;
        this.effectiveDecimalCache.clear();
        this.txDerivedCommandCount = 0;
        this.inPreview = false;
        for (const observer of Array.from(this.lifecycleObservers)) {
          if (this.destroyGeneration !== genAtStart) break;
          try {
            observer.onAfterPreview?.();
          } catch (error) {
            safeLogError(this.logger, 'Lifecycle observer onAfterPreview error:', error);
          }
        }
      }
    }
  }

  private runTransaction(work: (frame: TransactionFrameSavepoint) => void): ChangeSet {
    const genAtStart = this.destroyGeneration;
    const schemaRevisionAtStart = this.schemaRevision;
    const isOutermost = !this.transactionCoordinator.isActive();
    const frame = this.frameManager.pushFrame();

    let restoreObservers: Array<() => void> | undefined;
    let committedChangeSet: ChangeSet;
    let completedTrace: ActiveTransactionTrace | null = null;
    let hasChanges = false;
    let valueOnly = false;
    let resetPaths: ReadonlySet<string> | undefined;
    let unchangedWrites: ReadonlySet<string> | undefined;
    try {
      if (isOutermost) {
        this.txDerivedCommandCount = 0;
        this.transactionCoordinator.begin();
        this.frameManager.clearPending();
        this.visibilityStore.beginTransaction();
        if (this.onTraceFn !== undefined) {
          this.activeTrace = {
            startMs: performance.now(),
            triggeredPaths: new Set(),
            executionPlan: [],
            evaluatedPaths: [],
            skippedNoOpCount: 0,
            visibilityErrors: [],
          };
        }
      } else {
        this.transactionCoordinator.beginNested();
        for (const observer of Array.from(this.lifecycleObservers)) {
          if (observer.captureNestedRollback) {
            restoreObservers ??= [];
            restoreObservers.push(observer.captureNestedRollback());
          }
        }
      }
      work(frame);
      if (this.destroyGeneration !== genAtStart) {
        return this.emptyChangeSet();
      }
      if (isOutermost) {
        applyHiddenResets(this.evaluationRuntime, this.resolveVisibilityEvaluator);
      }
      const preparedVisibility = isOutermost
        ? this.visibilityStore.prepareVisibilityCommit(
            frame.affectedVisibilityPaths,
            this.transactionCoordinator.getDeletedPaths(),
            this.schema,
            this.compiledFields,
            (path) => this.resolveFieldVisibilityLive(path),
          )
        : null;
      if (isOutermost) {
        resetPaths = this.transactionCoordinator.getResetPaths();
        unchangedWrites = this.transactionCoordinator.getUnchangedWrites();
      }
      let changeSet = this.transactionCoordinator.commit();
      this.frameManager.popFrame();

      if (!isOutermost) {
        this.frameManager.mergeIntoCurrentParent(frame);
        return changeSet;
      }

      this.frameManager.clearPending();
      this.txDerivedCommandCount = 0;
      if (preparedVisibility !== null) {
        changeSet = withVisibilityChanges(changeSet, preparedVisibility);
        preparedVisibility.apply();
      }
      this.visibilityStore.endTransaction();
      completedTrace = this.activeTrace;
      this.activeTrace = null;
      const collectionRowsChanged =
        this.rowRegistry.hasDeltasChanged(frame.collectionRowBaseline) ||
        (frame.initialCollectionRowsBackup !== null &&
          this.rowRegistry.hasSnapshotChanged(frame.initialCollectionRowsBackup));
      valueOnly =
        !frame.importedState &&
        !collectionRowsChanged &&
        schemaRevisionAtStart === this.schemaRevision;
      hasChanges =
        Object.keys(changeSet.changes).length > 0 ||
        changeSet.deletedPaths.length > 0 ||
        Object.keys(changeSet.errors).length > 0 ||
        Object.keys(changeSet.visibilityChanges).length > 0 ||
        changeSet.visibilityErrorChanges !== undefined ||
        collectionRowsChanged;
      committedChangeSet = changeSet;
    } catch (error) {
      if (this.destroyGeneration === genAtStart) {
        if (this.transactionCoordinator.isActive()) {
          this.transactionCoordinator.rollback();
        }
        this.frameManager.popFrame();
        this.rollbackFrameSavepoint(frame, isOutermost);
        if (this.schemaRevision !== schemaRevisionAtStart) {
          this.schemaRevision = schemaRevisionAtStart;
          this.effectiveDecimalCache.clear();
        }
        for (const restore of restoreObservers ?? []) restore();
        if (isOutermost) {
          this.txDerivedCommandCount = 0;
          this.activeTrace = null;
        }
      }
      throw error;
    }

    this.emitting = true;
    try {
      if (completedTrace !== null && this.onTraceFn !== undefined) {
        const traceEvent: EvaluationTraceEvent = {
          transactionId: committedChangeSet.transactionId,
          triggeredPaths: Array.from(completedTrace.triggeredPaths),
          executionPlan: completedTrace.executionPlan,
          evaluatedPaths: completedTrace.evaluatedPaths,
          skippedNoOpCount: completedTrace.skippedNoOpCount,
          durationMs: performance.now() - completedTrace.startMs,
          ...(completedTrace.visibilityErrors.length > 0
            ? { visibilityErrors: completedTrace.visibilityErrors.map(cloneEvalError) }
            : {}),
        };
        try {
          this.onTraceFn(traceEvent);
        } catch (traceError) {
          safeLogError(this.logger, 'Evaluation trace listener error:', traceError);
        }
      }
      if (frame.importedState) {
        for (const observer of Array.from(this.lifecycleObservers)) {
          if (this.destroyGeneration !== genAtStart) return committedChangeSet;
          try {
            observer.onAfterImportCommit?.();
          } catch (error) {
            safeLogError(this.logger, 'Lifecycle observer onAfterImportCommit error:', error);
          }
        }
      }
      if (this.destroyGeneration !== genAtStart) return committedChangeSet;
      if (hasChanges) {
        this.emit(committedChangeSet, resetPaths, unchangedWrites, valueOnly);
      } else {
        for (const observer of Array.from(this.lifecycleObservers)) {
          if (this.destroyGeneration !== genAtStart) return committedChangeSet;
          try {
            observer.onAfterSilentCommit?.(
              committedChangeSet,
              resetPaths,
              unchangedWrites,
              schemaRevisionAtStart !== this.schemaRevision,
            );
          } catch (error) {
            safeLogError(this.logger, 'Lifecycle observer onAfterSilentCommit error:', error);
          }
        }
      }
    } finally {
      this.emitting = false;
      this.drainQueuedDispatches();
    }
    return committedChangeSet;
  }

  private rollbackFrameSavepoint(frame: TransactionFrameSavepoint, isOutermost: boolean): void {
    let hadStructuralUndo = false;
    this.frameManager.rollbackFrame(frame, isOutermost, (op) => {
      hadStructuralUndo = true;
      applyStructuralUndoOp(this.compilerRuntime, op);
    });
    if (hadStructuralUndo) {
      this.effectiveDecimalCache.clear();
    }
    if (isOutermost) {
      this.visibilityStore.endTransaction();
      if (!this.inPreview) {
        for (const observer of Array.from(this.lifecycleObservers)) {
          observer.onRollback?.();
        }
      }
    } else {
      this.visibilityStore.clearTxCache();
    }
  }

  private ensureStructuralBackup(): void {
    this.frameManager.ensureFullBackup(() => this.createStateBackup());
  }

  private stagePendingValue(path: string, node: ValueNode): void {
    this.frameManager.stageValue(path, node);
    this.invalidateTxVisibilityCacheFor(path);
  }

  private stagePendingDeletion(path: string): void {
    this.frameManager.stageDeletion(path);
    this.invalidateTxVisibilityCacheFor(path);
  }

  private markAffectedVisibility(path: string): void {
    this.frameManager.markAffectedVisibility(path);
  }

  private invalidateTxVisibilityCacheFor(changedPath: string): void {
    invalidateTxVisibilityCacheFor(this.evaluationRuntime, changedPath);
  }

  private applyValidatedCommand(command: ActionCommand): ActionCommand {
    this.assertValidCommand(command);
    if (
      command.type === CommandType.SetValue &&
      isDecimalInput(this.schema[command.path], this.defaultPrecision)
    ) {
      command = {
        ...command,
        payload: normalizeDecimalInput(
          command.payload,
          this.decimalArithmetic,
          ErrorCode.InvalidCommand,
        ),
      };
    }
    return this.applyCommandWithRecomputation(command);
  }

  private applyWithDerivations(command: ActionCommand, depth: number = 0): void {
    command = this.applyValidatedCommand(command);
    if (this.plugins.length === 0 || !this.readonlyView) return;
    const derivedCommands: ActionCommand[] = [];
    for (const plugin of this.plugins) {
      const derived = plugin.deriveCommands?.(command, this.readonlyView);
      for (const next of derived ?? []) {
        this.txDerivedCommandCount += 1;
        if (this.txDerivedCommandCount > this.maxDerivedCommands) {
          throw new WtProtocolError(
            ErrorCode.MaxDerivedCommandsExceeded,
            `Derived command limit (${this.maxDerivedCommands}) exceeded in transaction`,
          );
        }
        derivedCommands.push(next);
      }
    }
    if (derivedCommands.length === 0) return;
    if (depth >= this.maxDerivationPasses) {
      throw new WtProtocolError(
        ErrorCode.MaxDerivationPassesExceeded,
        ErrorCode.MaxDerivationPassesExceeded,
      );
    }
    for (const next of derivedCommands) {
      this.applyWithDerivations(next, depth + 1);
    }
  }

  subscribe(listener: (cs: ChangeSet) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeToCompiles(listener: () => void): () => void {
    this.compileListeners.add(listener);
    return () => this.compileListeners.delete(listener);
  }

  registerPlugin(plugin: WtPlugin): void {
    if (this.compiled) {
      safeLogWarn(this.logger, 'Registering plugin after compile() may miss initial state');
    }
    this.initializePlugin(plugin);
  }

  [ATTACH_RESTORED_PLUGINS](plugins: readonly WtPluginInput[]): void {
    this.assertNotEmitting('attachRestoredPlugins');
    this.withPlugins(plugins, (first) => {
      if (this.compiled) this.notifyCompiledPlugins(first, this.destroyGeneration);
    });
  }

  private initializePlugin(plugin: WtPlugin): void {
    if (!this.readonlyView) {
      const checkCompiled = (): boolean => this.isCompiled();
      this.readonlyView = {
        get isCompiled() {
          return checkCompiled();
        },
        getValue: (path: string) => {
          const node = readRawNode(this.evaluationRuntime, path);
          return node ? cloneValueNode(node) : undefined;
        },
        isFieldVisible: (path: string) => this.isFieldVisible(path),
        explain: (path: string) => this.explain(path),
      };
    }
    plugin.init(this.readonlyView);
    this.plugins.push(plugin);
  }

  destroy(): void {
    this.destroyGeneration += 1;
    while (this.transactionCoordinator.isActive()) {
      this.transactionCoordinator.rollback();
    }
    this.txDerivedCommandCount = 0;
    this.activeTrace = null;
    this.inPreview = false;

    const observers = Array.from(this.lifecycleObservers);
    this.lifecycleObservers.clear();
    for (const observer of observers) {
      try {
        observer.onDestroy?.();
      } catch (error) {
        safeLogError(this.logger, 'Lifecycle observer onDestroy error:', error);
      }
    }
    const plugins = this.plugins;
    this.plugins = [];
    this.readonlyView = null;
    this.destroyPlugins(plugins);
    this.listeners.clear();
    this.compileListeners.clear();
    this.queuedCommands.length = 0;
    this.queuedDispatchCount = 0;
    this.drainingQueue = false;
    this.decimalEvaluator = null;
    this.compiled = false;
    this.schema = {};
    this.bumpSchemaRevision();
    this.schemaVersion = undefined;
    this.clearState();
  }

  private destroyPlugins(plugins: readonly WtPlugin[]): void {
    for (const plugin of plugins) {
      try {
        plugin.onDestroy();
      } catch (error) {
        safeLogError(this.logger, 'Plugin onDestroy error:', error);
      }
    }
  }

  private bumpSchemaRevision(): void {
    this.schemaRevision += 1;
    this.effectiveDecimalCache.clear();
  }

  private clearState(): void {
    for (const path of Object.keys(this.blackboard.snapshot())) {
      this.blackboard.delete(path);
    }
    this.compiledFields.clear();
    this.decimalEvaluator = null;
    this.effectiveDecimalCache.clear();
    this.overriddenWildcardPaths.clear();
    this.dependencyGraph = new DependencyGraph();
    this.frameManager.clearAll();
    this.wildcardConcretePaths.clear();
    this.visibilityStore.clear();
    this.rowRegistry.clear();
  }

  private resolveFieldPrecision(field: WtField | undefined): PrecisionMode | undefined {
    return resolveFieldPrecision(field, this.defaultPrecision);
  }

  /** Whether writes to this input use canonical decimal strings. */
  isDecimalInput(path: string): boolean {
    return (
      Object.hasOwn(this.schema, path) && isDecimalInput(this.schema[path], this.defaultPrecision)
    );
  }

  /** Whether the current committed value at this path is a canonical Decimal result. */
  isDecimalResult(path: string): boolean {
    const node = this.blackboard.get(path);
    return node?.kind === 'value' && node.decimal === true;
  }

  /** Effective exact decimal runtime options. */
  getDecimalOptions(): DecimalOptions {
    const {
      maxInputDigits,
      maxScale,
      maxIntermediateDigits,
      maxExponent,
      divisionScale,
      roundingMode,
    } = this.decimalArithmetic;
    return {
      maxInputDigits,
      maxScale,
      maxIntermediateDigits,
      maxExponent,
      divisionScale,
      roundingMode,
    };
  }

  private ensureDecimalEvaluator(): Evaluator {
    if (!this.decimalEvaluator) {
      this.decimalEvaluator = new Evaluator(
        this.functionRegistry,
        this.precisionContext,
        this.evalRuntime,
        this.decimalArithmetic,
      );
    }
    return this.decimalEvaluator;
  }

  private readonly commandHandlers: {
    readonly [K in CommandType]: (
      command: Extract<ActionCommand, { type: K }>,
    ) => ActionCommand | void;
  } = {
    [CommandType.SetValue]: (command) => this.applySetValueCommand(command),
    [CommandType.Delete]: (command) => this.applyDeleteCommand(command),
    [CommandType.Reset]: (command) => this.applyResetCommand(command),
    [CommandType.PatchMetadata]: (command) => this.applyPatchMetadataCommand(command),
    [CommandType.AppendItem]: (command) => this.applyAppendItemCommand(command),
    [CommandType.RemoveItem]: (command) => this.applyRemoveItemCommand(command),
  };

  private applyCommandWithRecomputation(command: ActionCommand): ActionCommand {
    if (!Object.hasOwn(this.commandHandlers, command.type)) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        `Unknown command type: ${String(command.type)}`,
      );
    }
    const handler = this.commandHandlers[command.type] as (
      target: ActionCommand,
    ) => ActionCommand | void;
    return handler(command) ?? command;
  }

  private applySetValueCommand(command: SetValueCommand): void {
    if (this.isNoOpSetValue(command)) {
      this.transactionCoordinator.recordUnchangedWrite(command.path);
      if (this.activeTrace !== null) {
        this.activeTrace.triggeredPaths.add(command.path);
        this.activeTrace.skippedNoOpCount += 1;
      }
      return;
    }
    if (this.activeTrace !== null) {
      this.activeTrace.triggeredPaths.add(command.path);
    }
    this.stagePendingValue(command.path, { kind: 'value', value: cloneValue(command.payload) });
    this.transactionCoordinator.applyCommand(command);
    if (this.visibilityStore.isResetPath(command.path)) {
      this.markAffectedVisibility(command.path);
    }
    this.recomputeDependents(command.path);
  }

  private applyPatchMetadataCommand(command: PatchMetadataCommand): PatchMetadataCommand {
    if (this.activeTrace !== null) {
      this.activeTrace.triggeredPaths.add(command.path);
    }
    this.ensureStructuralBackup();
    const fieldExists = Object.hasOwn(this.schema, command.path);
    const previousPrecision =
      !fieldExists ||
      Object.hasOwn(command.payload, FieldMetadataKey.Rule) ||
      Object.hasOwn(command.payload, FieldMetadataKey.Precision)
        ? captureIndexedPrecision(this.evaluationRuntime, this.lifecycleObservers)
        : undefined;
    const template =
      !fieldExists && command.path.includes('[')
        ? resolveWildcardTemplateField(this.schema, command.path, { stopAtNearestAncestor: true })
        : undefined;
    if (
      (template?.collection || template?.group) &&
      (command.payload.value !== undefined || command.payload.rule !== undefined)
    ) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        `Cannot define a value or rule on container "${command.path}".`,
      );
    }
    const addedPaths = this.enforceAndTrackPatchedCollectionPath(command.path, template);
    this.markAffectedVisibility(command.path);
    const newField = cloneField((fieldExists ? this.schema[command.path] : template) ?? {});
    for (const [key, entry] of Object.entries(command.payload)) {
      if (entry === undefined) {
        delete (newField as Record<string, unknown>)[key];
      } else {
        (newField as Record<string, unknown>)[key] = entry;
      }
    }
    const decimal = isDecimalInput(newField, this.defaultPrecision);
    if (decimal && newField.value !== undefined) {
      newField.value = normalizeDecimalInput(
        newField.value,
        this.decimalArithmetic,
        ErrorCode.InvalidCommand,
      );
    }
    if (decimal && command.payload.value !== undefined) {
      command = { ...command, payload: { ...command.payload, value: newField.value } };
    } else if (newField.rule === undefined && command.payload.value === undefined) {
      const current = readRawNode(this.evaluationRuntime, command.path);
      if (current?.kind === 'error') {
        if (newField.value === undefined) {
          this.stagePendingDeletion(command.path);
          this.transactionCoordinator.stageDeletion(command.path);
        } else {
          const node: ValueNode = { kind: 'value', value: cloneValue(newField.value) };
          this.stagePendingValue(command.path, node);
          this.transactionCoordinator.stageNode(command.path, node);
        }
      } else if (current?.kind === 'value') {
        const value = decimal
          ? normalizeDecimalInput(current.value, this.decimalArithmetic, ErrorCode.InvalidCommand)
          : current.value;
        if (value !== current.value || current.decimal !== undefined) {
          const node: ValueNode = { kind: 'value', value };
          this.stagePendingValue(command.path, node);
          this.transactionCoordinator.stageNode(command.path, node);
        }
      }
    }
    const clonedField = cloneField(newField);
    setOwnProperty(this.schema, command.path, clonedField);
    if (
      command.path.includes('[') &&
      (Object.hasOwn(command.payload, FieldMetadataKey.Precision) ||
        Object.hasOwn(command.payload, FieldMetadataKey.Rule))
    ) {
      this.overriddenWildcardPaths.add(normalizeToWildcard(command.path));
    }
    this.bumpSchemaRevision();
    recompileField(this.compilerRuntime, command.path, clonedField);
    const reboundPaths = fieldExists
      ? []
      : rebindAfterFieldDeclaration(this.compilerRuntime, command.path);
    if (fieldExists === false && command.path.includes('[')) {
      const targets = new Set<string>();
      const collectMembership = (path: string) => {
        for (const target of this.dependencyGraph.getDependents(path + ROW_WILDCARD)) {
          targets.add(target);
        }
      };
      for (const { collectionPath } of rowSegments(command.path)) {
        collectMembership(collectionPath);
        const normalized = normalizeToWildcard(collectionPath);
        if (normalized !== collectionPath) collectMembership(normalized);
      }
      for (const target of targets) reboundPaths.push(target);
    }
    for (const added of addedPaths) {
      if (added !== command.path) reboundPaths.push(added);
    }

    this.assertAcyclic();

    if (
      Object.hasOwn(command.payload, FieldMetadataKey.Value) &&
      command.payload.value !== undefined &&
      clonedField.rule === undefined
    ) {
      this.stagePendingValue(command.path, {
        kind: 'value',
        value: cloneValue(command.payload.value),
      });
    }
    this.transactionCoordinator.applyCommand(command);
    this.collectPrecisionChanges(previousPrecision, reboundPaths);
    const plan = recomputeDependents(
      this.evaluationRuntime,
      command.path,
      this.resolveVisibilityEvaluator,
      reboundPaths,
    );
    if (previousPrecision) this.notifyPrecisionChanged(plan);
    return command;
  }

  private enforceAndTrackPatchedCollectionPath(path: string, template?: WtField): string[] {
    const addedPaths: string[] = [];
    if (!path.includes('[')) return addedPaths;
    for (const { collectionPath, index } of rowSegments(path)) {
      if (index > this.maxCollectionIndex) {
        throw new WtProtocolError(
          ErrorCode.CollectionLimitExceeded,
          `Collection "${collectionPath}" index ${index} exceeds allowed range [0, ${this.maxCollectionIndex}]`,
        );
      }
      let collectionField = Object.hasOwn(this.schema, collectionPath)
        ? this.schema[collectionPath]
        : undefined;
      if (!collectionField && collectionPath.includes('[')) {
        const template = resolveWildcardTemplateField(this.schema, collectionPath, {
          stopAtNearestAncestor: true,
        });
        if (template?.collection) {
          // A patch may be the first declaration in a sparse nested row. Materialize the
          // collection itself so key assignment, limits and later removal agree with append.
          collectionField = cloneField(template);
          setOwnProperty(this.schema, collectionPath, collectionField);
          recompileField(this.compilerRuntime, collectionPath, collectionField);
          if (collectionField.visibility) this.markAffectedVisibility(collectionPath);
        }
      }
      if (!collectionField?.collection?.itemSchema) continue;
      if (template !== undefined) {
        // Container visibility and child rules need the same row inputs as scalar rules.
        const added = handleAppendItem(
          this.compilerRuntime,
          { type: CommandType.AppendItem, path: collectionPath },
          index,
        );
        for (const item of added) addedPaths.push(item);
        continue;
      }
      if (this.rowRegistry.getRowKey(collectionPath, index) === undefined) {
        if (this.rowRegistry.getRowCount(collectionPath) + 1 > this.maxCollectionRows) {
          throw new WtProtocolError(
            ErrorCode.CollectionLimitExceeded,
            `Collection "${collectionPath}" exceeds maximum rows (${this.maxCollectionRows})`,
          );
        }
        if (this.rowRegistry.getTotalRowCount() + 1 > this.maxTotalCollectionRows) {
          throw new WtProtocolError(
            ErrorCode.CollectionLimitExceeded,
            `Engine total collection rows exceed maximum (${this.maxTotalCollectionRows})`,
          );
        }
        const addedKey = this.rowRegistry.registerRow(collectionPath, index);
        if (addedKey !== undefined) {
          this.frameManager.recordRowBaseline(collectionPath, addedKey, undefined);
        }
      }
      const rowPrefix = `${collectionPath}[${index}].`;
      this.rowRegistry.trackAdHocRowField(path, rowPrefix, collectionField.collection.itemSchema);
    }
    return addedPaths;
  }

  private captureCollectionPrecision(): Map<string, boolean> | undefined {
    return this.decimalEvaluator
      ? captureIndexedPrecision(this.evaluationRuntime, this.lifecycleObservers)
      : undefined;
  }

  private collectPrecisionChanges(
    previous: ReadonlyMap<string, boolean> | undefined,
    affected: string[],
  ): void {
    if (!previous) return;
    for (const [path, decimal] of previous) {
      if (isEffectiveDecimalPath(this.evaluationRuntime, path) !== decimal) affected.push(path);
    }
  }

  private notifyPrecisionChanged(plan: readonly string[]): void {
    if (this.inPreview) return;
    // A null intermediate can keep its value while its consumers switch to Decimal.
    for (const observer of Array.from(this.lifecycleObservers)) observer.onPrecisionChanged?.(plan);
  }

  private applyAppendItemCommand(command: AppendItemCommand): AppendItemCommand {
    const previous = this.captureCollectionPrecision();
    const addedPaths = handleAppendItem(this.compilerRuntime, command);
    if (this.activeTrace !== null) {
      this.activeTrace.triggeredPaths.add(command.path);
      for (const added of addedPaths) this.activeTrace.triggeredPaths.add(added);
    }
    this.recomputeCollectionDependents(command.path, addedPaths, previous);
    if (!command.payload || this.plugins.length === 0) return command;
    const entries = { ...command.payload };
    for (const path of addedPaths) {
      const rowEnd = path.indexOf('].', command.path.length);
      if (rowEnd < 0) continue;
      const relative = path.slice(rowEnd + 2);
      if (!Object.hasOwn(entries, relative) || !this.isDecimalInput(path)) continue;
      const node = readRawNode(this.evaluationRuntime, path);
      if (node?.kind === 'value') setOwnProperty(entries, relative, cloneValue(node.value));
    }
    return { ...command, payload: entries };
  }

  private applyRemoveItemCommand(command: RemoveItemCommand): void {
    const hadRowKey = this.getCollectionRowKey(command.path, command.index) !== undefined;
    const previous = this.captureCollectionPrecision();
    const removedPaths = handleRemoveItem(
      this.compilerRuntime,
      command,
      previous
        ? (rowPaths) => {
            for (const path of rowPaths) {
              if (!previous.has(path)) {
                previous.set(path, isEffectiveDecimalPath(this.evaluationRuntime, path));
              }
            }
          }
        : undefined,
    );
    if (removedPaths.length > 0 || hadRowKey) {
      if (this.activeTrace !== null) {
        this.activeTrace.triggeredPaths.add(command.path);
        for (const removed of removedPaths) this.activeTrace.triggeredPaths.add(removed);
      }
      this.recomputeCollectionDependents(command.path, removedPaths, previous);
    } else if (this.activeTrace !== null) {
      this.activeTrace.triggeredPaths.add(command.path);
      this.activeTrace.skippedNoOpCount += 1;
    }
  }

  private applyDeleteCommand(command: DeleteCommand): void {
    if (this.activeTrace !== null) {
      this.activeTrace.triggeredPaths.add(command.path);
    }
    this.transactionCoordinator.applyCommand(command);
    this.stagePendingDeletion(command.path);
    if (this.compiledFields.get(command.path)?.visibilityAST?.ok) {
      this.markAffectedVisibility(command.path);
    }
    this.recomputeDependents(command.path);
  }

  private applyResetCommand(command: ResetCommand): void {
    this.transactionCoordinator.applyCommand(command);
    for (const path of this.syncPendingTransactionState()) {
      if (this.activeTrace !== null) {
        this.activeTrace.triggeredPaths.add(path);
      }
      if (this.visibilityStore.isResetPath(path)) {
        this.markAffectedVisibility(path);
      }
      this.recomputeDependents(path);
    }
  }

  private evaluateFieldVisibilityLive(path: string): boolean {
    return this.resolveFieldVisibilityLive(path).visible;
  }

  private resolveFieldVisibilityLive(path: string) {
    return resolveFieldVisibilityLive(
      this.evaluationRuntime,
      path,
      this.resolveVisibilityEvaluator,
    );
  }

  private recomputeDependents(changedPath: string): void {
    recomputeDependents(this.evaluationRuntime, changedPath, this.resolveVisibilityEvaluator);
  }

  private recomputeCollectionDependents(
    collectionPath: string,
    touchedPaths: readonly string[] | undefined,
    previous: ReadonlyMap<string, boolean> | undefined,
  ): void {
    const changed: string[] = [];
    this.collectPrecisionChanges(previous, changed);
    if (changed.length > 0 && this.lifecycleObservers.size > 0) {
      this.notifyPrecisionChanged(this.dependencyGraph.getExecutionPlan(changed));
    }
    recomputeCollectionDependents(
      this.evaluationRuntime,
      collectionPath,
      this.resolveVisibilityEvaluator,
      changed.length === 0 ? touchedPaths : [...(touchedPaths ?? []), ...changed],
    );
  }

  private createStateBackup(): EngineStateBackup {
    return createEngineStateBackup({
      schema: this.schema,
      compiledFields: this.compiledFields,
      dependencyGraph: this.dependencyGraph,
      rowRegistry: this.rowRegistry,
      visibilityStore: this.visibilityStore,
      wildcardConcretePaths: this.wildcardConcretePaths,
      overriddenWildcardPaths: this.overriddenWildcardPaths,
    });
  }

  private restoreStateBackup(backup: EngineStateBackup): void {
    const restored = restoreEngineStateBackup(backup, this.rowRegistry, this.visibilityStore);
    this.schema = restored.schema;
    this.overriddenWildcardPaths = restored.overriddenWildcardPaths;
    this.bumpSchemaRevision();
    this.compiledFields = restored.compiledFields;
    this.dependencyGraph = restored.dependencyGraph;
    this.wildcardConcretePaths = restored.wildcardConcretePaths;
    initializePrecision(this.compilerRuntime);
    if (!this.inPreview) {
      for (const observer of Array.from(this.lifecycleObservers)) {
        observer.onSchemaRestored?.(this.schema, true);
      }
    }
  }

  private syncPendingTransactionState(): string[] {
    const affectedPaths = new Set<string>();
    for (const [path, node] of this.transactionCoordinator.getPendingChanges()) {
      if (
        !nodeEquals(this.frameManager.readPendingNode(path), node) ||
        this.frameManager.isPendingDeleted(path)
      ) {
        this.stagePendingValue(path, node);
      }
      affectedPaths.add(path);
    }
    for (const path of this.transactionCoordinator.getDeletedPaths()) {
      if (!this.frameManager.isPendingDeleted(path) || this.frameManager.hasPendingValue(path)) {
        this.stagePendingDeletion(path);
      }
      affectedPaths.add(path);
    }
    return Array.from(affectedPaths);
  }

  private assertValidCommand(command: ActionCommand): void {
    validateCommand(command, this.schema, this.parser);
  }

  isFieldVisible(path: string): boolean {
    this.assertCompiled();
    const field = Object.hasOwn(this.schema, path) ? this.schema[path] : undefined;
    const compiled = this.compiledFields.get(path);
    if (!field?.visibility?.rule || !compiled?.visibilityAST?.ok) {
      return !field?.visibility?.rule;
    }
    if (!this.transactionCoordinator.isActive()) {
      const cached = this.visibilityStore.getCommitted(path);
      if (cached !== undefined) return cached;
    }
    return this.evaluateFieldVisibilityLive(path);
  }

  evaluateVisibility(): Record<string, boolean> {
    this.assertCompiled();
    const inTransaction = this.transactionCoordinator.isActive();
    const result: Record<string, boolean> = {};
    for (const [path, field] of Object.entries(this.schema)) {
      const compiled = this.compiledFields.get(path);
      if (!field.visibility?.rule || !compiled?.visibilityAST?.ok) {
        result[path] = !field.visibility?.rule;
        continue;
      }
      if (!inTransaction) {
        const cached = this.visibilityStore.getCommitted(path);
        if (cached !== undefined) {
          result[path] = cached;
          continue;
        }
      }
      result[path] = this.evaluateFieldVisibilityLive(path);
    }
    return result;
  }

  explain(path: string): FieldExplanation {
    this.assertCompiled();
    const compiled = this.compiledFields.get(path);
    const field = Object.hasOwn(this.schema, path) ? this.schema[path] : undefined;
    const node = this.transactionCoordinator.isActive()
      ? readRawNode(this.evaluationRuntime, path)
      : this.blackboard.get(path);
    return buildFieldExplanation({
      path,
      field,
      dependencies: compiled?.dependencies ?? [],
      dependents: this.dependencyGraph.getDependents(path),
      node,
      visible: this.isFieldVisible(path),
    });
  }

  exportState(): ExportedEngineState {
    const state = exportEngineState(this);
    // An absent rowKeys record asks legacy importers to infer rows from indexed fields.
    // Keep an explicit empty record when ad-hoc indexed declarations have no tracked collection.
    if (!state.rowKeys && this.wildcardConcretePaths.size > 0) state.rowKeys = {};
    return state;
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
    checkpoint?: { readonly schema: Readonly<WtSchema> | undefined },
  ): ChangeSet {
    this.assertNotEmitting('importState');
    const runtimeSchema = checkpoint?.schema;
    const rebuild = runtimeSchema !== undefined && !valuesEqual(runtimeSchema, this.schema);
    let previous: ReadonlyMap<string, boolean> | undefined;
    const partialRows = new Set<string>();
    return importEngineState(
      this,
      {
        // A checkpoint includes the results of plugin derivations, even after migration.
        ...(checkpoint
          ? { replayCommand: (cmd: ActionCommand) => this.applyValidatedCommand(cmd) }
          : {}),
        getReadonlySchema: () => this.schema,
        restoreRuntimeSchema: (schema) => {
          if (rebuild) this.restoreRuntimeSchema(schema);
        },
        materializeItem: (collectionPath, index, { existingRow, applyDefaults }) => {
          if (existingRow) {
            // Rollback must restore the original dependency and validation indexes too.
            if (partialRows.size === 0) this.ensureStructuralBackup();
            partialRows.add(`${collectionPath}[${index}].`);
          }
          previous ??= this.captureCollectionPrecision();
          return handleAppendItem(
            this.compilerRuntime,
            { type: CommandType.AppendItem, path: collectionPath, payload: {} },
            index,
            applyDefaults,
          );
        },
        recomputeCollectionDependents: (collectionPath, touchedPaths) => {
          this.recomputeCollectionDependents(collectionPath, touchedPaths, previous);
          previous = undefined;
        },
        restoreCollectionRows: (rows) => {
          this.restoreCollectionRows(rows);
          if (partialRows.size > 0) this.rebindRestoredRows(partialRows);
        },
        markStateImported: () => {
          if (rebuild) {
            this.visibilityStore.clearTxCache();
            initializeComputedValues(this.compilerRuntime);
            this.visibilityStore.clearTxCache();
          }
          this.frameManager.markImportedState();
        },
        hasCurrentValue: (path) => readRawNode(this.evaluationRuntime, path) !== undefined,
      },
      state,
      options,
      runtimeSchema,
    );
  }

  /** A restored sibling can shadow a root input. Rebind once after all rows have their keys. */
  private rebindRestoredRows(prefixes: ReadonlySet<string>): void {
    const changed = rebindFieldDependencies(this.compilerRuntime, (path) => {
      const row = innermostRowOwner(path);
      const prefix = row && path.slice(0, row.end + 1);
      return prefix !== undefined && prefixes.has(prefix);
    });
    if (changed.length === 0) return;
    this.assertAcyclic();
    this.effectiveDecimalCache.clear();
    this.visibilityStore.clearTxCache();
    const plan = this.dependencyGraph.getExecutionPlan(changed);
    runRecomputePlan(this.evaluationRuntime, plan, this.resolveVisibilityEvaluator);
    this.notifyPrecisionChanged(plan);
  }

  /** Rebuild derived indexes inside the import frame without firing compile or resetting history. */
  private restoreRuntimeSchema(target: Readonly<WtSchema>): void {
    this.ensureStructuralBackup();
    const previous = this.schema;
    this.schema = cloneSchema(target);
    this.bumpSchemaRevision();
    this.compiledFields.clear();
    this.dependencyGraph = new DependencyGraph();
    this.wildcardConcretePaths.clear();
    this.overriddenWildcardPaths.clear();
    this.visibilityStore.restoreIndexes(new Set(), new Set());
    this.visibilityStore.clearTxCache();
    for (const [path, field] of Object.entries(previous)) {
      const removed = !Object.hasOwn(target, path);
      if (removed || (field.rule !== undefined && target[path]?.rule === undefined)) {
        this.stagePendingDeletion(path);
        this.transactionCoordinator.stageDeletion(path);
      }
      if (removed) {
        for (const observer of Array.from(this.lifecycleObservers)) observer.onFieldRemoved?.(path);
      } else if (field.visibility) {
        this.markAffectedVisibility(path);
      }
    }
    this.compileSchemaFields(false);
    for (const [path, compiled] of this.compiledFields) {
      if (compiled.visibilityAST?.ok) this.markAffectedVisibility(path);
    }
  }

  appendItem(collectionPath: string, overrides: Record<string, EngineValue> = {}): ChangeSet {
    this.assertCompiled();
    return this.execute([
      { type: CommandType.AppendItem, path: collectionPath, payload: overrides },
    ]);
  }

  removeItem(collectionPath: string, index: number): ChangeSet {
    this.assertCompiled();
    return this.execute([{ type: CommandType.RemoveItem, path: collectionPath, index }]);
  }

  /** Removes a collection row by its stable transactional row key (no-op if already deleted). */
  removeItemByKey(collectionPath: string, rowKey: string): ChangeSet {
    this.assertNotEmitting('removeItemByKey');
    this.assertCompiled();
    const concreteIndex = this.rowRegistry.getConcreteIndex(collectionPath, rowKey);
    if (concreteIndex === undefined) {
      return this.emptyChangeSet();
    }
    return this.removeItem(collectionPath, concreteIndex);
  }

  private emit(
    changeSet: ChangeSet,
    resetPaths?: ReadonlySet<string>,
    unchangedWrites?: ReadonlySet<string>,
    valueOnly?: boolean,
  ): void {
    const genAtStart = this.destroyGeneration;
    for (const observer of Array.from(this.lifecycleObservers)) {
      if (this.destroyGeneration !== genAtStart) return;
      try {
        observer.onBeforeEmit?.(changeSet, resetPaths, unchangedWrites, valueOnly);
      } catch (error) {
        safeLogError(this.logger, 'Lifecycle observer onBeforeEmit error:', error);
      }
    }
    for (const plugin of Array.from(this.plugins)) {
      if (this.destroyGeneration !== genAtStart) return;
      if (!plugin.afterTransaction || !this.readonlyView) continue;
      const queueLenBefore = this.queuedCommands.length;
      const countBefore = this.queuedDispatchCount;
      try {
        plugin.afterTransaction(changeSet, this.readonlyView);
      } catch (error) {
        if (this.destroyGeneration !== genAtStart) return;
        this.queuedCommands.length = queueLenBefore;
        this.queuedDispatchCount = countBefore;
        safeLogError(this.logger, 'Plugin afterTransaction error:', error);
      }
    }
    for (const listener of Array.from(this.listeners)) {
      if (this.destroyGeneration !== genAtStart) return;
      const queueLenBefore = this.queuedCommands.length;
      const countBefore = this.queuedDispatchCount;
      try {
        listener(changeSet);
      } catch (error) {
        if (this.destroyGeneration !== genAtStart) return;
        this.queuedCommands.length = queueLenBefore;
        this.queuedDispatchCount = countBefore;
        safeLogError(this.logger, 'ChangeSet listener error:', error);
      }
    }
  }

  private drainQueuedDispatches(): void {
    if (this.drainingQueue) return;
    const genAtStart = this.destroyGeneration;
    this.drainingQueue = true;
    try {
      while (this.destroyGeneration === genAtStart && this.queuedCommands.length > 0) {
        const command = this.queuedCommands.shift();
        if (!command) break;
        try {
          this.dispatch(command);
        } catch (error) {
          this.queuedCommands.length = 0;
          safeLogError(this.logger, 'Queued reentrant dispatch error:', error);
        }
      }
    } finally {
      this.drainingQueue = false;
      this.queuedDispatchCount = 0;
    }
  }

  private isNoOpSetValue(
    command: Extract<ActionCommand, { type: typeof CommandType.SetValue }>,
  ): boolean {
    if (this.frameManager.isPendingDeleted(command.path)) return false;
    const staged = this.frameManager.readPendingNode(command.path);
    const current = staged ?? this.blackboard.get(command.path);
    return current?.kind === 'value' && valuesEqual(current.value, command.payload);
  }

  private emptyChangeSet(): ChangeSet {
    return emptyChangeSet(this.generateTransactionId(), this.clockFn());
  }

  private generateTransactionId(): string {
    if (this.idGeneratorFn) {
      return this.idGeneratorFn();
    }
    return `txn-${this.clockFn()}-${Math.random().toString(36).substring(2, 9)}`;
  }

  /** Committed visibility diagnostic, detached from the engine's cached state. */
  getVisibilityError(path: string): Readonly<EvalError> | undefined {
    const error = this.visibilityStore.getError(path);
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
    return {
      maxCollectionRows: this.maxCollectionRows,
      maxTotalCollectionRows: this.maxTotalCollectionRows,
      maxCollectionIndex: this.maxCollectionIndex,
    };
  }

  private assertCompiledCollectionLimits(): void {
    for (const schemaKey of Object.keys(this.schema)) {
      for (const { collectionPath: prefix, index } of rowSegments(schemaKey)) {
        if (index > this.maxCollectionIndex) {
          throw new WtProtocolError(
            ErrorCode.CollectionLimitExceeded,
            `Collection "${prefix}" index "${index}" exceeds allowed range [0, ${this.maxCollectionIndex}]`,
          );
        }
      }
    }
    let totalRows = 0;
    for (const [collectionPath, rows] of this.rowRegistry.getTrackedCollections()) {
      for (const index of rows.values()) {
        if (!Number.isSafeInteger(index) || index < 0 || index > this.maxCollectionIndex) {
          throw new WtProtocolError(
            ErrorCode.CollectionLimitExceeded,
            `Collection "${collectionPath}" index ${index} exceeds allowed range [0, ${this.maxCollectionIndex}]`,
          );
        }
      }
      if (rows.size > this.maxCollectionRows) {
        throw new WtProtocolError(
          ErrorCode.CollectionLimitExceeded,
          `Collection "${collectionPath}" exceeds maximum rows (${this.maxCollectionRows})`,
        );
      }
      totalRows += rows.size;
      if (totalRows > this.maxTotalCollectionRows) {
        throw new WtProtocolError(
          ErrorCode.CollectionLimitExceeded,
          `Engine total collection rows exceed maximum (${this.maxTotalCollectionRows})`,
        );
      }
    }
  }

  getSchema(): WtSchema {
    return cloneSchema(this.schema);
  }

  /** Monotonically increasing counter bumped whenever compiled schema entries change. */
  getSchemaRevision(): number {
    return this.schemaRevision;
  }

  /** Check whether the current schema defines a calculation at this path. */
  isComputedField(path: string): boolean {
    return this.compiled && this.compiledFields.get(path)?.field.rule !== undefined;
  }

  getSchemaVersion(): string | undefined {
    return this.schemaVersion;
  }

  /** Replace runtime callbacks while keeping the compiled schema and values. */
  updateRuntimeCallbacks(options?: Pick<EngineOptions, 'clock' | 'idGenerator' | 'onTrace'>): void {
    this.clock = options?.clock;
    this.idGeneratorFn = options?.idGenerator;
    this.onTraceFn = options?.onTrace;
  }

  getFunctionRegistry(): IFunctionRegistryView {
    return this.functionRegistryView;
  }

  isCompiled(): boolean {
    return this.compiled;
  }

  /** True while a batch() frame is open. History mutations are rejected during that window. */
  isInTransaction(): boolean {
    return this.transactionCoordinator.isActive();
  }

  /**
   * Stable row identity for a collection path. Keys survive removals of other rows and map directly
   * to their sparse concrete engine indices across rollback, undo, redo, and importState.
   */
  getCollectionRows(collectionPath: string): readonly CollectionRowEntry[] {
    return this.rowRegistry.getRows(collectionPath);
  }

  /** Returns the stable row key assigned to a concrete engine index, or undefined if absent. */
  getCollectionRowKey(collectionPath: string, index: number): string | undefined {
    return this.rowRegistry.getRowKey(collectionPath, index);
  }

  /** Builds a sparse-index-safe field path for a row key, or '' when the key was deleted. */
  resolveCollectionPath(collectionPath: string, rowKey: string, fieldName: string): string {
    return this.rowRegistry.resolvePath(collectionPath, rowKey, fieldName);
  }

  /** Exported row identity for persistence and history snapshots. */
  exportCollectionRows(): Record<string, readonly CollectionRowEntry[]> {
    return this.rowRegistry.exportRows();
  }

  /** Restores exported row identity inside an importState() transaction, preventing phantom rows. */
  private restoreCollectionRows(
    rows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
  ): void {
    const before = this.rowRegistry.cloneRowsMap();
    this.ensureStructuralBackup();
    this.rowRegistry.restoreRows(this.schema, rows);
    if (this.rowRegistry.hasSnapshotChanged(before)) {
      this.visibilityStore.clearTxCache();
      const rowDeps = Array.from(this.dependencyGraph[INDEXED_DEPENDENCIES]()).filter((dep) =>
        dep.endsWith(ROW_WILDCARD),
      );
      if (rowDeps.length > 0) {
        runRecomputePlan(
          this.evaluationRuntime,
          this.dependencyGraph.getExecutionPlan(rowDeps),
          this.resolveVisibilityEvaluator,
        );
      }
      for (const [path, field] of this.compiledFields) {
        if (field.visibilityAST?.ok) this.markAffectedVisibility(path);
        if (!field.ruleAST?.ok || !path.includes('[')) continue;
        // Materialization can evaluate even constant rules before saved row keys are bound.
        const current = readRawNode(this.evaluationRuntime, path);
        if (current?.kind !== 'error') continue;
        const error = enrichEvalError(
          this.evaluationRuntime,
          path,
          current.error,
          EvalPhase.Evaluate,
        );
        if (error.rowKey === current.error.rowKey) continue;
        const node: ValueNode = { kind: 'error', error };
        this.stagePendingValue(path, node);
        this.transactionCoordinator.stageNode(path, node);
      }
    }
    for (const [collectionPath, keyMap] of before) {
      for (const [rowKey, prevIndex] of keyMap) {
        this.frameManager.recordRowBaseline(collectionPath, rowKey, prevIndex);
      }
    }
    for (const [collectionPath, entries] of Object.entries(this.rowRegistry.exportRows())) {
      const prevMap = before.get(collectionPath);
      for (const entry of entries) {
        this.frameManager.recordRowBaseline(collectionPath, entry.key, prevMap?.get(entry.key));
      }
    }
  }
}
