import { CommandOrigin, CommandType, EngineLimit, ErrorCode } from '../constants';
import type { DependencyGraph } from '../graph/dependency-graph';
import type { CollectionRowRegistry } from './collection-runtime';
import { WtProtocolError } from './errors';
import type {
  ActionCommand,
  ChangeSet,
  CollectionRowEntry,
  WtSchema,
  ExportedEngineState,
  ImportStateOptions,
  ReadonlyBlackboard,
} from './model';
import { cloneCompiledField, cloneSchema } from './schema-validator';
import {
  buildExportedState,
  collectAllPresentCollectionIndices,
  existingCollectionIndices,
} from './state-io';
import type { CompiledField, VisibilityStateStore } from './visibility-runtime';

export interface EngineStateBackup {
  schema: WtSchema;
  compiledFields: Map<string, CompiledField>;
  dependencyGraph: DependencyGraph;
  collectionRows: Map<string, Map<string, number>>;
  collectionMaxIndex: Map<string, number>;
  rowKeySeq: number;
  omitVisibilityPaths: Set<string>;
  resetVisibilityPaths: Set<string>;
  wildcardConcretePaths: Map<string, Set<string>>;
  overriddenWildcardPaths: Set<string>;
}

export function createEngineStateBackup(params: {
  readonly schema: WtSchema;
  readonly compiledFields: ReadonlyMap<string, CompiledField>;
  readonly dependencyGraph: DependencyGraph;
  readonly rowRegistry: CollectionRowRegistry;
  readonly visibilityStore: VisibilityStateStore;
  readonly wildcardConcretePaths: ReadonlyMap<string, ReadonlySet<string>>;
  readonly overriddenWildcardPaths: ReadonlySet<string>;
}): EngineStateBackup {
  const compiledFieldsCopy = new Map<string, CompiledField>();
  for (const [path, compiled] of params.compiledFields.entries()) {
    compiledFieldsCopy.set(path, cloneCompiledField(compiled));
  }
  const wildcardConcreteCopy = new Map<string, Set<string>>();
  for (const [wildcardPath, concretePaths] of params.wildcardConcretePaths.entries()) {
    wildcardConcreteCopy.set(wildcardPath, new Set(concretePaths));
  }
  return {
    schema: cloneSchema(params.schema),
    compiledFields: compiledFieldsCopy,
    dependencyGraph: params.dependencyGraph.clone(),
    collectionRows: params.rowRegistry.cloneRowsMap(),
    collectionMaxIndex: params.rowRegistry.cloneMaxIndexMap(),
    rowKeySeq: params.rowRegistry.getRowKeySeq(),
    omitVisibilityPaths: params.visibilityStore.cloneOmitPaths(),
    resetVisibilityPaths: params.visibilityStore.cloneResetPaths(),
    wildcardConcretePaths: wildcardConcreteCopy,
    overriddenWildcardPaths: new Set(params.overriddenWildcardPaths),
  };
}

export function restoreEngineStateBackup(
  backup: EngineStateBackup,
  rowRegistry: CollectionRowRegistry,
  visibilityStore: VisibilityStateStore,
): {
  readonly schema: WtSchema;
  readonly compiledFields: Map<string, CompiledField>;
  readonly dependencyGraph: DependencyGraph;
  readonly wildcardConcretePaths: Map<string, Set<string>>;
  readonly overriddenWildcardPaths: Set<string>;
} {
  const restoredCompiledFields = new Map<string, CompiledField>();
  for (const [path, compiled] of backup.compiledFields.entries()) {
    restoredCompiledFields.set(path, cloneCompiledField(compiled));
  }
  const restoredWildcards = new Map<string, Set<string>>();
  for (const [wildcardPath, concretePaths] of backup.wildcardConcretePaths.entries()) {
    restoredWildcards.set(wildcardPath, new Set(concretePaths));
  }
  rowRegistry.restoreFromBackup(backup.collectionRows, backup.collectionMaxIndex, backup.rowKeySeq);
  visibilityStore.restoreIndexes(backup.omitVisibilityPaths, backup.resetVisibilityPaths);
  return {
    schema: cloneSchema(backup.schema),
    compiledFields: restoredCompiledFields,
    dependencyGraph: backup.dependencyGraph.clone(),
    wildcardConcretePaths: restoredWildcards,
    overriddenWildcardPaths: new Set(backup.overriddenWildcardPaths),
  };
}

export interface EngineStateIoHost {
  getSchemaVersion(): string | undefined;
  getBlackboard(): ReadonlyBlackboard;
  getSchema(): WtSchema;
  isCompiled(): boolean;
  batch(fn: (dispatch: (cmd: ActionCommand) => void) => void): ChangeSet;
  getCollectionLimits?(): {
    readonly maxCollectionRows: number;
    readonly maxTotalCollectionRows: number;
    readonly maxCollectionIndex: number;
  };
  exportCollectionRows?(): Record<string, readonly CollectionRowEntry[]>;
}

export interface EngineStateIoHooks {
  materializeItem(collectionPath: string, index: number): void;
  recomputeCollectionDependents(collectionPath: string): void;
  restoreCollectionRows?(rows?: Readonly<Record<string, readonly CollectionRowEntry[]>>): void;
  markStateImported?(): void;
}

export function exportEngineState(host: EngineStateIoHost): ExportedEngineState {
  if (!host.isCompiled()) {
    throw new WtProtocolError(
      ErrorCode.EngineNotCompiled,
      'Engine not compiled. Call compile() first.',
    );
  }
  return buildExportedState(
    host.getBlackboard().snapshot(),
    host.getSchemaVersion(),
    host.exportCollectionRows?.(),
  );
}

export function importEngineState(
  host: EngineStateIoHost,
  hooks: EngineStateIoHooks,
  state: ExportedEngineState,
  options?: ImportStateOptions,
): ChangeSet {
  if (!host.isCompiled()) {
    throw new WtProtocolError(
      ErrorCode.EngineNotCompiled,
      'Engine not compiled. Call compile() first.',
    );
  }
  if (state.version !== 1) {
    throw new WtProtocolError(
      ErrorCode.UnsupportedStateVersion,
      `Unsupported state version: ${String((state as { version: unknown }).version)}`,
    );
  }
  const engineSchemaVersion = host.getSchemaVersion();
  if (
    engineSchemaVersion !== undefined &&
    state.schemaVersion !== undefined &&
    engineSchemaVersion !== state.schemaVersion &&
    options?.allowSchemaVersionMismatch !== true
  ) {
    throw new WtProtocolError(
      ErrorCode.SchemaVersionMismatch,
      `State schemaVersion "${state.schemaVersion}" does not match compiled schemaVersion "${engineSchemaVersion}"`,
    );
  }

  validateImportedCollectionLimits(host, state);

  return host.batch((dispatch) => {
    pruneCollections(host, state, dispatch);
    ensureCollectionStructure(host, hooks, state);
    const currentSchema = host.getSchema();

    for (const [path, value] of Object.entries(state.values)) {
      const field = Object.hasOwn(currentSchema, path) ? currentSchema[path] : undefined;
      if (field && !field.rule && !field.collection) {
        dispatch({
          type: CommandType.SetValue,
          path,
          payload: value,
          origin: CommandOrigin.System,
        });
      }
    }

    for (const [path, field] of Object.entries(currentSchema)) {
      if (field.rule || field.collection) continue;
      if (!Object.hasOwn(state.values, path) && host.getBlackboard().get(path) !== undefined) {
        if (field.value !== undefined) {
          dispatch({
            type: CommandType.SetValue,
            path,
            payload: field.value,
            origin: CommandOrigin.System,
          });
        } else {
          dispatch({ type: CommandType.Delete, path, origin: CommandOrigin.System });
        }
      }
    }

    hooks.restoreCollectionRows?.(state.rowKeys);
    hooks.markStateImported?.();
  });
}

function isDeclaredCollection(schema: WtSchema, collectionPath: string): boolean {
  if (Object.hasOwn(schema, collectionPath) && schema[collectionPath]?.collection) {
    return true;
  }
  const segments = collectionPath.split(/\[[^\]]*\]\./);
  if (segments.length <= 1 || segments.some((segment) => segment.length === 0)) {
    return false;
  }
  let current = Object.hasOwn(schema, segments[0] ?? '') ? schema[segments[0] ?? ''] : undefined;
  for (let i = 1; i < segments.length; i += 1) {
    const segment = segments[i];
    const itemSchema = current?.collection?.itemSchema;
    if (!segment || !itemSchema || !Object.hasOwn(itemSchema, segment)) {
      return false;
    }
    current = itemSchema[segment];
  }
  return Boolean(current?.collection);
}

function validateImportedCollectionLimits(
  host: EngineStateIoHost,
  state: ExportedEngineState,
): void {
  const limits = host.getCollectionLimits?.() ?? {
    maxCollectionRows: EngineLimit.MaxCollectionRows,
    maxTotalCollectionRows: EngineLimit.MaxTotalCollectionRows,
    maxCollectionIndex: EngineLimit.MaxCollectionIndex,
  };
  const schema = host.getSchema();
  const targetPresent = collectAllPresentCollectionIndices(state);
  let totalTargetRows = 0;

  for (const [collectionPath, indices] of targetPresent.entries()) {
    if (!isDeclaredCollection(schema, collectionPath)) continue;
    for (const index of indices) {
      if (!Number.isSafeInteger(index) || index < 0 || index > limits.maxCollectionIndex) {
        throw new WtProtocolError(
          ErrorCode.CollectionLimitExceeded,
          `Collection "${collectionPath}" index ${index} exceeds allowed range [0, ${limits.maxCollectionIndex}]`,
        );
      }
    }
    if (indices.size > limits.maxCollectionRows) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        `Collection "${collectionPath}" exceeds maximum rows (${limits.maxCollectionRows})`,
      );
    }
    totalTargetRows += indices.size;
    if (totalTargetRows > limits.maxTotalCollectionRows) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        `Engine total collection rows exceed maximum (${limits.maxTotalCollectionRows})`,
      );
    }
  }
}

function ensureCollectionStructure(
  host: EngineStateIoHost,
  hooks: EngineStateIoHooks,
  state: ExportedEngineState,
): void {
  const entries = Array.from(collectAllPresentCollectionIndices(state).entries()).sort(
    ([a], [b]) => a.length - b.length,
  );
  for (const [collectionPath, indices] of entries) {
    if (!host.getSchema()[collectionPath]?.collection) continue;
    const existing = new Set(existingCollectionIndices(host.getSchema(), collectionPath));
    let appended = false;
    for (const index of [...indices].sort((a, b) => a - b)) {
      if (existing.has(index)) continue;
      hooks.materializeItem(collectionPath, index);
      existing.add(index);
      appended = true;
    }
    if (appended) hooks.recomputeCollectionDependents(collectionPath);
  }
}

function pruneCollections(
  host: EngineStateIoHost,
  state: ExportedEngineState,
  dispatch: (cmd: ActionCommand) => void,
): void {
  const present = collectAllPresentCollectionIndices(state);
  const exportedRows = host.exportCollectionRows?.() ?? {};
  for (const [path, field] of Object.entries(host.getSchema())) {
    if (!field.collection || !host.getSchema()[path]?.collection) continue;
    const keep = present.get(path) ?? new Set<number>();
    const existingSet = new Set<number>(existingCollectionIndices(host.getSchema(), path));
    for (const entry of exportedRows[path] ?? []) {
      existingSet.add(entry.index);
    }
    const unique = Array.from(existingSet).sort((a, b) => b - a);
    for (const index of unique) {
      if (!keep.has(index)) {
        dispatch({ type: CommandType.RemoveItem, path, index, origin: CommandOrigin.System });
      }
    }
  }
}
