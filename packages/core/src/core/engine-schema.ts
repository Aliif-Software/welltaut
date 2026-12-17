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
import { CollectionRowRegistry } from './collection-runtime';
import type { EngineLimits, EngineOptions } from './engine-options';
import { differsFromColumn } from './engine-precision';
import {
  type EngineStateBackup,
  createEngineStateBackup,
  restoreEngineStateBackup,
} from './engine-state-io';
import { WtProtocolError } from './errors';
import { IndexedDependencies } from './indexed-dependencies';
import { type CompileOptions, WtSchema, WtField, PrecisionMode } from './model';
import {
  type RowScope,
  WildcardColumns,
  columnKeys,
  addColumnPath,
  deleteColumnPath,
  rowSegments,
} from './path';
import { RelativeBindingIndex } from './relative-binding-index';
import { RowMap } from './row-index';
import { cloneSchema, validateSchemaDefinition } from './schema-validator';
import { setOwnProperty } from './transaction';
import { type CompiledField, VisibilityStateStore } from './visibility-runtime';

export class EngineSchema {
  readonly parser = new Parser();
  dependencyGraph = new DependencyGraph();
  schema: WtSchema = {};
  private finishReplacements?: () => void;
  schemaVersion: string | undefined = undefined;
  compiled = false;
  compiledFields = new RowMap<string, CompiledField>();
  readonly relativeBindings = new RelativeBindingIndex();
  readonly wildcardConcretePaths = new WildcardColumns();
  readonly indexed = new IndexedDependencies();
  readonly divergent = new Map<string, Set<string>>();
  readonly visibilityStore = new VisibilityStateStore();
  readonly rowRegistry = new CollectionRowRegistry();
  schemaRevision = 0;
  private readonly maxCollectionRows: number;
  private readonly maxTotalCollectionRows: number;
  private readonly maxCollectionIndex: number;
  private readonly hasCustomRegistry: boolean;
  readonly defaultPrecision: PrecisionMode | undefined;
  readonly decimalArithmetic: DecimalArithmetic;

  constructor(
    options: EngineOptions,
    limits: EngineLimits,
    private readonly invalidatePrecision: () => void,
  ) {
    this.maxCollectionRows = limits.maxCollectionRows;
    this.maxTotalCollectionRows = limits.maxTotalCollectionRows;
    this.maxCollectionIndex = limits.maxCollectionIndex;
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
      options?.allowUnresolvedDependencies === true,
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

  indexField(field: CompiledField, scope?: RowScope): void {
    this.indexColumns(field, scope);
    this.indexed.materialize(field.path);
    this.indexed.add(field.dependencies, this.schema);
    const prefix = field.rowScope?.itemPrefix;
    if (!prefix) return;
    if (field.ruleBindings) this.relativeBindings.add(field.path, prefix, field.ruleBindings.names);
    if (field.visibilityBindings)
      this.relativeBindings.add(field.path, prefix, field.visibilityBindings.names);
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
    if (field) this.indexed.remove(field.dependencies);
    this.indexed.dematerialize(path);
    this.compiledFields.delete(path);
    this.relativeBindings.delete(path);
    // Recompiling an existing member must preserve column iteration order.
    if (replacing) return;
    this.rowRegistry.trackField(path);
    for (const key of columnKeys(path, field?.rowScope?.indices)) {
      deleteColumnPath(this.wildcardConcretePaths, key, path);
      deleteColumnPath(this.divergent, key, path);
    }
  }

  private clearDependencyIndexes(): void {
    this.compiledFields.clear();
    this.relativeBindings.clear();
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
  }

  restore(backup: EngineStateBackup): void {
    const restored = restoreEngineStateBackup(backup, this.rowRegistry, this.visibilityStore);
    delete this.finishReplacements;
    this.schema = restored.schema;
    this.compiledFields = restored.compiledFields;
    this.relativeBindings.clear();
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
      this.invalidatePrecision();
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

  createStateBackup(): EngineStateBackup {
    return createEngineStateBackup({
      schema: this.schema,
      compiledFields: this.compiledFields,
      dependencyGraph: this.dependencyGraph,
      rowRegistry: this.rowRegistry,
      visibilityStore: this.visibilityStore,
    });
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

  assertRowCapacity(collectionPath: string): void {
    if (this.rowRegistry.getRowCount(collectionPath) >= this.maxCollectionRows) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        `Collection "${collectionPath}" exceeds maximum rows (${this.maxCollectionRows})`,
      );
    }
    if (this.rowRegistry.getTotalRowCount() >= this.maxTotalCollectionRows) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        `Engine total collection rows exceed maximum (${this.maxTotalCollectionRows})`,
      );
    }
  }

  assertCollectionIndex(collectionPath: string, index: number): void {
    if (!Number.isSafeInteger(index) || index < 0 || index > this.maxCollectionIndex) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        `Collection "${collectionPath}" index ${index} exceeds allowed range [0, ${this.maxCollectionIndex}]`,
      );
    }
  }

  assertCompiledCollectionLimits(): void {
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
        this.assertCollectionIndex(collectionPath, index);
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
}
