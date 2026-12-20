import { ErrorCode } from '../constants';
import { DependencyGraph, extractCalledFunctions } from '../graph/dependency-graph';
import type { ASTNode } from '../parser/ast';
import { Parser } from '../parser/parser';
import { DecimalArithmetic } from '../precision/big-decimal';
import { normalizeDecimalDefaults, isDecimalInput } from '../precision/decimal-input';
import {
  type AuthoringSchema,
  type SchemaTransformOptions,
  SchemaTransform,
  isAuthoringSchema,
} from '../schema';
import { type CollectionLimits, assertRowCounts, assertRowIndex } from './collection-limits';
import { CollectionRowRegistry } from './collection-runtime';
import { ContainerPresence } from './container-presence';
import type { EngineLimits, EngineOptions } from './engine-options';
import { differsFromColumn } from './engine-precision';
import {
  type EngineStateBackup,
  createEngineStateBackup,
  restoreEngineStateBackup,
} from './engine-state-io';
import { WtProtocolError } from './errors';
import { IndexedDependencies } from './indexed-dependencies';
import {
  type IFunctionRegistryView,
  type CompileOptions,
  WtSchema,
  WtField,
  PrecisionMode,
} from './model';
import {
  type RowScope,
  WildcardColumns,
  columnKeys,
  addColumnPath,
  deleteColumnPath,
  rowSegments,
} from './path';
import { PositionReaders } from './position-readers';
import { RelativeBindingIndex } from './relative-binding-index';
import { RowMap } from './row-index';
import { assertCollection } from './row-order';
import { PositionDeclarations } from './schema-analyzer';
import { cloneSchema, validateSchemaDefinition } from './schema-validator';
import { StructuredShape } from './structured-shape';
import { setOwnProperty, type TransactionFrameSavepoint } from './transaction';
import { type CompiledField, VisibilityStateStore } from './visibility-runtime';

export class EngineSchema {
  readonly parser = new Parser();
  dependencyGraph = new DependencyGraph();
  schema: WtSchema = {};
  private finishReplacements?: () => void;
  schemaVersion: string | undefined = undefined;
  compiled = false;
  positionBindings = false;
  compiledFields = new RowMap<string, CompiledField>();
  readonly relativeBindings = new RelativeBindingIndex();
  readonly wildcardConcretePaths = new WildcardColumns();
  readonly indexed = new IndexedDependencies();
  readonly divergent = new Map<string, Set<string>>();
  readonly visibilityStore = new VisibilityStateStore();
  readonly containers = new ContainerPresence();
  readonly shape = new StructuredShape();
  readonly rowRegistry = new CollectionRowRegistry();
  readonly positions = new PositionReaders(this.rowRegistry);
  readonly positionDeclarations = new PositionDeclarations(this.parser);
  schemaRevision = 0;
  readonly hasCustomRegistry: boolean;
  readonly defaultPrecision: PrecisionMode | undefined;
  readonly decimalArithmetic: DecimalArithmetic;

  constructor(
    options: EngineOptions,
    private readonly limits: EngineLimits,
    private readonly invalidatePrecision: () => void,
    readonly registry: IFunctionRegistryView,
  ) {
    this.hasCustomRegistry = options.registry !== undefined;
    this.defaultPrecision = options.defaultPrecision;
    this.decimalArithmetic = new DecimalArithmetic(options.decimal);
  }

  // Repeatedly deleting the same property in a large schema has the same
  // collision cost as Map churn. Once an index is reused in a transaction,
  // keep newly inserted fields separate until the outer frame finishes.
  beginReplacements(): void {
    if (this.finishReplacements) return;
    const base = this.schema;
    const added = new RowMap<string, WtField>();
    const view = new Proxy(base, {
      has(target, key) {
        return (typeof key === 'string' && added.has(key)) || Reflect.has(target, key);
      },
      get(target, key) {
        return typeof key === 'string' && added.has(key)
          ? added.get(key)
          : Reflect.get(target, key);
      },
      getOwnPropertyDescriptor(target, key) {
        if (typeof key === 'string' && added.has(key)) {
          return { value: added.get(key), writable: true, enumerable: true, configurable: true };
        }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      // setOwnProperty uses assignment for every valid schema path (__proto__ is forbidden).
      // If schema writes ever use defineProperty, trap it too so a staged key can't also
      // appear on the base object and be returned twice by ownKeys.
      set(target, key, value: WtField) {
        if (typeof key !== 'string' || Object.hasOwn(target, key))
          return Reflect.set(target, key, value);
        added.set(key, value);
        return true;
      },
      deleteProperty(target, key) {
        return (
          (typeof key === 'string' && added.delete(key)) || Reflect.deleteProperty(target, key)
        );
      },
      ownKeys(target) {
        return [...Reflect.ownKeys(target), ...added.keys()];
      },
    });
    this.schema = view;
    this.finishReplacements = () => {
      delete this.finishReplacements;
      if (this.schema !== view) return;
      for (const [path, field] of added) setOwnProperty(base, path, field);
      this.schema = base;
    };
  }

  finishRowChanges(): void {
    this.finishReplacements?.();
  }

  // A custom lazy function can read ctx.scope directly. Avoid consulting a user's
  // registry ahead of evaluation, including for calls in branches that never run.
  mayReadRowScope(node: ASTNode): boolean {
    return this.hasCustomRegistry && extractCalledFunctions(node).length > 0;
  }

  prepareSchema(
    schemaInput: WtSchema | AuthoringSchema,
    options?: CompileOptions & SchemaTransformOptions,
  ) {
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
      this.registry,
      options?.allowUnresolvedDependencies === true,
      options?.positionBindings,
    );
    const nextSchema = cloneSchema(schema);
    normalizeDecimalDefaults(nextSchema, this.defaultPrecision, this.decimalArithmetic);
    return { schema: nextSchema, schemaVersion: nextSchemaVersion, analysis };
  }

  replaceRuntimeSchema(target: Readonly<WtSchema>): WtSchema {
    const previous = this.schema;
    delete this.finishReplacements;
    this.schema = cloneSchema(target);
    this.bumpSchemaRevision();
    this.clearDependencyIndexes();
    this.visibilityStore.restoreIndexes(new Set(), new Set());
    this.visibilityStore.clearTxCache();
    return previous;
  }

  positionOrderOf(path: string): number | undefined {
    return this.positionBindings ? this.positionDeclarations.orderOf(path) : undefined;
  }

  indexField(field: CompiledField, scope?: RowScope, positionOrder?: number): void {
    if (this.positionBindings) {
      this.positions.index(field);
      this.positionDeclarations.index(field, positionOrder);
    }
    // Backup restoration clones compiled fields and declarations independently.
    this.shape.add(
      field.path,
      scope ? field.field : (this.schema[field.path] ?? field.field),
      this.schema,
      scope,
    );
    this.indexColumns(field, scope);
    this.indexed.materialize(field.path);
    this.indexed.add(field.dependencies, this.schema);
    const prefix = field.rowScope?.itemPrefix;
    if (!prefix) return;
    if (field.ruleBindings)
      this.relativeBindings.add(field.path, prefix, field.ruleBindings.names, this.schema);
    if (field.visibilityBindings)
      this.relativeBindings.add(field.path, prefix, field.visibilityBindings.names, this.schema);
  }

  indexColumns(field: CompiledField, scope = field.rowScope): void {
    if (!field.path.includes('[')) return;
    for (const key of columnKeys(field.path, scope?.indices)) {
      addColumnPath(this.wildcardConcretePaths, key, field.path);
      if (differsFromColumn(this.schema, key, field))
        addColumnPath(this.divergent, key, field.path);
      else deleteColumnPath(this.divergent, key, field.path);
    }
  }

  removeField(path: string, replacing = false): void {
    const field = this.compiledFields.get(path);
    if (field && this.positionBindings) {
      this.positions.index(field, true);
      this.positionDeclarations.remove(path, replacing);
    }
    if (field) this.indexed.remove(field.dependencies);
    this.indexed.dematerialize(path);
    this.relativeBindings.delete(path);
    // Preserve declaration and column order across recompilation and backup restoration.
    if (replacing) return;
    this.compiledFields.delete(path);
    this.rowRegistry.trackField(path, undefined, field?.rowScope);
    const columns = columnKeys(path, field?.rowScope?.indices);
    const wildcard = columns.at(-1);
    if (wildcard) this.dependencyGraph.removeWildcardEdge(wildcard, path);
    for (const key of columns) {
      deleteColumnPath(this.wildcardConcretePaths, key, path);
      deleteColumnPath(this.divergent, key, path);
    }
  }

  private clearDependencyIndexes(): void {
    this.compiledFields.clear();
    this.relativeBindings.clear();
    this.positions.clear();
    this.positionDeclarations.clear();
    this.shape.clear();
    this.indexed.clear();
    this.divergent.clear();
    this.dependencyGraph = new DependencyGraph();
    this.wildcardConcretePaths.clear();
  }

  clearIndexes(): void {
    delete this.finishReplacements;
    this.clearDependencyIndexes();
    this.invalidatePrecision();
    this.visibilityStore.clear();
    this.rowRegistry.clear();
    this.containers.replace(new Set());
  }

  restore(backup: EngineStateBackup): void {
    const restored = restoreEngineStateBackup(backup, this.rowRegistry, this.visibilityStore);
    delete this.finishReplacements;
    this.schema = restored.schema;
    this.compiledFields = restored.compiledFields;
    this.relativeBindings.clear();
    this.positions.clear();
    this.positionDeclarations.clear();
    this.shape.clear();
    this.indexed.clear();
    this.wildcardConcretePaths.clear();
    this.divergent.clear();
    for (const field of this.compiledFields.values()) this.indexField(field);
    this.dependencyGraph = restored.dependencyGraph;
  }

  savePreview(): () => void {
    const savedRowKeySeq = this.rowRegistry.getRowKeySeq();
    const savedSchemaRevision = this.schemaRevision;
    return () => {
      this.rowRegistry.setRowKeySeq(savedRowKeySeq);
      this.schemaRevision = savedSchemaRevision;
    };
  }

  assertAcyclic(): void {
    const cycles = this.dependencyGraph.detectCycles();
    if (cycles.length > 0) {
      throw new WtProtocolError(
        ErrorCode.CompileCycleDetected,
        `COMPILE_CYCLE_DETECTED: Cycles detected: ${cycles.map((c) => c.join(' -> ')).join(', ')}`,
      );
    }
  }

  planReboundFields(changed: string[], touchedPaths?: readonly string[]): string[] {
    if (!touchedPaths) {
      // A partial restore can add declarations across multiple collections.
      this.assertAcyclic();
      return this.dependencyGraph.getExecutionPlan(changed);
    }

    try {
      // A new row formula can close a separate cycle. Keep it out of the
      // rebound readers' plan so validation receives the same invalidations.
      const added = touchedPaths.filter((path) => this.dependencyGraph.hasPath(path));
      if (added.length > 0) this.dependencyGraph.getExecutionPlan(added);
      return this.dependencyGraph.getExecutionPlan(changed);
    } catch (error) {
      // The topological sort detects the cycle. Only failures need the full diagnostic.
      if (error instanceof WtProtocolError && error.code === ErrorCode.CompileCycleDetected) {
        this.assertAcyclic();
      }
      throw error;
    }
  }

  getPresentationRows(path: string) {
    assertCollection(this.schema, path, 'getPresentationRows');
    return this.rowRegistry.getPresentationRows(path);
  }

  assertCompiled(): void {
    if (!this.compiled) {
      throw new WtProtocolError(
        ErrorCode.EngineNotCompiled,
        'Engine not compiled. Call compile() first.',
      );
    }
  }

  restoreRevision(revision: number): void {
    if (this.schemaRevision === revision) return;
    this.schemaRevision = revision;
    this.invalidatePrecision();
  }

  bumpSchemaRevision(): void {
    this.schemaRevision += 1;
    this.invalidatePrecision();
  }

  /** Whether writes to this input use canonical decimal strings. */
  isDecimalInput(path: string): boolean {
    return (
      Object.hasOwn(this.schema, path) && isDecimalInput(this.schema[path], this.defaultPrecision)
    );
  }

  /** Reconstruct the structure matching the committed blackboard only on a mid-frame export. */
  committedStructure(
    frames: readonly TransactionFrameSavepoint[],
  ): Pick<EngineSchema, 'schema' | 'rowRegistry'> {
    if (!frames.length) return this;
    const ops = frames.flatMap((frame) => frame.structuralUndoOps);
    if (!ops.length) return this;

    // The earliest full backup already excludes every subsequent edit. Rewind only the
    // preceding row changes on detached maps, leaving the live indexes and journals intact.
    const first = ops.findIndex((op) => op.kind === 'fullBackup');
    const entry = ops[first];
    const backup = entry?.kind === 'fullBackup' ? entry.backup : undefined;
    const schema = { ...(backup?.schema ?? this.schema) };
    const rowRegistry = new CollectionRowRegistry();
    rowRegistry.restoreFromBackup(
      backup?.collectionRows ?? this.rowRegistry.cloneRowsMap(),
      backup?.rowKeySeq ?? this.rowRegistry.getRowKeySeq(),
      schema,
    );
    for (let i = (first < 0 ? ops.length : first) - 1; i >= 0; i--) {
      const op = ops[i];
      if (!op || op.kind === 'fullBackup') continue;
      rowRegistry.undoRowChange(op);
      if (op.kind === 'append') {
        for (const path of op.addedPaths) delete schema[path];
      } else if (op.kind === 'remove') {
        for (const { path, field } of op.removedEntries) setOwnProperty(schema, path, field);
      }
    }
    return { schema, rowRegistry };
  }

  createStateBackup(): EngineStateBackup {
    return createEngineStateBackup({
      schema: this.schema,
      compiledFields: this.compiledFields,
      dependencyGraph: this.dependencyGraph,
      rowRegistry: this.rowRegistry,
      visibilityStore: this.visibilityStore,
    });
  }

  getCollectionLimits(): CollectionLimits {
    const { maxCollectionRows, maxTotalCollectionRows, maxCollectionIndex } = this.limits;
    return { maxCollectionRows, maxTotalCollectionRows, maxCollectionIndex };
  }

  assertRowCapacity(collectionPath: string): void {
    assertRowCounts(
      this.limits,
      collectionPath,
      this.rowRegistry.getRowCount(collectionPath) + 1,
      this.rowRegistry.getTotalRowCount() + 1,
    );
  }

  assertCollectionIndex(collectionPath: string, index: number): void {
    assertRowIndex(collectionPath, index, this.limits.maxCollectionIndex);
  }

  assertCompiledCollectionLimits(): void {
    for (const schemaKey of Object.keys(this.schema)) {
      for (const { collectionPath, index } of rowSegments(schemaKey))
        this.assertCollectionIndex(collectionPath, index);
    }
    let totalRows = 0;
    for (const [collectionPath, rows] of this.rowRegistry.getTrackedCollections()) {
      for (const index of rows.values()) {
        this.assertCollectionIndex(collectionPath, index);
      }
      totalRows += rows.size;
      assertRowCounts(this.limits, collectionPath, rows.size, totalRows);
    }
  }
}
