import { ErrorCode, FieldMetadataKey } from '../constants';
import { type DependencyGraph, extractDependencies } from '../graph/dependency-graph';
import type { Evaluator } from '../parser/evaluator';
import type { Parser } from '../parser/parser';
import type { DecimalArithmetic } from '../precision/big-decimal';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import {
  type CollectionRowRegistry,
  collectCollectionRowPaths,
  executeAppendCollectionItem,
  executeRemoveCollectionItem,
} from './collection-runtime';
import { hasConcreteRowPrecisionOverride, resolveFieldPrecision } from './engine-evaluation';
import type { EngineLifecycleObserver } from './engine-internal';
import type { EngineStateBackup } from './engine-state-io';
import { WtProtocolError } from './errors';
import {
  type AppendItemCommand,
  type WtField,
  type WtSchema,
  type EngineValue,
  type IBlackboard,
  PrecisionMode,
  type RemoveItemCommand,
  type ValueNode,
} from './model';
import { normalizeToWildcard, rowSegments } from './path';
import type { SchemaAnalysis, AnalyzedExpression } from './schema-analyzer';
import {
  canonicalizeItemDependencies,
  cloneCompiledField,
  cloneField,
  indexedDependencySource,
} from './schema-validator';
import {
  type RemovedFieldSnapshot,
  type StructuralUndoOp,
  type TransactionCoordinator,
  type TransactionFrameManager,
  cloneValue,
  setOwnProperty,
} from './transaction';
import type { CompiledField, VisibilityStateStore } from './visibility-runtime';

export interface EngineCompilerRuntime {
  readonly getSchema: () => WtSchema;
  readonly isCompiled: () => boolean;
  readonly isInPreview: () => boolean;
  readonly getCompiledFields: () => Map<string, CompiledField>;
  readonly getDependencyGraph: () => DependencyGraph;
  readonly getWildcardConcretePaths: () => Map<string, Set<string>>;
  readonly parser: Parser;
  readonly blackboard: IBlackboard;
  readonly transactionCoordinator: TransactionCoordinator;
  readonly visibilityStore: VisibilityStateStore;
  readonly rowRegistry: CollectionRowRegistry;
  readonly frameManager: TransactionFrameManager;
  readonly lifecycleObservers: ReadonlySet<EngineLifecycleObserver>;
  readonly defaultPrecision: PrecisionMode | undefined;
  readonly decimalArithmetic: DecimalArithmetic;
  readonly maxCollectionRows: number;
  readonly maxTotalCollectionRows: number;
  readonly maxCollectionIndex: number;
  readonly stagePendingValue: (path: string, node: ValueNode) => void;
  readonly stagePendingDeletion: (path: string) => void;
  readonly recomputeField: (path: string) => void;
  readonly ensureDecimalEvaluator: () => Evaluator;
  readonly clearDecimalEvaluator: () => void;
  readonly restoreStateBackup: (backup: EngineStateBackup) => void;
  readonly bumpSchemaRevision: () => void;
  readonly markWildcardPrecisionOverride: (normalizedWildcardPath: string) => void;
}

function notifyLifecycleObservers(
  rt: EngineCompilerRuntime,
  notify: (observer: EngineLifecycleObserver) => void,
): void {
  if (rt.isInPreview()) return;
  for (const observer of Array.from(rt.lifecycleObservers)) {
    notify(observer);
  }
}

function toConcreteWildcardKey(path: string): string | undefined {
  if (!path.includes('[')) return undefined;
  const normalized = normalizeToWildcard(path);
  return normalized === path ? undefined : normalized;
}

export function registerWildcardConcretePath(
  wildcardConcretePaths: Map<string, Set<string>>,
  path: string,
): void {
  const normalized = toConcreteWildcardKey(path);
  if (!normalized) return;
  let bucket = wildcardConcretePaths.get(normalized);
  if (!bucket) {
    bucket = new Set<string>();
    wildcardConcretePaths.set(normalized, bucket);
  }
  bucket.add(path);
}

export function unregisterWildcardConcretePath(
  wildcardConcretePaths: Map<string, Set<string>>,
  path: string,
): void {
  const normalized = toConcreteWildcardKey(path);
  if (!normalized) return;
  const bucket = wildcardConcretePaths.get(normalized);
  if (!bucket) return;
  bucket.delete(path);
  if (bucket.size === 0) {
    wildcardConcretePaths.delete(normalized);
  }
}

function parseAndCollectDependencies(
  rt: EngineCompilerRuntime,
  path: string,
  expression: string,
  kind: typeof FieldMetadataKey.Rule | typeof FieldMetadataKey.Visibility,
  dependencies: Set<string>,
  analyzed?: AnalyzedExpression,
): { parseResult: Extract<ReturnType<Parser['parse']>, { ok: true }>; rawDeps: string[] } {
  if (analyzed) {
    for (const dep of analyzed.dependencies) dependencies.add(dep);
    return { parseResult: { ok: true, node: analyzed.node }, rawDeps: analyzed.rawDependencies };
  }
  const parseResult = rt.parser.parse(expression);
  if (!parseResult.ok) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidSyntax,
      `COMPILE_INVALID_SYNTAX: Failed to parse ${kind} at "${path}": ${parseResult.error.message}`,
    );
  }
  const rawDeps = extractDependencies(parseResult.node);
  addDependencies(path, rawDeps, rt.getSchema(), dependencies);
  return { parseResult, rawDeps };
}

function addDependencies(
  path: string,
  rawDeps: string[],
  schema: Readonly<WtSchema>,
  dependencies: Set<string>,
): void {
  for (const dep of canonicalizeItemDependencies(path, rawDeps, schema)) {
    dependencies.add(dep);
    const source = indexedDependencySource(dep, schema);
    if (source !== undefined) dependencies.add(source);
  }
}

export function compileField(
  rt: EngineCompilerRuntime,
  path: string,
  field: WtField,
  initializeValue: boolean = true,
  initialValueOverride?: EngineValue,
  analysis?: SchemaAnalysis,
): void {
  const analyzed = analysis?.fields.get(path);
  const compiled: CompiledField = {
    path,
    field,
    dependencies: [],
    rawRuleDependencies: [],
    rawVisibilityDependencies: [],
  };
  const dependencies = new Set<string>();

  if (field.rule) {
    const parsed = parseAndCollectDependencies(
      rt,
      path,
      field.rule,
      FieldMetadataKey.Rule,
      dependencies,
      analyzed?.rule,
    );
    compiled.ruleAST = parsed.parseResult;
    compiled.rawRuleDependencies = parsed.rawDeps;
  }

  if (field.visibility?.rule) {
    const parsed = parseAndCollectDependencies(
      rt,
      path,
      field.visibility.rule,
      FieldMetadataKey.Visibility,
      dependencies,
      analyzed?.visibility,
    );
    compiled.visibilityAST = parsed.parseResult;
    compiled.rawVisibilityDependencies = parsed.rawDeps;
  }

  compiled.dependencies = [...dependencies];
  if (compiled.dependencies.length > 0 && analysis?.graph === undefined) {
    rt.getDependencyGraph().register(path, compiled.dependencies);
  }

  rt.getCompiledFields().set(path, compiled);
  if (resolveFieldPrecision(field, rt.defaultPrecision) === PrecisionMode.Decimal) {
    rt.ensureDecimalEvaluator();
  }
  const normalizedOverrideKey = toConcreteWildcardKey(path);
  if (
    normalizedOverrideKey !== undefined &&
    hasConcreteRowPrecisionOverride(rt.getSchema(), path, field)
  ) {
    rt.markWildcardPrecisionOverride(normalizedOverrideKey);
  }
  rt.visibilityStore.updateIndexes(path, compiled);
  registerWildcardConcretePath(rt.getWildcardConcretePaths(), path);

  const decimal = isDecimalInput(field, rt.defaultPrecision);
  if (decimal && field.value !== undefined) {
    field.value = normalizeDecimalInput(
      field.value,
      rt.decimalArithmetic,
      ErrorCode.CompileInvalidMetadata,
    );
  }
  const initialValue =
    initialValueOverride !== undefined && decimal
      ? normalizeDecimalInput(initialValueOverride, rt.decimalArithmetic, ErrorCode.InvalidCommand)
      : initialValueOverride !== undefined
        ? initialValueOverride
        : field.value;
  if (initializeValue && initialValue !== undefined) {
    const node: ValueNode = { kind: 'value', value: cloneValue(initialValue) };
    if (rt.transactionCoordinator.isActive()) {
      rt.stagePendingValue(path, node);
      rt.transactionCoordinator.stageNode(path, node);
    } else {
      rt.blackboard.set(path, node);
    }
  }

  if (rt.isCompiled()) {
    notifyLifecycleObservers(rt, (observer) => observer.onFieldCompiled?.(path, field));
  }
}

export function recompileField(rt: EngineCompilerRuntime, path: string, field: WtField): void {
  const dependencyGraph = rt.getDependencyGraph();
  const wildcardConcretePaths = rt.getWildcardConcretePaths();
  dependencyGraph.unregister(path);
  rt.getCompiledFields().delete(path);
  rt.visibilityStore.updateIndexes(path, undefined);
  compileField(rt, path, field, false);
  const normalizedWildcard = toConcreteWildcardKey(path);
  if (normalizedWildcard !== undefined) {
    dependencyGraph.addWildcardEdge(normalizedWildcard, path);
  }
  dependencyGraph.wireWildcardEdgesForTarget(path, wildcardConcretePaths);
  rt.visibilityStore.clearTxCache();
  if (field.rule && rt.getCompiledFields().get(path)?.ruleAST?.ok) {
    rt.recomputeField(path);
  }
}

/** A single patch can also materialize the ancestor rows of a nested field. */
export function rebindAfterFieldDeclaration(
  rt: EngineCompilerRuntime,
  declaredPath: string,
): string[] {
  const first = rowSegments(declaredPath)[0];
  const rowPrefix = first && declaredPath.slice(0, first.end + 1);
  return rebindFieldDependencies(
    rt,
    (path) => path !== declaredPath && (rowPrefix === undefined || path.startsWith(rowPrefix)),
  );
}

/** Rebind calculations, visibility and validation against the same set of declarations. */
export function rebindFieldDependencies(
  rt: EngineCompilerRuntime,
  affected: (path: string) => boolean,
): string[] {
  const schema = rt.getSchema();
  const graph = rt.getDependencyGraph();
  const wildcards = rt.getWildcardConcretePaths();
  const changed: string[] = [];
  for (const [path, field] of rt.getCompiledFields()) {
    if (field.dependencies.length === 0 || !affected(path)) continue;
    const deps = new Set<string>();
    addDependencies(path, field.rawRuleDependencies ?? [], schema, deps);
    addDependencies(path, field.rawVisibilityDependencies ?? [], schema, deps);
    if (
      deps.size === field.dependencies.length &&
      field.dependencies.every((dep) => deps.has(dep))
    ) {
      continue;
    }
    field.dependencies = [...deps];
    graph.register(path, field.dependencies);
    graph.wireWildcardEdgesForTarget(path, wildcards);
    changed.push(path);
  }
  notifyLifecycleObservers(rt, (observer) => observer.onFieldsDeclared?.(affected));
  return changed;
}

export function initializeComputedValues(rt: EngineCompilerRuntime): void {
  rt.visibilityStore.withTemporaryTxCache(() => {
    const compiledFields = rt.getCompiledFields();
    const paths = Array.from(compiledFields.values())
      .filter((f) => f.ruleAST?.ok)
      .map((f) => f.path);
    for (const path of rt.getDependencyGraph().getExecutionPlan(paths)) {
      if (compiledFields.get(path)?.ruleAST?.ok) {
        rt.recomputeField(path);
      }
    }
  });
}

function schemaHasDecimalField(
  schema: WtSchema,
  defaultPrecision: PrecisionMode | undefined,
): boolean {
  for (const field of Object.values(schema)) {
    if (resolveFieldPrecision(field, defaultPrecision) === PrecisionMode.Decimal) {
      return true;
    }
    const itemSchema: WtSchema | undefined = field.collection?.itemSchema;
    if (itemSchema !== undefined && schemaHasDecimalField(itemSchema, defaultPrecision)) {
      return true;
    }
  }
  return false;
}

export function initializePrecision(rt: EngineCompilerRuntime): void {
  const hasDecimal =
    rt.defaultPrecision === PrecisionMode.Decimal ||
    schemaHasDecimalField(rt.getSchema(), rt.defaultPrecision);
  if (hasDecimal) {
    rt.ensureDecimalEvaluator();
  } else {
    rt.clearDecimalEvaluator();
  }
}

export function applyStructuralUndoOp(rt: EngineCompilerRuntime, op: StructuralUndoOp): void {
  if (op.kind === 'fullBackup') {
    rt.restoreStateBackup(op.backup);
    return;
  }

  const schema = rt.getSchema();
  const compiledFields = rt.getCompiledFields();
  const dependencyGraph = rt.getDependencyGraph();
  const wildcardConcretePaths = rt.getWildcardConcretePaths();

  if (op.kind === 'append') {
    for (const path of op.addedPaths) {
      dependencyGraph.unregister(path);
      const wildcardPath = normalizeToWildcard(path);
      dependencyGraph.removeWildcardEdge(wildcardPath, path);
      compiledFields.delete(path);
      delete schema[path];
      rt.visibilityStore.deletePathIndexes(path);
      unregisterWildcardConcretePath(wildcardConcretePaths, path);
      notifyLifecycleObservers(rt, (observer) => observer.onFieldRemoved?.(path));
    }
    if (op.didRegisterRow) {
      rt.rowRegistry.undoAppendRow(
        op.collectionPath,
        op.concreteIndex,
        op.prevMaxIndex,
        op.prevRowKeySeq,
      );
    }
    if (op.addedPaths.length > 0) {
      rt.bumpSchemaRevision();
    }
    return;
  }

  // Pass 1 restores all schema entries and static dependency edges before Pass 2 rewires dynamic
  // wildcard edges in both directions and Pass 3 notifies observers with sibling schema entries intact.
  for (const entry of op.removedEntries) {
    setOwnProperty(schema, entry.path, cloneField(entry.field));
    if (entry.compiled) {
      const cloned = cloneCompiledField(entry.compiled);
      compiledFields.set(entry.path, cloned);
      if (cloned.dependencies.length > 0) {
        dependencyGraph.register(entry.path, cloned.dependencies);
      }
      rt.visibilityStore.updateIndexes(entry.path, cloned);
    }
    registerWildcardConcretePath(wildcardConcretePaths, entry.path);
  }
  for (const entry of op.removedEntries) {
    const wildcardPath = normalizeToWildcard(entry.path);
    dependencyGraph.addWildcardEdge(wildcardPath, entry.path);
    dependencyGraph.wireWildcardEdgesForTarget(entry.path, wildcardConcretePaths);
  }
  for (const entry of op.removedEntries) {
    notifyLifecycleObservers(rt, (observer) => observer.onFieldCompiled?.(entry.path, entry.field));
  }

  if (op.removedEntries.length > 0) {
    rt.bumpSchemaRevision();
  }
  rt.rowRegistry.undoRemoveRow(
    op.collectionPath,
    op.concreteIndex,
    op.removedRowKey,
    op.prevMaxIndex,
    op.removedNestedRows,
  );
}

export function handleAppendItem(
  rt: EngineCompilerRuntime,
  command: AppendItemCommand,
  explicitIndex?: number,
  applyDefaults = true,
): string[] {
  const schema = rt.getSchema();
  const compiledFields = rt.getCompiledFields();
  const dependencyGraph = rt.getDependencyGraph();
  const prevRowKeySeq = rt.rowRegistry.getRowKeySeq();
  const prevMaxIndex = rt.rowRegistry.getMaxIndex(command.path);
  const nextIndex = explicitIndex !== undefined ? explicitIndex : (prevMaxIndex ?? -1) + 1;
  if (!Number.isSafeInteger(nextIndex) || nextIndex < 0 || nextIndex > rt.maxCollectionIndex) {
    throw new WtProtocolError(
      ErrorCode.CollectionLimitExceeded,
      `Collection "${command.path}" index ${nextIndex} exceeds allowed range [0, ${rt.maxCollectionIndex}]`,
    );
  }
  const existingRowCount = rt.rowRegistry.getRowCount(command.path);
  const alreadyExists =
    explicitIndex !== undefined && rt.rowRegistry.getRowKey(command.path, nextIndex) !== undefined;
  if (!alreadyExists) {
    if (existingRowCount + 1 > rt.maxCollectionRows) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        `Collection "${command.path}" exceeds maximum rows (${rt.maxCollectionRows})`,
      );
    }
    if (rt.rowRegistry.getTotalRowCount() + 1 > rt.maxTotalCollectionRows) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        `Engine total collection rows exceed maximum (${rt.maxTotalCollectionRows})`,
      );
    }
  }
  const undoOp: Extract<StructuralUndoOp, { readonly kind: 'append' }> = {
    kind: 'append',
    collectionPath: command.path,
    concreteIndex: nextIndex,
    addedPaths: [],
    prevRowKeySeq,
    prevMaxIndex,
    didRegisterRow: false,
  };
  rt.frameManager.pushStructuralUndoOp(undoOp);
  const result = executeAppendCollectionItem(
    command,
    schema,
    compiledFields,
    dependencyGraph,
    rt.transactionCoordinator,
    (p, f, initializeValue, initialOverride) =>
      compileField(rt, p, f, initializeValue, initialOverride),
    (p) => rt.recomputeField(p),
    nextIndex,
    { useIncrementalWildcards: true, applyDefaults },
    (materializedIndex) => {
      const addedKey = rt.rowRegistry.registerRow(command.path, materializedIndex);
      if (addedKey !== undefined) {
        undoOp.didRegisterRow = true;
        rt.frameManager.recordRowBaseline(command.path, addedKey, undefined);
      }
    },
    rt.getWildcardConcretePaths(),
    (insertedPath) => {
      undoOp.addedPaths.push(insertedPath);
    },
  );
  for (const addedPath of result.paths) {
    if (compiledFields.get(addedPath)?.visibilityAST?.ok) {
      rt.frameManager.markAffectedVisibility(addedPath);
    }
  }
  rt.visibilityStore.clearTxCache();
  if (result.paths.length > 0) {
    rt.bumpSchemaRevision();
  }
  return result.paths;
}

export function handleRemoveItem(
  rt: EngineCompilerRuntime,
  command: RemoveItemCommand,
  onBeforeRemove?: (rowPaths: readonly string[]) => void,
): string[] {
  const schema = rt.getSchema();
  const compiledFields = rt.getCompiledFields();
  const dependencyGraph = rt.getDependencyGraph();
  const wildcardConcretePaths = rt.getWildcardConcretePaths();
  const collectionField = Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
  const rowPaths = collectionField?.collection?.itemSchema
    ? collectCollectionRowPaths(schema, command.path, command.index, rt.rowRegistry)
    : [];
  onBeforeRemove?.(rowPaths);
  const removedEntries: RemovedFieldSnapshot[] = [];
  for (const itemPath of rowPaths) {
    const existingField = Object.hasOwn(schema, itemPath) ? schema[itemPath] : undefined;
    if (!existingField) continue;
    const existingCompiled = compiledFields.get(itemPath);
    // Replacing a row at the same index can remove its visibility rule without deleting the path.
    if (existingCompiled?.visibilityAST?.ok) rt.frameManager.markAffectedVisibility(itemPath);
    removedEntries.push({
      path: itemPath,
      field: cloneField(existingField),
      compiled: existingCompiled ? cloneCompiledField(existingCompiled) : undefined,
    });
  }

  const removedRowKey = rt.rowRegistry.getRowKey(command.path, command.index);
  const prevMaxIndex = rt.rowRegistry.getMaxIndex(command.path);
  const removedNestedRows = rt.rowRegistry.captureNestedRows(command.path, command.index);

  const removedPaths = executeRemoveCollectionItem(
    command,
    schema,
    compiledFields,
    dependencyGraph,
    rt.blackboard,
    rt.transactionCoordinator,
    true,
    rowPaths,
  );
  if (removedPaths.length === 0 && removedRowKey === undefined) return removedPaths;
  for (const path of removedPaths) {
    rt.stagePendingDeletion(path);
    rt.visibilityStore.deletePathIndexes(path);
    unregisterWildcardConcretePath(wildcardConcretePaths, path);
    notifyLifecycleObservers(rt, (observer) => observer.onFieldRemoved?.(path));
  }
  if (removedRowKey !== undefined) {
    rt.frameManager.recordRowBaseline(command.path, removedRowKey, command.index);
  }
  for (const nested of removedNestedRows) {
    for (const [nestedKey, nestedIndex] of nested.rows) {
      rt.frameManager.recordRowBaseline(nested.path, nestedKey, nestedIndex);
    }
  }
  rt.rowRegistry.unregisterRow(command.path, command.index);
  rt.frameManager.pushStructuralUndoOp({
    kind: 'remove',
    collectionPath: command.path,
    concreteIndex: command.index,
    removedEntries,
    removedRowKey,
    prevMaxIndex,
    removedNestedRows,
  });
  rt.visibilityStore.clearTxCache();
  if (removedPaths.length > 0) {
    rt.bumpSchemaRevision();
  }
  return removedPaths;
}
