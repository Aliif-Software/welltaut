import { EvalPhase } from '../constants';
import {
  type DependencyGraph,
  INDEXED_DEPENDENCIES,
  extractDependencies,
  wildcardPatternToRegex,
} from '../graph/dependency-graph';
import type { ASTNode, ParseResult } from '../parser/ast';
import type { Evaluator } from '../parser/evaluator';
import type { PrecisionPolicy } from '../precision';
import { DecimalError, type DecimalArithmetic } from '../precision/big-decimal';
import { isDecimalInput } from '../precision/decimal-input';
import { collectCollectionWildcardKeys } from './collection-runtime';
import type { EngineLifecycleObserver } from './engine-internal';
import {
  type WtField,
  type WtSchema,
  type EngineValue,
  type DecimalShape,
  type EvalError,
  type EvalResult,
  type IBlackboard,
  PrecisionMode,
  type ValueNode,
} from './model';
import {
  canonicalizeItemDependencies,
  canonicalizeSingleDependency,
  indexedArrayBase,
  isRuntimeScopedBinding,
} from './schema-validator';
import {
  type TransactionCoordinator,
  type TransactionFrameManager,
  nodeEquals,
} from './transaction';
import {
  type CompiledField,
  type VisibilityEvaluatorResolver,
  type VisibilityEvaluation,
  type VisibilityStateStore,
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

export interface EnginePrecisionState {
  readonly policy: PrecisionPolicy;
  ownerPath: string | undefined;
  readonly getPrecision: (path: string) => PrecisionMode | undefined;
}

export interface EngineEvaluationRuntime {
  readonly getSchema: () => WtSchema;
  readonly getCompiledFields: () => Map<string, CompiledField>;
  readonly getDependencyGraph: () => DependencyGraph;
  readonly blackboard: IBlackboard;
  readonly visibilityStore: VisibilityStateStore;
  readonly frameManager: TransactionFrameManager;
  readonly transactionCoordinator: TransactionCoordinator;
  readonly getWildcardConcretePaths: () => Map<string, Set<string>>;
  readonly effectiveDecimalCache: Map<string, boolean>;
  readonly hasWildcardPrecisionOverride: (normalizedWildcardPath: string) => boolean;
  readonly evaluator: Evaluator;
  readonly parseExpression: (expression: string) => ParseResult;
  readonly getDecimalEvaluator: () => Evaluator | null;
  readonly decimalArithmetic: DecimalArithmetic;
  readonly precisionContext: EnginePrecisionState;
  readonly defaultPrecision: PrecisionMode | undefined;
  readonly getActiveTrace: () => ActiveTransactionTrace | null;
  readonly maxHiddenResetPasses: number;
  readonly getRowKey: (collectionPath: string, index: number) => string | undefined;
  readonly stagePendingValue: (path: string, node: ValueNode) => void;
}

export function resolveFieldPrecision(
  field: WtField | undefined,
  defaultPrecision: PrecisionMode | undefined,
): PrecisionMode | undefined {
  return field?.precision ?? defaultPrecision;
}

export function invalidateTxVisibilityCacheFor(
  rt: EngineEvaluationRuntime,
  changedPath: string,
): void {
  rt.visibilityStore.invalidateTxFor(
    changedPath,
    rt.getDependencyGraph().getDependents(changedPath),
  );
}

export function readRawNode(rt: EngineEvaluationRuntime, path: string): ValueNode | undefined {
  if (rt.frameManager.isPendingDeleted(path)) return undefined;
  return rt.frameManager.readPendingNode(path) ?? rt.blackboard.get(path);
}

const CONCRETE_INDEX_PATTERN = /\[\d+\]/g;
const INDEX_SEGMENT_SEPARATOR = /\[(?:\*|\d+)\]\./g;
const WILDCARD_INDEX_TOKEN = '[*]';

function walkItemSchemaField(
  collectionField: WtField | undefined,
  tailSegments: readonly string[],
): WtField | undefined {
  let current = collectionField;
  for (const segment of tailSegments) {
    const itemSchema: WtSchema | undefined = current?.collection?.itemSchema;
    if (!segment || !itemSchema || !Object.hasOwn(itemSchema, segment)) {
      return undefined;
    }
    current = itemSchema[segment];
  }
  return current;
}

function findWildcardTemplateField(
  schema: Readonly<WtSchema>,
  path: string,
  predicate: (templateField: WtField) => boolean,
  stopAtNearestAncestor = false,
): WtField | undefined {
  if (!path.includes('[')) return undefined;
  const separatorMatches = Array.from(path.matchAll(INDEX_SEGMENT_SEPARATOR));
  for (let i = separatorMatches.length - 1; i >= 0; i -= 1) {
    const match = separatorMatches[i];
    if (!match || match.index === undefined) continue;
    const collectionKey = path.slice(0, match.index);
    if (!collectionKey || collectionKey.includes(WILDCARD_INDEX_TOKEN)) continue;
    if (!Object.hasOwn(schema, collectionKey)) continue;
    const tail = path.slice(match.index + match[0].length);
    const templateField = walkItemSchemaField(
      schema[collectionKey],
      tail.split(INDEX_SEGMENT_SEPARATOR),
    );
    if (templateField !== undefined && predicate(templateField)) {
      return templateField;
    }
    if (stopAtNearestAncestor) return undefined;
  }
  return undefined;
}

export function resolveWildcardTemplateField(
  schema: Readonly<WtSchema>,
  path: string,
  options?: { readonly stopAtNearestAncestor?: boolean },
): WtField | undefined {
  return findWildcardTemplateField(schema, path, () => true, options?.stopAtNearestAncestor);
}

export function normalizeWildcardPath(path: string): string {
  return path.replace(CONCRETE_INDEX_PATTERN, WILDCARD_INDEX_TOKEN);
}

export function hasConcreteRowPrecisionOverride(
  schema: WtSchema,
  path: string,
  field: WtField,
): boolean {
  return (
    findWildcardTemplateField(
      schema,
      path,
      (templateField) =>
        field.precision !== templateField.precision || field.rule !== templateField.rule,
    ) !== undefined
  );
}

type DecimalResolution = { readonly value: boolean; readonly complete: boolean };

function resolveEmptyWildcardDecimal(
  rt: EngineEvaluationRuntime,
  path: string,
  templateField: WtField | undefined,
  visiting: Set<string>,
): DecimalResolution {
  const standard = { value: false, complete: true };
  if (!templateField || templateField.precision === PrecisionMode.Standard) return standard;
  if (resolveFieldPrecision(templateField, rt.defaultPrecision) === PrecisionMode.Decimal) {
    return { value: true, complete: true };
  }
  if (!rt.precisionContext.policy.promotionEnabled || !templateField.rule) return standard;
  const parsed = rt.parseExpression(templateField.rule);
  if (!parsed.ok) return standard;

  // A missing row has no compiled field. Bind its dependencies in the template's row scope.
  const indices = Array.from(path.matchAll(/\[(?:\*|\d+)\](?=\.)/g));
  const row = indices.at(-1);
  if (row?.index === undefined) return standard;
  const prefix = path.slice(0, row.index + row[0].length);
  const schema = rt.getSchema();
  let complete = true;
  for (const dep of extractDependencies(parsed.node)) {
    if (isRuntimeScopedBinding(dep)) continue;
    const base = dep.split('[', 1)[0];
    const local = resolveWildcardTemplateField(schema, `${prefix}.${base}`, {
      stopAtNearestAncestor: true,
    });
    const resolved = dep.startsWith('$')
      ? canonicalizeSingleDependency(path, dep, indices, undefined, schema)
      : local
        ? `${prefix}.${dep}`
        : dep;
    const outcome = evaluateEffectiveDecimalPath(
      rt,
      indexedArrayBase(resolved) ?? resolved,
      visiting,
    );
    if (outcome.value) return outcome;
    if (!outcome.complete) complete = false;
  }
  return { value: false, complete };
}

function resolveWildcardEffectiveDecimal(
  rt: EngineEvaluationRuntime,
  path: string,
  visiting: Set<string>,
): DecimalResolution {
  const normalizedKey = normalizeWildcardPath(path);
  const templateField = resolveWildcardTemplateField(rt.getSchema(), path);

  // Per-wildcard O(1) fast path applies only when no concrete row overrides this wildcard column
  // and the column's precision cannot vary across rows via transitive rule dependencies.
  if (templateField !== undefined && !rt.hasWildcardPrecisionOverride(normalizedKey)) {
    if (templateField.precision === PrecisionMode.Standard) {
      return { value: false, complete: true };
    }
    if (resolveFieldPrecision(templateField, rt.defaultPrecision) === PrecisionMode.Decimal) {
      return { value: true, complete: true };
    }
    if (!rt.precisionContext.policy.promotionEnabled || templateField.rule === undefined) {
      return { value: false, complete: true };
    }
  }

  const concretePaths = rt.getWildcardConcretePaths().get(normalizedKey);
  if (!concretePaths || concretePaths.size === 0) {
    return resolveEmptyWildcardDecimal(rt, path, templateField, visiting);
  }
  const matcher = path === normalizedKey ? null : wildcardPatternToRegex(path);
  let matchedAny = false;
  let complete = true;
  for (const concretePath of concretePaths) {
    if (matcher && !matcher.test(concretePath)) continue;
    matchedAny = true;
    const outcome = evaluateEffectiveDecimalPath(rt, concretePath, visiting);
    if (outcome.value) return { value: true, complete: true };
    if (!outcome.complete) complete = false;
  }
  if (!matchedAny) {
    return resolveEmptyWildcardDecimal(rt, path, templateField, visiting);
  }
  return { value: false, complete };
}

function evaluateEffectiveDecimalPath(
  rt: EngineEvaluationRuntime,
  path: string,
  visiting: Set<string>,
): DecimalResolution {
  const cached = rt.effectiveDecimalCache.get(path);
  if (cached !== undefined) {
    return { value: cached, complete: true };
  }
  if (visiting.has(path)) {
    return { value: false, complete: false };
  }
  visiting.add(path);
  try {
    if (path.includes(WILDCARD_INDEX_TOKEN)) {
      const outcome = resolveWildcardEffectiveDecimal(rt, path, visiting);
      if (outcome.complete) {
        rt.effectiveDecimalCache.set(path, outcome.value);
      }
      return outcome;
    }

    const compiled = rt.getCompiledFields().get(path);
    if (!compiled) {
      const base = indexedArrayBase(path);
      if (base !== undefined) {
        return evaluateEffectiveDecimalPath(rt, base, visiting);
      }
      // A partial wildcard can reference an ancestor row before it is materialized.
      const template = resolveWildcardTemplateField(rt.getSchema(), path, {
        stopAtNearestAncestor: true,
      });
      const outcome = resolveEmptyWildcardDecimal(rt, path, template, visiting);
      if (outcome.complete) rt.effectiveDecimalCache.set(path, outcome.value);
      return outcome;
    }
    if (compiled.field.precision === PrecisionMode.Standard) {
      rt.effectiveDecimalCache.set(path, false);
      return { value: false, complete: true };
    }
    if (resolveFieldPrecision(compiled.field, rt.defaultPrecision) === PrecisionMode.Decimal) {
      rt.effectiveDecimalCache.set(path, true);
      return { value: true, complete: true };
    }
    if (!rt.precisionContext.policy.promotionEnabled || !compiled.ruleAST?.ok) {
      rt.effectiveDecimalCache.set(path, false);
      return { value: false, complete: true };
    }
    const rawDeps = compiled.rawRuleDependencies ?? [];
    if (rawDeps.length === 0) {
      rt.effectiveDecimalCache.set(path, false);
      return { value: false, complete: true };
    }
    const deps = canonicalizeItemDependencies(path, [...rawDeps], rt.getSchema());
    let complete = true;
    for (const dep of deps) {
      const outcome = evaluateEffectiveDecimalPath(rt, dep, visiting);
      if (outcome.value) {
        rt.effectiveDecimalCache.set(path, true);
        return { value: true, complete: true };
      }
      if (!outcome.complete) complete = false;
    }
    if (complete) {
      rt.effectiveDecimalCache.set(path, false);
    }
    return { value: false, complete };
  } finally {
    visiting.delete(path);
  }
}

export function isEffectiveDecimalPath(rt: EngineEvaluationRuntime, path: string): boolean {
  const cached = rt.effectiveDecimalCache.get(path);
  if (cached !== undefined) return cached;
  return evaluateEffectiveDecimalPath(rt, path, new Set<string>()).value;
}

/**
 * Wildcards and missing concrete rows have no graph edges from a template's dependencies. A
 * metadata edit or a row change in another collection can still change their precision.
 */
export function captureIndexedPrecision(
  rt: EngineEvaluationRuntime,
  observers: ReadonlySet<EngineLifecycleObserver>,
): Map<string, boolean> {
  const precisions = new Map<string, boolean>();
  const compiled = rt.getCompiledFields();
  const capture = (dependencies: Iterable<string>) => {
    for (const dependency of dependencies) {
      if (compiled.has(dependency) || precisions.has(dependency)) continue;
      precisions.set(dependency, isEffectiveDecimalPath(rt, dependency));
    }
  };
  capture(rt.getDependencyGraph()[INDEXED_DEPENDENCIES]());
  for (const observer of Array.from(observers)) {
    if (observer.getValidationIndexedDependencies)
      capture(observer.getValidationIndexedDependencies());
  }
  return precisions;
}

function hasDecimalDependency(
  rt: EngineEvaluationRuntime,
  path: string,
  rawDeps: readonly string[],
): boolean {
  if (rawDeps.length === 0) return false;
  const deps = canonicalizeItemDependencies(path, [...rawDeps], rt.getSchema());
  for (const dep of deps) {
    if (isEffectiveDecimalPath(rt, dep)) return true;
  }
  return false;
}

function resolveEvaluatorForDependencies(
  rt: EngineEvaluationRuntime,
  path: string,
  field: WtField | undefined,
  rawDeps: readonly string[],
): Evaluator {
  const decimalEvaluator = rt.getDecimalEvaluator();
  if (!decimalEvaluator) return rt.evaluator;
  if (
    resolveFieldPrecision(field, rt.defaultPrecision) === PrecisionMode.Decimal ||
    isEffectiveDecimalPath(rt, path)
  ) {
    return decimalEvaluator;
  }
  return hasDecimalDependency(rt, path, rawDeps) ? decimalEvaluator : rt.evaluator;
}

export function createVisibilityEvaluatorResolver(
  rt: EngineEvaluationRuntime,
): VisibilityEvaluatorResolver {
  return (compiled) => {
    if (!rt.getDecimalEvaluator()) return rt.evaluator;
    if (resolveFieldPrecision(compiled.field, rt.defaultPrecision) === PrecisionMode.Decimal) {
      return rt.getDecimalEvaluator() ?? rt.evaluator;
    }
    if (!compiled.visibilityAST?.ok) return rt.evaluator;
    const rawDeps =
      compiled.rawVisibilityDependencies ?? extractDependencies(compiled.visibilityAST.node);
    return resolveEvaluatorForDependencies(rt, compiled.path, compiled.field, rawDeps);
  };
}

function evaluateFieldVisibilityLive(
  rt: EngineEvaluationRuntime,
  path: string,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
): boolean {
  return resolveFieldVisibilityLive(rt, path, resolveVisibilityEvaluator).visible;
}

export function resolveFieldVisibilityLive(
  rt: EngineEvaluationRuntime,
  path: string,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
): VisibilityEvaluation {
  const cached = rt.visibilityStore.getTxCached(path);
  if (cached !== undefined) return cached;

  const field = rt.getSchema()[path];
  const compiled = rt.getCompiledFields().get(path);
  if (!field?.visibility?.rule || !compiled?.visibilityAST?.ok) {
    return { visible: !field?.visibility?.rule };
  }

  const context = buildScopedEvaluationContext(
    rt,
    path,
    compiled.rawVisibilityDependencies ?? [],
    resolveVisibilityEvaluator,
    false,
  );
  let error: EvalError | undefined;
  const visible = evaluateFieldVisibility(
    field,
    compiled,
    rt.evaluator,
    context,
    resolveVisibilityEvaluator,
    (rawError) => {
      error = enrichEvalError(rt, path, rawError, EvalPhase.Visibility);
      rt.getActiveTrace()?.visibilityErrors.push(error);
    },
  );
  const result: VisibilityEvaluation = error ? { visible, error } : { visible };
  rt.visibilityStore.setTxCached(path, result);
  return result;
}

export function readNodeForEvaluation(
  rt: EngineEvaluationRuntime,
  path: string,
  useEffectiveValues: boolean,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
): ValueNode | undefined {
  const node = readRawNode(rt, path);
  if (node === undefined) return undefined;
  const raw =
    node.kind === 'value' &&
    typeof node.value === 'string' &&
    isDecimalInput(rt.getSchema()[path], rt.defaultPrecision)
      ? { ...node, decimal: true as const }
      : node;
  if (!useEffectiveValues || !rt.visibilityStore.isOmitPath(path)) {
    return raw;
  }
  const visible = rt.transactionCoordinator.isActive()
    ? evaluateFieldVisibilityLive(rt, path, resolveVisibilityEvaluator)
    : (rt.visibilityStore.getCommitted(path) ??
      evaluateFieldVisibilityLive(rt, path, resolveVisibilityEvaluator));
  return visible ? raw : { kind: 'value', value: null };
}

export function buildScopedEvaluationContext(
  rt: EngineEvaluationRuntime,
  path: string,
  rawDeps: readonly string[],
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
  useEffectiveValues: boolean = true,
): Record<string, ValueNode> {
  return buildScopedEvaluationContextForPath({
    path,
    rawDeps,
    schema: rt.getSchema(),
    wildcardConcretePaths: rt.getWildcardConcretePaths(),
    readNode: (concretePath) =>
      readNodeForEvaluation(rt, concretePath, useEffectiveValues, resolveVisibilityEvaluator),
  });
}

function resolveRowKeyForPath(rt: EngineEvaluationRuntime, path: string): string | undefined {
  if (!path.includes('[')) return undefined;
  const match = path.match(/^(.+)\[(\d+)\]\./);
  if (!match?.[1] || !match[2]) return undefined;
  return rt.getRowKey(match[1], Number(match[2]));
}

export function enrichEvalError(
  rt: EngineEvaluationRuntime,
  path: string,
  rawError: EvalError,
  phase: EvalPhase,
): EvalError {
  const rowKey = resolveRowKeyForPath(rt, path);
  const chain: string[] = rawError.dependencyChain ? [...rawError.dependencyChain] : [];
  if (
    chain.length === 0 &&
    rawError.dependencyPath !== undefined &&
    rawError.dependencyPath !== path
  ) {
    chain.push(rawError.dependencyPath);
  }
  if (chain[chain.length - 1] !== path) {
    chain.push(path);
  }
  return {
    code: rawError.code,
    message: rawError.message,
    path,
    phase,
    dependencyChain: chain,
    ...(rawError.dependencyPath !== undefined ? { dependencyPath: rawError.dependencyPath } : {}),
    ...(rowKey !== undefined ? { rowKey } : {}),
  };
}

export function recomputeField(
  rt: EngineEvaluationRuntime,
  path: string,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
): void {
  const compiled = rt.getCompiledFields().get(path);
  if (!compiled?.ruleAST?.ok) return;

  const activeTrace = rt.getActiveTrace();
  if (activeTrace !== null) {
    activeTrace.evaluatedPaths.push(path);
  }

  const context = buildScopedEvaluationContext(
    rt,
    path,
    compiled.rawRuleDependencies ?? [],
    resolveVisibilityEvaluator,
    true,
  );
  const previousOwner = rt.precisionContext.ownerPath;
  rt.precisionContext.ownerPath = path;
  let result: EvalResult<EngineValue> & { readonly decimal?: DecimalShape };
  try {
    const decimalEvaluator = rt.getDecimalEvaluator();
    const selectedEvaluator =
      decimalEvaluator !== null && isEffectiveDecimalPath(rt, path)
        ? decimalEvaluator
        : rt.evaluator;
    result = selectedEvaluator.evaluate(compiled.ruleAST.node, context);
  } finally {
    rt.precisionContext.ownerPath = previousOwner;
  }

  const node: ValueNode = result.ok
    ? { kind: 'value', value: result.value, ...(result.decimal ? { decimal: result.decimal } : {}) }
    : { kind: 'error', error: enrichEvalError(rt, path, result.error, EvalPhase.Evaluate) };

  const current = readRawNode(rt, path);
  if (nodeEquals(current, node)) {
    if (activeTrace !== null) {
      activeTrace.skippedNoOpCount += 1;
    }
    return;
  }

  if (rt.transactionCoordinator.isActive()) {
    rt.stagePendingValue(path, node);
    rt.transactionCoordinator.stageNode(path, node);
  } else {
    rt.blackboard.set(path, node);
    invalidateTxVisibilityCacheFor(rt, path);
  }
}

function runRecomputePlan(
  rt: EngineEvaluationRuntime,
  plan: readonly string[],
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
  excludePath?: string,
): void {
  const activeTrace = rt.getActiveTrace();
  const compiledFields = rt.getCompiledFields();
  if (activeTrace !== null) {
    for (const path of plan) {
      if (path !== excludePath && compiledFields.get(path)?.ruleAST?.ok) {
        activeTrace.executionPlan.push(path);
      }
    }
  }
  for (const path of plan) {
    if (compiledFields.get(path)?.visibilityAST?.ok) {
      rt.frameManager.markAffectedVisibility(path);
    }
    if (path !== excludePath) {
      recomputeField(rt, path, resolveVisibilityEvaluator);
    }
  }
}

export function recomputeDependents(
  rt: EngineEvaluationRuntime,
  changedPath: string,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
  reboundPaths: readonly string[] = [],
): readonly string[] {
  const plan = rt.getDependencyGraph().getExecutionPlan([changedPath, ...reboundPaths]);
  runRecomputePlan(rt, plan, resolveVisibilityEvaluator, changedPath);
  return plan;
}

export function recomputeCollectionDependents(
  rt: EngineEvaluationRuntime,
  collectionPath: string,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
  touchedPaths?: readonly string[],
): void {
  const dependencyGraph = rt.getDependencyGraph();
  const affected = new Set<string>();
  if (touchedPaths) {
    for (const path of touchedPaths) {
      for (const dependent of dependencyGraph.getDependents(path)) {
        affected.add(dependent);
      }
    }
  }

  const normalizedRoot = collectionPath.replace(/\[\d+\]/g, '[*]');
  const wildcardKeys = collectCollectionWildcardKeys(
    rt.getSchema(),
    collectionPath,
    normalizedRoot,
  );
  for (const wildcardKey of wildcardKeys) {
    for (const dependent of dependencyGraph.getDependents(wildcardKey)) {
      affected.add(dependent);
    }
  }

  if (affected.size === 0) return;
  const plan = dependencyGraph.getExecutionPlan(Array.from(affected));
  runRecomputePlan(rt, plan, resolveVisibilityEvaluator);
}

export function applyCompileHiddenResets(
  rt: EngineEvaluationRuntime,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
): void {
  if (!rt.visibilityStore.hasResetPaths()) return;
  rt.visibilityStore.withTemporaryTxCache(() => {
    for (let pass = 0; pass < rt.maxHiddenResetPasses; pass++) {
      let changed = false;
      for (const path of rt.visibilityStore.getResetPaths()) {
        const visibility = resolveFieldVisibilityLive(rt, path, resolveVisibilityEvaluator);
        if (visibility.visible || visibility.error) continue;
        const node = rt.blackboard.get(path);
        if (node?.kind === 'value' && node.value !== null) {
          rt.blackboard.set(path, { kind: 'value', value: null });
          invalidateTxVisibilityCacheFor(rt, path);
          recomputeDependents(rt, path, resolveVisibilityEvaluator);
          changed = true;
        }
      }
      if (!changed) break;
    }
  });
}

export function applyHiddenResets(
  rt: EngineEvaluationRuntime,
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
): void {
  if (!rt.visibilityStore.hasResetPaths()) return;
  const frame = rt.frameManager.currentFrame();
  for (let pass = 0; pass < rt.maxHiddenResetPasses; pass++) {
    let changed = false;
    const candidates = rt.visibilityStore.collectResetCandidates(
      frame?.affectedVisibilityPaths,
      rt.frameManager.pendingValuePaths(),
    );
    for (const path of candidates) {
      if (rt.frameManager.isPendingDeleted(path)) continue;
      const visibility = resolveFieldVisibilityLive(rt, path, resolveVisibilityEvaluator);
      if (visibility.visible || visibility.error) continue;
      const current = rt.frameManager.readPendingNode(path) ?? rt.blackboard.get(path);
      if (!current || current.kind !== 'value' || current.value === null) continue;
      const nullNode: ValueNode = { kind: 'value', value: null };
      rt.stagePendingValue(path, nullNode);
      rt.transactionCoordinator.stageNode(path, nullNode);
      recomputeDependents(rt, path, resolveVisibilityEvaluator);
      changed = true;
    }
    if (!changed) break;
  }
}

function overrideDecimalShape(
  value: EngineValue,
  previous: EngineValue | undefined,
  previousShape: DecimalShape | null | undefined,
  inferDecimal: DecimalArithmetic | undefined,
): DecimalShape | undefined {
  if (typeof value === 'string') {
    if (previousShape === true) return true;
    if (!inferDecimal || (previous !== null && previous !== undefined)) return undefined;
    try {
      inferDecimal.parse(value, inferDecimal.maxIntermediateDigits);
      return true;
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return undefined;
    }
  }
  if (!Array.isArray(value)) return undefined;
  const shapes = value.map(
    (entry, index) =>
      overrideDecimalShape(
        entry,
        Array.isArray(previous) ? previous[index] : undefined,
        Array.isArray(previousShape) ? previousShape[index] : undefined,
        inferDecimal,
      ) ?? null,
  );
  return shapes.some((shape) => shape !== null) ? shapes : undefined;
}

export function evaluateFieldExpression(
  rt: EngineEvaluationRuntime,
  path: string,
  ast: ASTNode,
  rawDependencies: readonly string[],
  resolveVisibilityEvaluator: VisibilityEvaluatorResolver,
  valueOverride?: EngineValue,
): EvalResult<EngineValue> {
  const deps = rawDependencies.includes(path) ? [...rawDependencies] : [...rawDependencies, path];
  const context = buildScopedEvaluationContext(rt, path, deps, resolveVisibilityEvaluator, true);
  const schema = rt.getSchema();
  const itemMatch = path.match(/^(.*\[\d+\])\.(.+)$/);
  const siblingValuePath = itemMatch?.[1] !== undefined ? `${itemMatch[1]}.value` : undefined;
  const hasSiblingValue = siblingValuePath !== undefined && Object.hasOwn(schema, siblingValuePath);
  const bindValueAlias = hasSiblingValue
    ? path === siblingValuePath
    : !Object.hasOwn(schema, 'value') || path === 'value';
  if (valueOverride !== undefined) {
    const field = schema[path];
    const existing = readRawNode(rt, path);
    const decimal =
      isDecimalInput(field, rt.defaultPrecision) && typeof valueOverride === 'string'
        ? true
        : overrideDecimalShape(
            valueOverride,
            existing?.kind === 'value' ? existing.value : undefined,
            existing?.kind === 'value' ? existing.decimal : undefined,
            field?.rule !== undefined && isEffectiveDecimalPath(rt, path)
              ? rt.decimalArithmetic
              : undefined,
          );
    const valueNode: ValueNode = {
      kind: 'value',
      value: valueOverride,
      ...(decimal ? { decimal } : {}),
    };
    context[path] = valueNode;
    if (bindValueAlias) {
      context['value'] = valueNode;
    }
    if (itemMatch?.[2]) {
      context[itemMatch[2]] = valueNode;
    }
  } else if (bindValueAlias) {
    const existing = context[path];
    if (existing?.kind === 'value') {
      context['value'] = existing;
    }
  }
  const compiledField = rt.getCompiledFields().get(path)?.field;
  const selectedEvaluator = resolveEvaluatorForDependencies(
    rt,
    path,
    compiledField,
    rawDependencies,
  );
  return selectedEvaluator.evaluate(ast, context);
}
