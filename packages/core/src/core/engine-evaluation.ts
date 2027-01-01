import { ErrorCode, EvalPhase } from '../constants';
import { getTargetedExecutionPlan } from '../graph/dependency-graph';
import { type ASTNode } from '../parser/ast';
import { Evaluator, patternCaches, takeFailureOperands } from '../parser/evaluator';
import { PrecisionPolicy } from '../precision';
import { type DecimalOptions } from '../precision/big-decimal';
import { isDecimalInput } from '../precision/decimal-input';
import { overrideDecimalShape } from '../precision/decimal-value';
import { collectCollectionWildcardKeys } from './collection-runtime';
import type { EngineLifecycleObserver } from './engine-internal';
import { callsDecimal, PrecisionResolver, resolveFieldPrecision } from './engine-precision';
import { EngineSchema } from './engine-schema';
import { applyCompileHiddenResets, applyHiddenResets, type HiddenResetContext } from './hidden-resets';
import {
  type ReadonlyEngineView,
  WtField,
  ValueNode,
  EvalRuntimeContext,
  EvalError,
  EngineValue,
  PrecisionMode,
  type DecimalShape,
  type EvalResult,
} from './model';
import { innermostRowOwner, normalizeToWildcard, ROW_WILDCARD, rowScopeForPath } from './path';
import { PositionSite, type PositionReader } from './position-readers';
import { IFunctionRegistry } from './registry';
import { createEvalRuntimeContext } from './runtime-clock';
import type { ExpressionBindings } from './schema-analyzer';
import { cloneValueNode, bindsValidationValue, bindExpression, indexedArrayBase } from './schema-validator';
import { nodeEquals } from './transaction';
import { TransactionSession } from './transaction-session';
import {
  type VisibilityEvaluatorResolver,
  type VisibilityEvaluation,
  buildScopedEvaluationContextForPath,
  evaluateFieldVisibility,
} from './visibility-runtime';

export interface ActiveTransactionTrace {
  readonly startMs: number;
  readonly triggeredPaths: Set<string>;
  readonly executionPlan: string[];
  readonly evaluatedPaths: string[];
  skippedNoOpCount: number;
  readonly visibilityErrors: EvalError[];
}

export class EngineEvaluation {
  readonly precision: PrecisionResolver;
  readonly #evaluator: Evaluator;
  #decimalEvaluator: Evaluator | null = null;
  #committedFailureCauses: Map<string, readonly string[]> | undefined;
  #committedVisibilityFailureCauses: Map<string, readonly string[]> | undefined;
  readonly #evalRuntime: EvalRuntimeContext;
  readonly #resolveVisibilityEvaluator: VisibilityEvaluatorResolver;
  readonly #hiddenResetContext: HiddenResetContext;
  readonly #precisionContext = {
    policy: new PrecisionPolicy(true),
    itemPrefix: undefined as string | undefined,
    getPrecision: (path: string) => {
      const prefix = this.#precisionContext.itemPrefix;
      if (prefix !== undefined) {
        const local = this.model.compiledFields.get(`${prefix}.${path}`);
        if (local) return this.#resolveFieldPrecision(local.field);
      }
      const direct = this.model.compiledFields.get(path);
      if (direct) return this.#resolveFieldPrecision(direct.field);
      return undefined;
    },
  };

  constructor(
    private readonly model: EngineSchema,
    private readonly tx: Pick<
      TransactionSession,
      'activeTrace' | 'blackboard' | 'clockFn' | 'frameManager' | 'transactionCoordinator' | 'inPreview' | 'patterns'
    >,
    private readonly functionRegistry: IFunctionRegistry,
    private readonly observers: ReadonlySet<EngineLifecycleObserver>,
    private readonly maxHiddenResetPasses: number,
    timeZone: string,
  ) {
    this.precision = new PrecisionResolver(model, this.#precisionContext.policy);
    this.#evalRuntime = createEvalRuntimeContext({ clock: this.tx.clockFn, timeZone });
    this.#evaluator = new Evaluator(this.functionRegistry, this.#precisionContext, this.#evalRuntime);
    patternCaches.set(this.#evaluator, this.tx.patterns);
    this.#resolveVisibilityEvaluator = this.#createVisibilityEvaluatorResolver();
    this.#hiddenResetContext = {
      visibilityStore: this.model.visibilityStore,
      tx: this.tx,
      maxHiddenResetPasses: this.maxHiddenResetPasses,
      resolveFieldVisibilityLive: (path) => this.resolveFieldVisibilityLive(path),
      invalidateTxVisibilityCacheFor: (path) => this.#invalidateTxVisibilityCacheFor(path),
      recomputeDependents: (path) => this.#recomputeDependents(path),
      stagePendingValue: (path, node) => this.stagePendingValue(path, node),
    };
  }

  get hasDecimalEvaluator(): boolean {
    return this.#decimalEvaluator !== null;
  }

  clearDecimalEvaluator(): void {
    this.#decimalEvaluator = null;
  }

  clearFailureCauses(): void {
    this.#committedFailureCauses = undefined;
    this.#committedVisibilityFailureCauses = undefined;
  }

  exportFailureCauses():
    | {
        readonly eval?: Map<string, readonly string[]>;
        readonly visibility?: Map<string, readonly string[]>;
      }
    | undefined {
    if (!this.#committedFailureCauses?.size && !this.#committedVisibilityFailureCauses?.size) {
      return undefined;
    }
    return {
      ...(this.#committedFailureCauses?.size ? { eval: new Map(this.#committedFailureCauses) } : {}),
      ...(this.#committedVisibilityFailureCauses?.size
        ? { visibility: new Map(this.#committedVisibilityFailureCauses) }
        : {}),
    };
  }

  restoreFailureCauses(
    saved:
      | {
          readonly eval?: Map<string, readonly string[]>;
          readonly visibility?: Map<string, readonly string[]>;
        }
      | undefined,
  ): void {
    this.#committedFailureCauses = saved?.eval ? new Map(saved.eval) : undefined;
    this.#committedVisibilityFailureCauses = saved?.visibility ? new Map(saved.visibility) : undefined;
  }

  getFailureCauses(path: string, phase?: EvalPhase): readonly string[] | undefined {
    const isVisibility = phase === EvalPhase.Visibility;
    if (this.tx.transactionCoordinator.isActive() && this.tx.frameManager.hasFailureCause(path, isVisibility)) {
      return this.tx.frameManager.readFailureCause(path, isVisibility);
    }
    const committed = isVisibility ? this.#committedVisibilityFailureCauses : this.#committedFailureCauses;
    return committed?.get(path);
  }

  commitFailureCauses(frame: { readonly importedState: boolean }): void {
    const evalOverlay = this.tx.frameManager.takeFailureCauseOverlay(false);
    if (evalOverlay?.size) {
      for (const [path, causes] of evalOverlay) {
        if (causes === undefined) this.#committedFailureCauses?.delete(path);
        else (this.#committedFailureCauses ??= new Map()).set(path, causes);
      }
    }
    const visibilityOverlay = this.tx.frameManager.takeFailureCauseOverlay(true);
    if (visibilityOverlay?.size) {
      for (const [path, causes] of visibilityOverlay) {
        if (causes === undefined) this.#committedVisibilityFailureCauses?.delete(path);
        else (this.#committedVisibilityFailureCauses ??= new Map()).set(path, causes);
      }
    }
    if (this.#committedFailureCauses?.size === 0) this.#committedFailureCauses = undefined;
    if (this.#committedVisibilityFailureCauses?.size === 0) {
      this.#committedVisibilityFailureCauses = undefined;
    }
    if (frame.importedState) {
      if (this.#committedFailureCauses?.size) {
        for (const path of Array.from(this.#committedFailureCauses.keys())) {
          if (this.tx.blackboard.get(path)?.kind !== 'error') {
            this.#committedFailureCauses.delete(path);
          }
        }
        if (this.#committedFailureCauses.size === 0) this.#committedFailureCauses = undefined;
      }
      if (this.#committedVisibilityFailureCauses?.size) {
        for (const path of Array.from(this.#committedVisibilityFailureCauses.keys())) {
          if (!Object.hasOwn(this.model.schema, path)) {
            this.#committedVisibilityFailureCauses.delete(path);
          }
        }
        if (this.#committedVisibilityFailureCauses.size === 0) {
          this.#committedVisibilityFailureCauses = undefined;
        }
      }
    }
  }

  #resolveFailureCausePaths(
    rawOperands: readonly string[] | undefined,
    error: EvalError,
    bindings: ExpressionBindings,
  ): readonly string[] | undefined {
    const candidates =
      rawOperands ??
      (error.code === ErrorCode.EvalUndefinedRuntimeValue && error.dependencyPath !== undefined
        ? [error.dependencyPath]
        : undefined);
    if (!candidates || candidates.length === 0) return undefined;
    const resolved: string[] = [];
    for (const raw of candidates) {
      const idx = bindings.names.indexOf(raw);
      if (idx === -1) return undefined;
      const target = bindings.paths[idx];
      if (!target || target.includes(ROW_WILDCARD)) return undefined;
      if (!resolved.includes(target)) resolved.push(target);
    }
    return resolved.length > 0 ? resolved : undefined;
  }

  #setFailureCause(path: string, causes: readonly string[] | undefined, isVisibility: boolean): void {
    if (this.tx.transactionCoordinator.isActive()) {
      const committed = isVisibility ? this.#committedVisibilityFailureCauses : this.#committedFailureCauses;
      this.tx.frameManager.stageFailureCause(path, causes, isVisibility, committed?.has(path) === true);
      return;
    }
    if (causes === undefined) {
      if (isVisibility) this.#committedVisibilityFailureCauses?.delete(path);
      else this.#committedFailureCauses?.delete(path);
      return;
    }
    if (isVisibility) (this.#committedVisibilityFailureCauses ??= new Map()).set(path, causes);
    else (this.#committedFailureCauses ??= new Map()).set(path, causes);
  }

  createView(
    checkCompiled: () => boolean,
    isFieldVisible: ReadonlyEngineView['isFieldVisible'],
    explain: ReadonlyEngineView['explain'],
  ): ReadonlyEngineView {
    return {
      get isCompiled() {
        return checkCompiled();
      },
      getValue: (path: string) => {
        this.flushDirty(path);
        const node = this.readRawNode(path);
        return node ? cloneValueNode(node) : undefined;
      },
      isFieldVisible,
      explain,
    };
  }

  scheduleField(path: string): void {
    if (this.tx.transactionCoordinator.isActive()) this.markDirty([path]);
    else this.recomputeField(path);
  }

  stagePendingValue(path: string, node: ValueNode): void {
    if (
      node.kind === 'value' &&
      path.includes('.') &&
      (!Object.hasOwn(this.model.schema, path) || !this.model.schema[path]?.rule)
    ) {
      this.model.containers.include(path, this.tx.frameManager.currentFrame());
    }
    this.tx.frameManager.stageValue(path, node);
    this.#invalidateTxVisibilityCacheFor(path);
  }

  stagePendingDeletion(path: string): void {
    this.tx.frameManager.stageDeletion(path);
    this.#setFailureCause(path, undefined, false);
    this.#setFailureCause(path, undefined, true);
    this.#invalidateTxVisibilityCacheFor(path);
  }

  #resolveFieldPrecision(field: WtField | undefined): PrecisionMode | undefined {
    return resolveFieldPrecision(field, this.model.defaultPrecision);
  }

  /** Effective exact decimal runtime options. */
  getDecimalOptions(): DecimalOptions {
    const { maxInputDigits, maxScale, maxIntermediateDigits, maxExponent, divisionScale, roundingMode } =
      this.model.decimalArithmetic;
    return {
      maxInputDigits,
      maxScale,
      maxIntermediateDigits,
      maxExponent,
      divisionScale,
      roundingMode,
    };
  }

  ensureDecimalEvaluator(): Evaluator {
    if (!this.#decimalEvaluator) {
      this.#decimalEvaluator = new Evaluator(
        this.functionRegistry,
        this.#precisionContext,
        this.#evalRuntime,
        this.model.decimalArithmetic,
      );
      patternCaches.set(this.#decimalEvaluator, this.tx.patterns);
    }
    return this.#decimalEvaluator;
  }

  #invalidateTxVisibilityCacheFor(changedPath: string): void {
    if (!this.model.visibilityStore.hasTxCache()) return;
    this.model.visibilityStore.invalidateTxFor(changedPath, this.model.dependencyGraph.getDependents(changedPath));
  }

  readRawNode(path: string): ValueNode | undefined {
    if (this.tx.frameManager.isPendingDeleted(path)) return undefined;
    return this.tx.frameManager.readPendingNode(path) ?? this.tx.blackboard.get(path);
  }

  #resolveEvaluatorForDependencies(
    path: string,
    field: WtField | undefined,
    bindings: ExpressionBindings,
    ast: ASTNode,
  ): Evaluator {
    if (
      this.#decimalEvaluator &&
      (resolveFieldPrecision(field, this.model.defaultPrecision) === PrecisionMode.Decimal ||
        this.precision.isEffectiveDecimalPath(path) ||
        bindings.paths.some((dep) => this.precision.isEffectiveDecimalPath(dep)))
    )
      return this.#decimalEvaluator;
    return field?.precision !== PrecisionMode.Standard && callsDecimal(ast, this.functionRegistry)
      ? this.ensureDecimalEvaluator()
      : this.#evaluator;
  }

  #createVisibilityEvaluatorResolver(): VisibilityEvaluatorResolver {
    return (compiled) => {
      if (!compiled.visibilityBindings || !compiled.visibilityAST?.ok) return this.#evaluator;
      return this.#resolveEvaluatorForDependencies(
        compiled.path,
        compiled.field,
        compiled.visibilityBindings,
        compiled.visibilityAST.node,
      );
    };
  }

  evaluateFieldVisibilityLive(path: string): boolean {
    return this.resolveFieldVisibilityLive(path).visible;
  }

  resolveFieldVisibilityLive(path: string): VisibilityEvaluation {
    const cached = this.model.visibilityStore.getTxCached(path);
    if (cached !== undefined) return cached;

    const field = Object.hasOwn(this.model.schema, path) ? this.model.schema[path] : undefined;
    const compiled = this.model.compiledFields.get(path);
    if (!field?.visibility?.rule || !compiled?.visibilityAST?.ok || !compiled.visibilityBindings) {
      return { visible: !field?.visibility?.rule };
    }

    const context = this.#buildScopedEvaluationContext(path, compiled.visibilityBindings, compiled.rowScope, false);
    const visibilityBindings = compiled.visibilityBindings;
    let error: EvalError | undefined;
    const visible = evaluateFieldVisibility(
      field,
      compiled,
      this.#evaluator,
      context,
      this.#resolveVisibilityEvaluator,
      (rawError) => {
        const operands = takeFailureOperands(rawError);
        const causes = this.#resolveFailureCausePaths(operands, rawError, visibilityBindings);
        this.#setFailureCause(path, causes, true);
        error = this.enrichEvalError(path, rawError, EvalPhase.Visibility);
        this.tx.activeTrace?.visibilityErrors.push(error);
      },
    );
    if (!error) {
      this.#setFailureCause(path, undefined, true);
    }
    const result: VisibilityEvaluation = error ? { visible, error } : { visible };
    this.model.visibilityStore.setTxCached(path, result);
    return result;
  }

  #readNodeForEvaluation(path: string, useEffectiveValues: boolean): ValueNode | undefined {
    const node = this.readRawNode(path);
    if (node === undefined) return undefined;
    const raw =
      node.kind === 'value' &&
      typeof node.value === 'string' &&
      Object.hasOwn(this.model.schema, path) &&
      isDecimalInput(this.model.schema[path], this.model.defaultPrecision)
        ? { ...node, decimal: true as const }
        : node;
    if (!useEffectiveValues || !this.model.visibilityStore.isOmitPath(path)) {
      return raw;
    }
    const visible = this.tx.transactionCoordinator.isActive()
      ? this.evaluateFieldVisibilityLive(path)
      : (this.model.visibilityStore.getCommitted(path) ?? this.evaluateFieldVisibilityLive(path));
    return visible ? raw : { kind: 'value', value: null };
  }

  #buildScopedEvaluationContext(
    path: string,
    bindings: ExpressionBindings,
    scope = rowScopeForPath(path),
    useEffectiveValues: boolean = true,
    ownerOverride?: ValueNode,
  ): Record<string, ValueNode> {
    return buildScopedEvaluationContextForPath({
      path,
      scope,
      bindings,
      schema: this.model.schema,
      wildcardConcretePaths: this.model.wildcardConcretePaths,
      hasCustomRegistry: this.model.hasCustomRegistry,
      positions: this.model.positions,
      getRowKeys: (pattern) => this.model.rowRegistry.getRowKeys(pattern),
      readNode: (concretePath) =>
        ownerOverride && concretePath === path
          ? ownerOverride
          : this.#readNodeForEvaluation(concretePath, useEffectiveValues),
    });
  }

  #resolveRowKeyForPath(path: string): string | undefined {
    if (!path.includes('[')) return undefined;
    const owner = this.model.compiledFields.get(path)?.rowScope?.indices.at(-1) ?? innermostRowOwner(path);
    return owner && this.model.rowRegistry.getRowKey(owner.collectionPath, owner.index);
  }

  enrichEvalError(path: string, rawError: EvalError, phase: EvalPhase): EvalError {
    const rowKey = this.#resolveRowKeyForPath(path);
    const chain: string[] = rawError.dependencyChain ? [...rawError.dependencyChain] : [];
    if (chain.length === 0 && rawError.dependencyPath !== undefined && rawError.dependencyPath !== path) {
      chain.push(rawError.dependencyPath);
    }
    if (chain[chain.length - 1] !== path) {
      chain.push(path);
    }
    return {
      code: rawError.code,
      message: rawError.message,
      ...(rawError.patternProblem !== undefined ? { patternProblem: rawError.patternProblem } : {}),
      path,
      phase,
      dependencyChain: chain,
      ...(rawError.dependencyPath !== undefined ? { dependencyPath: rawError.dependencyPath } : {}),
      ...(rowKey !== undefined ? { rowKey } : {}),
    };
  }

  private recomputeField(path: string): boolean {
    const compiled = this.model.compiledFields.get(path);
    if (!compiled?.ruleAST?.ok || !compiled.ruleBindings) return false;

    const activeTrace = this.tx.activeTrace;
    if (activeTrace !== null) {
      activeTrace.evaluatedPaths.push(path);
    }

    const context = this.#buildScopedEvaluationContext(path, compiled.ruleBindings, compiled.rowScope);
    const previousPrefix = this.#precisionContext.itemPrefix;
    this.#precisionContext.itemPrefix = compiled.rowScope?.itemPrefix;
    let result: EvalResult<EngineValue> & { readonly decimal?: DecimalShape };
    try {
      const decimalEvaluator = this.#decimalEvaluator;
      const selectedEvaluator =
        decimalEvaluator !== null && this.precision.isEffectiveDecimalPath(path) ? decimalEvaluator : this.#evaluator;
      result = selectedEvaluator.evaluate(compiled.ruleAST.node, context);
    } finally {
      this.#precisionContext.itemPrefix = previousPrefix;
    }

    let node: ValueNode;
    if (result.ok) {
      this.#setFailureCause(path, undefined, false);
      node = {
        kind: 'value',
        value: result.value,
        ...(result.decimal ? { decimal: result.decimal } : {}),
      };
    } else {
      const operands = takeFailureOperands(result.error);
      const causes = this.#resolveFailureCausePaths(operands, result.error, compiled.ruleBindings);
      this.#setFailureCause(path, causes, false);
      node = {
        kind: 'error',
        error: this.enrichEvalError(path, result.error, EvalPhase.Evaluate),
      };
    }

    const current = this.readRawNode(path);
    if (nodeEquals(current, node)) {
      if (activeTrace !== null) {
        activeTrace.skippedNoOpCount += 1;
      }
      return false;
    }

    if (this.tx.transactionCoordinator.isActive()) {
      this.stagePendingValue(path, node);
      this.tx.transactionCoordinator.stageNode(path, node);
    } else {
      this.tx.blackboard.set(path, node);
      this.#invalidateTxVisibilityCacheFor(path);
    }
    return true;
  }

  #runRecomputePlan(plan: readonly string[], excludePath?: string, hasDirty = false): void {
    const activeTrace = this.tx.activeTrace;
    const compiledFields = this.model.compiledFields;
    const frameManager = this.tx.frameManager;
    const frame = hasDirty ? frameManager.currentFrame() : undefined;
    if (activeTrace !== null) {
      for (const path of plan) {
        if (path !== excludePath && compiledFields.get(path)?.ruleAST?.ok) {
          activeTrace.executionPlan.push(path);
        }
      }
    }
    for (const path of plan) {
      // A possible consumer becomes necessary only after an upstream change.
      // A targeted read may leave other consumers pending for the next flush.
      if (hasDirty && frameManager.deleteConditionalPath(path)) {
        frameManager.deleteDirtyPath(path);
        continue;
      }
      if (compiledFields.get(path)?.visibilityAST?.ok) {
        frameManager.markAffectedVisibility(path);
      }
      if (path !== excludePath) {
        let changed = this.recomputeField(path);
        if (frame && this.model.positionBindings && this.model.visibilityStore.isOmitPath(path)) {
          const prior = frameManager.readMask(path) ?? this.model.visibilityStore.getCommitted(path);
          const visible = this.evaluateFieldVisibilityLive(path);
          frameManager.setMask(path, visible);
          changed ||= visible !== prior;
        }
        if (changed && hasDirty && frameManager.hasAnyConditionalPath()) {
          for (const target of this.model.dependencyGraph.getDependents(path)) {
            frameManager.deleteConditionalPath(target);
          }
        }
        // A caught read failure must leave the failed path and its successors pending.
        if (hasDirty) frameManager.deleteDirtyPath(path);
      }
    }
  }

  #recomputeDependents(changedPath: string, reboundPaths: readonly string[] = []): readonly string[] {
    const plan = this.model.dependencyGraph.getExecutionPlan([changedPath, ...reboundPaths]);
    this.#runRecomputePlan(plan, changedPath);
    return plan;
  }

  readonly positionChanged: PositionReader = (path, sites, owner, before) => {
    if (sites & PositionSite.Rule || (sites & PositionSite.Visibility && this.model.visibilityStore.isOmitPath(path)))
      this.markDirty([path], true);
    if (sites & PositionSite.Visibility) {
      this.#invalidateTxVisibilityCacheFor(path);
      this.tx.frameManager.markAffectedVisibility(path);
    }
    if (sites & PositionSite.Validation) {
      const frame = this.tx.frameManager.currentFrame();
      if (!frame) return;
      const baseline = (frame.validationRanks ??= new Map());
      const key = `${owner.collectionPath}[${owner.index}]`;
      if (!baseline.has(key)) baseline.set(key, { owner, before });
    }
  };

  markDirty(paths: Iterable<string>, position = false): void {
    const frameManager = this.tx.frameManager;
    if (!frameManager.currentFrame()) return;
    const graph = this.model.dependencyGraph;
    const pending = Array.from(paths);
    const direct = pending.length;
    for (let i = 0; i < pending.length; i++) {
      const path = pending[i];
      if (path === undefined) continue;
      if (frameManager.hasDirtyPath(path)) {
        if (position) {
          if (i < direct) frameManager.deleteConditionalPath(path);
          continue;
        }
        if (!frameManager.deleteConditionalPath(path)) continue;
      }
      if (position && i >= direct) frameManager.addConditionalPath(path);
      frameManager.addDirtyPath(path);
      for (const target of graph.getDependents(path)) pending.push(target);
    }
  }

  // A row edit can change the type of an empty template without a graph
  // edge. Keep the snapshot until a full read or commit. Targeted reads
  // advance only the entries they observe.
  captureCollectionPrecision(mayEnableDecimal = false): Map<string, boolean> | undefined {
    const frameManager = this.tx.frameManager;
    if (!frameManager.currentFrame() || (!mayEnableDecimal && !this.hasDecimalEvaluator)) return;
    const existing = frameManager.getIndexedPrecision();
    if (existing) return existing;
    const captured = this.precision.captureIndexedPrecision(this.observers);
    frameManager.setIndexedPrecision(captured);
    return captured;
  }

  flushDirty(target?: string): void {
    const frameManager = this.tx.frameManager;
    if (!frameManager.currentFrame()) return;
    const previous = frameManager.getIndexedPrecision();
    if (previous) {
      const changed = this.precision.collectChanges(previous, target, (path, before) =>
        frameManager.recordIndexedPrecisionWrite(previous, path, before),
      );
      if (target === undefined) frameManager.setIndexedPrecision(undefined);
      if (changed.length > 0) {
        if (!this.tx.inPreview && this.observers.size) {
          const plan = this.model.dependencyGraph.getExecutionPlan(changed);
          for (const observer of Array.from(this.observers)) observer.onPrecisionChanged?.(plan);
        }
        for (const path of changed) this.markDirty(this.model.dependencyGraph.getDependents(path));
      }
    }
    const dirty = frameManager.getDirtyPaths();
    if (dirty === undefined || dirty.size === 0) return;
    if (typeof target === 'string' && dirty.has(target) === false) return;
    const graph = this.model.dependencyGraph;
    const plan =
      dirty.size === 1
        ? [...dirty]
        : target === undefined
          ? graph.getExecutionPlan([...dirty]).filter((path) => dirty.has(path))
          : getTargetedExecutionPlan(graph, target, dirty);
    this.#runRecomputePlan(plan, undefined, true);
  }

  markCollectionDependentsDirty(collectionPath: string, touchedPaths?: readonly string[]): void {
    const dependencyGraph = this.model.dependencyGraph;
    const affected = new Set<string>();
    if (touchedPaths) {
      for (const path of touchedPaths) {
        for (const dependent of dependencyGraph.getDependents(path)) {
          affected.add(dependent);
        }
        // Removing a parent also removes nested collections, including empty item templates.
        if (Object.hasOwn(this.model.schema, path) === false) {
          for (const target of dependencyGraph.getDependents(path + ROW_WILDCARD)) affected.add(target);
        }
      }
    }

    const normalizedRoot = normalizeToWildcard(collectionPath);
    const wildcardKeys = collectCollectionWildcardKeys(this.model.schema, collectionPath, normalizedRoot);
    for (const wildcardKey of wildcardKeys) {
      for (const dependent of dependencyGraph.getDependents(wildcardKey)) {
        affected.add(dependent);
      }
    }

    this.markDirty(affected);
  }

  applyCompileHiddenResets(): void {
    applyCompileHiddenResets(this.#hiddenResetContext);
  }

  applyHiddenResets(): void {
    applyHiddenResets(this.#hiddenResetContext);
  }

  evaluateFieldExpression(
    path: string,
    ast: ASTNode,
    rawDependencies: readonly string[],
    valueOverride?: EngineValue,
  ): EvalResult<EngineValue> {
    const schema = this.model.schema;
    let ownerOverride: ValueNode | undefined;
    if (valueOverride !== undefined) {
      const field = Object.hasOwn(schema, path) ? schema[path] : undefined;
      const existing = this.readRawNode(path);
      const decimal =
        isDecimalInput(field, this.model.defaultPrecision) && typeof valueOverride === 'string'
          ? true
          : overrideDecimalShape(
              valueOverride,
              existing?.kind === 'value' ? existing.value : undefined,
              existing?.kind === 'value' ? existing.decimal : undefined,
              field?.rule !== undefined && this.precision.isEffectiveDecimalPath(path)
                ? this.model.decimalArithmetic
                : undefined,
            );
      ownerOverride = {
        kind: 'value',
        value: valueOverride,
        ...(decimal ? { decimal } : {}),
      };
    }
    // The owning path is already absolute. Resolve only the names in the expression.
    const compiled = this.model.compiledFields.get(path);
    const scope = compiled?.rowScope ?? rowScopeForPath(path);
    const bindings = bindExpression(
      path,
      rawDependencies,
      schema,
      scope,
      scope.itemPrefix !== undefined && this.model.mayReadRowScope(ast),
      this.model.positionBindings,
    );
    const context = this.#buildScopedEvaluationContext(path, bindings, scope, true, ownerOverride);
    if (
      bindsValidationValue(path, schema) &&
      rawDependencies.some((dep) => dep === 'value' || indexedArrayBase(dep) === 'value')
    ) {
      const value = ownerOverride ?? this.#readNodeForEvaluation(path, true);
      if (value?.kind === 'value') context['value'] = value;
    }
    const selectedEvaluator = this.#resolveEvaluatorForDependencies(path, compiled?.field, bindings, ast);
    return selectedEvaluator.evaluate(ast, context);
  }
}
