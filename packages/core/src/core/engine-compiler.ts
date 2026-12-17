import { ErrorCode, FieldMetadataKey } from '../constants';
import { extractDependencies } from '../graph/dependency-graph';
import { Parser } from '../parser/parser';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import {
  collectCollectionRowPaths,
  executeAppendCollectionItem,
  executeRemoveCollectionItem,
} from './collection-runtime';
import type { EngineEvaluation } from './engine-evaluation';
import { type EngineLifecycleObserver } from './engine-internal';
import { resolveFieldPrecision, hasConcreteRowPrecisionOverride } from './engine-precision';
import { EngineSchema } from './engine-schema';
import { type EngineStateBackup } from './engine-state-io';
import { WtProtocolError } from './errors';
import {
  WtSchema,
  WtField,
  ValueNode,
  EngineValue,
  AppendItemCommand,
  RemoveItemCommand,
  PrecisionMode,
} from './model';
import { normalizeToWildcard, type RowScope, rowScopeForPath, rowSegments } from './path';
import type { BindingChange } from './relative-binding-index';
import {
  type SchemaAnalysis,
  type AnalyzedExpression,
  type ExpressionBindings,
} from './schema-analyzer';
import {
  cloneField,
  bindExpression,
  cloneCompiledField,
  indexedDependencySource,
} from './schema-validator';
import {
  setOwnProperty,
  cloneValue,
  type RemovedFieldSnapshot,
  type StructuralUndoOp,
} from './transaction';
import { TransactionSession } from './transaction-session';
import { type CompiledField } from './visibility-runtime';

function toConcreteWildcardKey(path: string): string | undefined {
  if (!path.includes('[')) return undefined;
  const normalized = normalizeToWildcard(path);
  return normalized === path ? undefined : normalized;
}

export function registerWildcardConcretePath(
  wildcardConcretePaths: Map<string, Set<string>>,
  path: string,
): string | undefined {
  const normalized = toConcreteWildcardKey(path);
  if (!normalized) return;
  let bucket = wildcardConcretePaths.get(normalized);
  if (!bucket) {
    bucket = new Set<string>();
    wildcardConcretePaths.set(normalized, bucket);
  }
  bucket.add(path);
  return normalized;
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

function addDependencies(
  bindings: ExpressionBindings,
  schema: Readonly<WtSchema>,
  dependencies: Set<string>,
): void {
  for (const dep of bindings.paths) {
    dependencies.add(dep);
    const source = indexedDependencySource(dep, schema);
    if (source !== undefined) dependencies.add(source);
  }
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

export class EngineCompiler {
  constructor(
    private readonly model: EngineSchema,
    private readonly tx: Pick<
      TransactionSession,
      'blackboard' | 'frameManager' | 'inPreview' | 'transactionCoordinator'
    >,
    private readonly evaluation: Pick<
      EngineEvaluation,
      | 'clearDecimalEvaluator'
      | 'ensureDecimalEvaluator'
      | 'scheduleField'
      | 'stagePendingDeletion'
      | 'stagePendingValue'
    >,
    private readonly lifecycleObservers: ReadonlySet<EngineLifecycleObserver>,
  ) {}

  compileSchemaFields(initializeValues: boolean, analysis?: SchemaAnalysis): void {
    if (analysis?.graph) this.model.dependencyGraph = analysis.graph;
    for (const [path, field] of Object.entries(this.model.schema)) {
      this.compileField(path, field, initializeValues, undefined, analysis);
    }

    if (analysis?.graph === undefined) {
      for (const [wildcardPath, concretePaths] of this.model.wildcardConcretePaths) {
        this.model.dependencyGraph.replaceWildcardEdges(wildcardPath, Array.from(concretePaths));
      }
      this.model.assertAcyclic();
    }
    this.initializePrecision();
  }

  private restoreStateBackup(backup: EngineStateBackup): void {
    this.model.restore(backup);
    this.model.bumpSchemaRevision();
    this.initializePrecision();
    if (!this.tx.inPreview) {
      for (const observer of Array.from(this.lifecycleObservers)) {
        observer.onSchemaRestored?.(this.model.schema, true);
      }
    }
  }

  private notifyLifecycleObservers(notify: (observer: EngineLifecycleObserver) => void): void {
    if (this.tx.inPreview) return;
    for (const observer of Array.from(this.lifecycleObservers)) {
      notify(observer);
    }
  }

  private parseAndCollectDependencies(
    compiled: CompiledField,
    expression: string,
    kind: typeof FieldMetadataKey.Rule | typeof FieldMetadataKey.Visibility,
    dependencies: Set<string>,
    analyzed?: AnalyzedExpression,
  ): {
    parseResult: Extract<ReturnType<Parser['parse']>, { ok: true }>;
    bindings: ExpressionBindings;
  } {
    const parseResult = analyzed
      ? { ok: true as const, node: analyzed.node }
      : this.model.parser.parse(expression);
    if (!parseResult.ok) {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidSyntax,
        `COMPILE_INVALID_SYNTAX: Failed to parse ${kind} at "${compiled.path}": ${parseResult.error.message}`,
      );
    }
    const rawDeps = analyzed?.rawDependencies ?? extractDependencies(parseResult.node);
    const bindings = bindExpression(
      compiled.path,
      rawDeps,
      this.model.schema,
      compiled.rowScope,
      compiled.rowScope !== undefined && this.model.mayReadRowScope(parseResult.node),
    );
    if (analyzed) {
      for (const dep of analyzed.dependencies) dependencies.add(dep);
    } else {
      addDependencies(bindings, this.model.schema, dependencies);
    }
    return { parseResult, bindings };
  }

  private compileField(
    path: string,
    field: WtField,
    initializeValue: boolean = true,
    initialValueOverride?: EngineValue,
    analysis?: SchemaAnalysis,
    rowScope?: RowScope,
  ): CompiledField {
    const analyzed = analysis?.fields.get(path);
    const compiled: CompiledField = {
      path,
      field,
      dependencies: [],
    };
    const dependencies = new Set<string>();
    if ((field.rule || field.visibility?.rule) && path.includes('[')) {
      compiled.rowScope = rowScope ?? rowScopeForPath(path);
    }

    if (field.rule) {
      const parsed = this.parseAndCollectDependencies(
        compiled,
        field.rule,
        FieldMetadataKey.Rule,
        dependencies,
        analyzed?.rule,
      );
      compiled.ruleAST = parsed.parseResult;
      compiled.ruleBindings = parsed.bindings;
    }

    if (field.visibility?.rule) {
      const parsed = this.parseAndCollectDependencies(
        compiled,
        field.visibility.rule,
        FieldMetadataKey.Visibility,
        dependencies,
        analyzed?.visibility,
      );
      compiled.visibilityAST = parsed.parseResult;
      compiled.visibilityBindings = parsed.bindings;
    }

    compiled.dependencies = [...dependencies];
    if (compiled.dependencies.length > 0 && analysis?.graph === undefined) {
      this.model.dependencyGraph.register(path, compiled.dependencies);
    }

    this.model.compiledFields.set(path, compiled);
    this.model.indexRelativeBindings(compiled);
    if (resolveFieldPrecision(field, this.model.defaultPrecision) === PrecisionMode.Decimal) {
      this.evaluation.ensureDecimalEvaluator();
    }
    const normalizedOverrideKey = registerWildcardConcretePath(
      this.model.wildcardConcretePaths,
      path,
    );
    if (
      normalizedOverrideKey !== undefined &&
      hasConcreteRowPrecisionOverride(this.model.schema, path, field)
    ) {
      this.model.overriddenWildcardPaths.add(normalizedOverrideKey);
    }
    this.model.visibilityStore.updateIndexes(path, compiled);

    const decimal = isDecimalInput(field, this.model.defaultPrecision);
    if (decimal && field.value !== undefined) {
      field.value = normalizeDecimalInput(
        field.value,
        this.model.decimalArithmetic,
        ErrorCode.CompileInvalidMetadata,
      );
    }
    const initialValue =
      initialValueOverride !== undefined && decimal
        ? normalizeDecimalInput(
            initialValueOverride,
            this.model.decimalArithmetic,
            ErrorCode.InvalidCommand,
          )
        : initialValueOverride !== undefined
          ? initialValueOverride
          : field.value;
    if (initializeValue && initialValue !== undefined) {
      const node: ValueNode = { kind: 'value', value: cloneValue(initialValue) };
      if (this.tx.transactionCoordinator.isActive()) {
        this.evaluation.stagePendingValue(path, node);
        this.tx.transactionCoordinator.stageNode(path, node);
      } else {
        this.tx.blackboard.set(path, node);
      }
    }

    if (this.model.compiled) {
      this.notifyLifecycleObservers((observer) => observer.onFieldCompiled?.(path, field));
    }
    return compiled;
  }

  recompileField(path: string, field: WtField): void {
    const dependencyGraph = this.model.dependencyGraph;
    const wildcardConcretePaths = this.model.wildcardConcretePaths;
    dependencyGraph.unregister(path);
    this.model.compiledFields.delete(path);
    this.model.relativeBindings.delete(path);
    this.model.visibilityStore.updateIndexes(path, undefined);
    this.compileField(path, field, false);
    const normalizedWildcard = toConcreteWildcardKey(path);
    if (normalizedWildcard !== undefined) {
      dependencyGraph.addWildcardEdge(normalizedWildcard, path);
    }
    dependencyGraph.wireWildcardEdgesForTarget(path, wildcardConcretePaths);
    this.model.visibilityStore.clearTxCache();
    if (field.rule && this.model.compiledFields.get(path)?.ruleAST?.ok) {
      this.evaluation.scheduleField(path);
    }
  }

  /** A single patch can also materialize the ancestor rows of a nested field. */
  rebindAfterFieldDeclaration(declaredPath: string): string[] {
    const first = rowSegments(declaredPath)[0];
    const rowPrefix = first && declaredPath.slice(0, first.end + 1);
    return this.rebindFieldDependencies(
      (path) => path !== declaredPath && (rowPrefix === undefined || path.startsWith(rowPrefix)),
    );
  }

  /**
   * An explicit collection base always shadows its root counterpart, even when empty. With an
   * implicit base (e.g. an order declares groups[0].lines but no groups), the presence of the exact
   * local leaf decides how an indexed name resolves.
   */
  rebindImplicitAncestors(
    collectionPath: string,
    touchedPaths: readonly string[],
  ): string[] | undefined {
    // A row scope and an intervening indexed ancestor require at least two indices.
    if (collectionPath.indexOf('[') === collectionPath.lastIndexOf('[')) return;
    const rows = rowSegments(collectionPath);
    if (rows.some((row, i) => i > 0 && !Object.hasOwn(this.model.schema, row.collectionPath))) {
      return this.rebindFieldDependencies(touchedPaths);
    }
  }

  /** Rebind calculations, visibility and validation against the same set of declarations. */
  rebindFieldDependencies(affected: BindingChange): string[] {
    const schema = this.model.schema;
    const graph = this.model.dependencyGraph;
    const wildcards = this.model.wildcardConcretePaths;
    const changed: string[] = [];
    for (const [path, field] of this.model.relativeBindings.affected(
      this.model.compiledFields,
      affected,
    )) {
      if (field.dependencies.length === 0) continue;
      const deps = new Set<string>();
      let bindingChanged = false;
      // A name can change its binding even when the union of graph edges is unchanged.
      for (const key of ['ruleBindings', 'visibilityBindings'] as const) {
        const previous = field[key];
        if (!previous) continue;
        const bindings = bindExpression(
          path,
          previous.names,
          schema,
          field.rowScope,
          previous.needsRowIndex,
        );
        bindingChanged ||= bindings.paths.some((dep, i) => dep !== previous.paths[i]);
        field[key] = bindings;
        addDependencies(bindings, schema, deps);
      }
      if (
        deps.size === field.dependencies.length &&
        field.dependencies.every((dep) => deps.has(dep))
      ) {
        if (bindingChanged) changed.push(path);
        continue;
      }
      field.dependencies = [...deps];
      graph.register(path, field.dependencies);
      graph.wireWildcardEdgesForTarget(path, wildcards);
      changed.push(path);
    }
    this.notifyLifecycleObservers((observer) => observer.onFieldsDeclared?.(affected));
    return changed;
  }

  initializeComputedValues(): void {
    this.model.visibilityStore.withTemporaryTxCache(() => {
      const compiledFields = this.model.compiledFields;
      const paths = Array.from(compiledFields.values())
        .filter((f) => f.ruleAST?.ok)
        .map((f) => f.path);
      for (const path of this.model.dependencyGraph.getExecutionPlan(paths)) {
        if (compiledFields.get(path)?.ruleAST?.ok) {
          this.evaluation.scheduleField(path);
        }
      }
    });
  }

  private initializePrecision(): void {
    const hasDecimal =
      this.model.defaultPrecision === PrecisionMode.Decimal ||
      schemaHasDecimalField(this.model.schema, this.model.defaultPrecision);
    if (hasDecimal) {
      this.evaluation.ensureDecimalEvaluator();
    } else {
      this.evaluation.clearDecimalEvaluator();
    }
  }

  applyStructuralUndoOp(op: StructuralUndoOp): void {
    if (op.kind === 'fullBackup') {
      this.restoreStateBackup(op.backup);
      return;
    }

    const schema = this.model.schema;
    const compiledFields = this.model.compiledFields;
    const dependencyGraph = this.model.dependencyGraph;
    const wildcardConcretePaths = this.model.wildcardConcretePaths;

    if (op.kind === 'append') {
      for (const path of op.addedPaths) {
        dependencyGraph.unregister(path);
        const wildcardPath = normalizeToWildcard(path);
        dependencyGraph.removeWildcardEdge(wildcardPath, path);
        compiledFields.delete(path);
        this.model.relativeBindings.delete(path);
        delete schema[path];
        this.model.visibilityStore.deletePathIndexes(path);
        unregisterWildcardConcretePath(wildcardConcretePaths, path);
        this.notifyLifecycleObservers((observer) => observer.onFieldRemoved?.(path));
      }
      if (op.didRegisterRow) {
        this.model.rowRegistry.undoAppendRow(
          op.collectionPath,
          op.concreteIndex,
          op.prevMaxIndex,
          op.prevRowKeySeq,
        );
      }
      if (op.addedPaths.length > 0) {
        this.model.bumpSchemaRevision();
        this.rebindImplicitAncestors(op.collectionPath, op.addedPaths);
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
        this.model.indexRelativeBindings(cloned);
        if (cloned.dependencies.length > 0) {
          dependencyGraph.register(entry.path, cloned.dependencies);
        }
        this.model.visibilityStore.updateIndexes(entry.path, cloned);
      }
      registerWildcardConcretePath(wildcardConcretePaths, entry.path);
    }
    for (const entry of op.removedEntries) {
      const wildcardPath = normalizeToWildcard(entry.path);
      dependencyGraph.addWildcardEdge(wildcardPath, entry.path);
      dependencyGraph.wireWildcardEdgesForTarget(entry.path, wildcardConcretePaths);
    }
    for (const entry of op.removedEntries) {
      this.notifyLifecycleObservers((observer) =>
        observer.onFieldCompiled?.(entry.path, entry.field),
      );
    }

    if (op.removedEntries.length > 0) {
      this.model.bumpSchemaRevision();
    }
    this.model.rowRegistry.undoRemoveRow(
      op.collectionPath,
      op.concreteIndex,
      op.removedRowKey,
      op.prevMaxIndex,
      op.removedNestedRows,
    );
    if (op.removedEntries.length > 0)
      this.rebindImplicitAncestors(
        op.collectionPath,
        op.removedEntries.map((entry) => entry.path),
      );
  }

  handleAppendItem(
    command: AppendItemCommand,
    explicitIndex?: number,
    applyDefaults = true,
  ): string[] {
    const schema = this.model.schema;
    const compiledFields = this.model.compiledFields;
    const dependencyGraph = this.model.dependencyGraph;
    const prevRowKeySeq = this.model.rowRegistry.getRowKeySeq();
    const prevMaxIndex = this.model.rowRegistry.getMaxIndex(command.path);
    const nextIndex = explicitIndex !== undefined ? explicitIndex : (prevMaxIndex ?? -1) + 1;
    this.model.assertCollectionIndex(command.path, nextIndex);
    const alreadyExists =
      explicitIndex !== undefined &&
      this.model.rowRegistry.getRowKey(command.path, nextIndex) !== undefined;
    if (!alreadyExists) this.model.assertRowCapacity(command.path);
    const undoOp: Extract<StructuralUndoOp, { readonly kind: 'append' }> = {
      kind: 'append',
      collectionPath: command.path,
      concreteIndex: nextIndex,
      addedPaths: [],
      prevRowKeySeq,
      prevMaxIndex,
      didRegisterRow: false,
    };
    this.tx.frameManager.pushStructuralUndoOp(undoOp);
    // Every field materialized by this append belongs to the same concrete row.
    let rowScope: RowScope | undefined;
    const result = executeAppendCollectionItem(
      command,
      schema,
      compiledFields,
      dependencyGraph,
      this.tx.transactionCoordinator,
      (p, f, initializeValue, initialOverride) => {
        const compiled = this.compileField(
          p,
          f,
          initializeValue,
          initialOverride,
          undefined,
          rowScope,
        );
        rowScope ??= compiled.rowScope;
      },
      (p) => this.evaluation.scheduleField(p),
      nextIndex,
      { useIncrementalWildcards: true, applyDefaults },
      (materializedIndex) => {
        const addedKey = this.model.rowRegistry.registerRow(command.path, materializedIndex);
        if (addedKey !== undefined) {
          undoOp.didRegisterRow = true;
          this.tx.frameManager.recordRowBaseline(command.path, addedKey, undefined);
        }
      },
      this.model.wildcardConcretePaths,
      (insertedPath) => {
        undoOp.addedPaths.push(insertedPath);
      },
    );
    for (const addedPath of result.paths) {
      if (compiledFields.get(addedPath)?.visibilityAST?.ok) {
        this.tx.frameManager.markAffectedVisibility(addedPath);
      }
    }
    this.model.visibilityStore.clearTxCache();
    if (result.paths.length > 0) {
      this.model.bumpSchemaRevision();
    }
    return result.paths;
  }

  handleRemoveItem(
    command: RemoveItemCommand,
    onBeforeRemove?: (rowPaths: readonly string[]) => void,
  ): string[] {
    const schema = this.model.schema;
    const compiledFields = this.model.compiledFields;
    const dependencyGraph = this.model.dependencyGraph;
    const wildcardConcretePaths = this.model.wildcardConcretePaths;
    const collectionField = Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
    const rowPaths = collectionField?.collection?.itemSchema
      ? collectCollectionRowPaths(schema, command.path, command.index, this.model.rowRegistry)
      : [];
    onBeforeRemove?.(rowPaths);
    const removedEntries: RemovedFieldSnapshot[] = [];
    for (const itemPath of rowPaths) {
      const existingField = Object.hasOwn(schema, itemPath) ? schema[itemPath] : undefined;
      if (!existingField) continue;
      const existingCompiled = compiledFields.get(itemPath);
      // Replacing a row at the same index can remove its visibility rule without deleting the path.
      if (existingCompiled?.visibilityAST?.ok)
        this.tx.frameManager.markAffectedVisibility(itemPath);
      removedEntries.push({
        path: itemPath,
        field: cloneField(existingField),
        compiled: existingCompiled ? cloneCompiledField(existingCompiled) : undefined,
      });
    }

    const removedRowKey = this.model.rowRegistry.getRowKey(command.path, command.index);
    const prevMaxIndex = this.model.rowRegistry.getMaxIndex(command.path);
    const removedNestedRows = this.model.rowRegistry.captureNestedRows(command.path, command.index);

    const removedPaths = executeRemoveCollectionItem(
      command,
      schema,
      compiledFields,
      dependencyGraph,
      this.tx.blackboard,
      this.tx.transactionCoordinator,
      true,
      rowPaths,
    );
    if (removedPaths.length === 0 && removedRowKey === undefined) return removedPaths;
    for (const path of removedPaths) {
      this.model.relativeBindings.delete(path);
      this.evaluation.stagePendingDeletion(path);
      this.model.visibilityStore.deletePathIndexes(path);
      unregisterWildcardConcretePath(wildcardConcretePaths, path);
      this.notifyLifecycleObservers((observer) => observer.onFieldRemoved?.(path));
    }
    if (removedRowKey !== undefined) {
      this.tx.frameManager.recordRowBaseline(command.path, removedRowKey, command.index);
    }
    for (const nested of removedNestedRows) {
      for (const [nestedKey, nestedIndex] of nested.rows) {
        this.tx.frameManager.recordRowBaseline(nested.path, nestedKey, nestedIndex);
      }
    }
    this.model.rowRegistry.unregisterRow(command.path, command.index);
    this.tx.frameManager.pushStructuralUndoOp({
      kind: 'remove',
      collectionPath: command.path,
      concreteIndex: command.index,
      removedEntries,
      removedRowKey,
      prevMaxIndex,
      removedNestedRows,
    });
    this.model.visibilityStore.clearTxCache();
    if (removedPaths.length > 0) {
      this.model.bumpSchemaRevision();
    }
    return removedPaths;
  }
}
