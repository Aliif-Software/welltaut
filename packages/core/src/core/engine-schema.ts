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
import {
  type EngineStateBackup,
  createEngineStateBackup,
  restoreEngineStateBackup,
} from './engine-state-io';
import { WtProtocolError } from './errors';
import { type CompileOptions, WtSchema, PrecisionMode } from './model';
import { rowSegments } from './path';
import { RelativeBindingIndex } from './relative-binding-index';
import { cloneSchema, validateSchemaDefinition } from './schema-validator';
import { type CompiledField, VisibilityStateStore } from './visibility-runtime';

export class EngineSchema {
  readonly parser = new Parser();
  dependencyGraph = new DependencyGraph();
  schema: WtSchema = {};
  schemaVersion: string | undefined = undefined;
  compiled = false;
  compiledFields: Map<string, CompiledField> = new Map();
  readonly relativeBindings = new RelativeBindingIndex();
  wildcardConcretePaths = new Map<string, Set<string>>();
  overriddenWildcardPaths = new Set<string>();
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
    this.schema = cloneSchema(target);
    this.bumpSchemaRevision();
    this.clearDependencyIndexes();
    this.visibilityStore.restoreIndexes(new Set(), new Set());
    this.visibilityStore.clearTxCache();
    return previous;
  }

  indexRelativeBindings(field: CompiledField): void {
    const prefix = field.rowScope?.itemPrefix;
    if (!prefix) return;
    if (field.ruleBindings) this.relativeBindings.add(field.path, prefix, field.ruleBindings.names);
    if (field.visibilityBindings)
      this.relativeBindings.add(field.path, prefix, field.visibilityBindings.names);
  }

  private clearDependencyIndexes(): void {
    this.compiledFields.clear();
    this.relativeBindings.clear();
    this.overriddenWildcardPaths.clear();
    this.dependencyGraph = new DependencyGraph();
    this.wildcardConcretePaths.clear();
  }

  clearIndexes(): void {
    this.clearDependencyIndexes();
    this.invalidatePrecision();
    this.visibilityStore.clear();
    this.rowRegistry.clear();
  }

  restore(backup: EngineStateBackup): void {
    const restored = restoreEngineStateBackup(backup, this.rowRegistry, this.visibilityStore);
    this.schema = restored.schema;
    this.compiledFields = restored.compiledFields;
    this.relativeBindings.clear();
    for (const field of this.compiledFields.values()) this.indexRelativeBindings(field);
    this.dependencyGraph = restored.dependencyGraph;
    this.wildcardConcretePaths = restored.wildcardConcretePaths;
    this.overriddenWildcardPaths = restored.overriddenWildcardPaths;
  }

  savePreview(): () => void {
    const savedRowKeySeq = this.rowRegistry.getRowKeySeq();
    const savedSchemaRevision = this.schemaRevision;
    const savedOverriddenWildcardPaths = new Set(this.overriddenWildcardPaths);
    return () => {
      this.rowRegistry.setRowKeySeq(savedRowKeySeq);
      this.schemaRevision = savedSchemaRevision;
      this.overriddenWildcardPaths = savedOverriddenWildcardPaths;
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
      wildcardConcretePaths: this.wildcardConcretePaths,
      overriddenWildcardPaths: this.overriddenWildcardPaths,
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
