import { CommandOrigin, CommandType, EngineLimit, ErrorCode } from '../constants';
import type { DependencyGraph } from '../graph/dependency-graph';
import type { CollectionRowRegistry } from './collection-runtime';
import { resolveSnapshotField } from './collection-template';
import { WtProtocolError } from './errors';
import type {
  ActionCommand,
  ChangeSet,
  CollectionRowEntry,
  WtSchema,
  WtField,
  ExportedEngineState,
  ImportStateOptions,
  ReadonlyBlackboard,
} from './model';
import { cloneCompiledField, cloneSchema, isPlainRecord } from './schema-validator';
import {
  buildExportedState,
  collectAllPresentCollectionIndices,
  existingCollectionIndices,
  importedRowKeySequence,
  snapshotRowSegments,
} from './state-io';
import type { CompiledField, VisibilityStateStore } from './visibility-runtime';

export interface EngineStateBackup {
  schema: WtSchema;
  compiledFields: Map<string, CompiledField>;
  dependencyGraph: DependencyGraph;
  collectionRows: Map<string, Map<string, number>>;
  collectionMaxIndex: Map<string, number>;
  adHocRowPrefixes: Set<string>;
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
    adHocRowPrefixes: params.rowRegistry.cloneAdHocRowPrefixes(),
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
  rowRegistry.restoreFromBackup(
    backup.collectionRows,
    backup.collectionMaxIndex,
    backup.rowKeySeq,
    backup.adHocRowPrefixes,
  );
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
  getReadonlySchema(): Readonly<WtSchema>;
  replayCommand?(command: ActionCommand): void;
  restoreRuntimeSchema?(schema: Readonly<WtSchema>): void;
  materializeItem(
    collectionPath: string,
    index: number,
    options: { readonly existingRow: boolean; readonly applyDefaults: boolean },
  ): readonly string[];
  recomputeCollectionDependents(collectionPath: string, touchedPaths?: readonly string[]): void;
  restoreCollectionRows?(rows?: Readonly<Record<string, readonly CollectionRowEntry[]>>): void;
  markStateImported?(): void;
  hasCurrentValue?(path: string): boolean;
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

function assertValidImportedStateStructure(state: unknown): asserts state is ExportedEngineState {
  if (!isPlainRecord(state)) {
    throw new WtProtocolError(ErrorCode.InvalidCommand, 'Imported state must be a plain object');
  }
  if (state['version'] !== 1) {
    throw new WtProtocolError(
      ErrorCode.UnsupportedStateVersion,
      `Unsupported state version: ${String(state['version'])}`,
    );
  }
  if (state['schemaVersion'] !== undefined && typeof state['schemaVersion'] !== 'string') {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      'Imported state "schemaVersion" must be a string when provided',
    );
  }
  if (!isPlainRecord(state['values'])) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      'Imported state "values" must be a plain object',
    );
  }
  if (!isPlainRecord(state['errors'])) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      'Imported state "errors" must be a plain object',
    );
  }
  const rowKeys = state['rowKeys'];
  if (rowKeys !== undefined) {
    if (!isPlainRecord(rowKeys)) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        'Imported state "rowKeys" must be a plain object when provided',
      );
    }
    for (const [collectionPath, entries] of Object.entries(rowKeys)) {
      if (!Array.isArray(entries)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Imported rowKeys for "${collectionPath}" must be an array`,
        );
      }
      const seenKeys = new Set<string>();
      const seenIndices = new Set<number>();
      for (const entry of entries) {
        if (
          !isPlainRecord(entry) ||
          typeof entry['key'] !== 'string' ||
          entry['key'].length === 0 ||
          typeof entry['index'] !== 'number'
        ) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Invalid imported rowKey entry for collection "${collectionPath}"`,
          );
        }
        if (!Number.isSafeInteger(entry['index']) || entry['index'] < 0) {
          throw new WtProtocolError(
            ErrorCode.CollectionLimitExceeded,
            `Invalid imported row index ${entry['index']} for collection "${collectionPath}"`,
          );
        }
        if (seenKeys.has(entry['key'])) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Duplicate imported rowKey "${entry['key']}" in collection "${collectionPath}"`,
          );
        }
        if (seenIndices.has(entry['index'])) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Duplicate imported row index ${entry['index']} in collection "${collectionPath}"`,
          );
        }
        seenIndices.add(entry['index']);
        seenKeys.add(entry['key']);
        importedRowKeySequence(entry['key']);
      }
    }
  }
}

export function importEngineState(
  host: EngineStateIoHost,
  hooks: EngineStateIoHooks,
  state: ExportedEngineState,
  options?: ImportStateOptions,
  runtimeSchema?: Readonly<WtSchema>,
): ChangeSet {
  if (!host.isCompiled()) {
    throw new WtProtocolError(
      ErrorCode.EngineNotCompiled,
      'Engine not compiled. Call compile() first.',
    );
  }
  assertValidImportedStateStructure(state);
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

  const targetSchema = runtimeSchema ?? hooks.getReadonlySchema();
  const present = collectAllPresentCollectionIndices(state, targetSchema);
  validateImportedCollectionLimits(host, targetSchema, present);
  const applyDefaults = options?.applyDefaults !== false;

  return host.batch((batchDispatch) => {
    const dispatch = hooks.replayCommand ?? batchDispatch;
    if (runtimeSchema && hooks.restoreRuntimeSchema) {
      // History has the exact materialized fields, including per-row declarations.
      hooks.restoreRuntimeSchema(runtimeSchema);
      // A migration may omit keys to request row inference. An explicit empty record opts out.
      hooks.restoreCollectionRows?.(state.rowKeys);
    } else {
      pruneCollections(host, hooks.getReadonlySchema(), present, dispatch);
      const targetRows = resolveImportedCollectionRows(hooks.getReadonlySchema(), present);
      ensureCollectionStructure(host, hooks, targetRows, applyDefaults);
      // An empty itemSchema can restore rows from keys alone. Exclude orphaned descendants.
      const schema = hooks.getReadonlySchema();
      const keys =
        state.rowKeys &&
        Object.fromEntries(
          Object.entries(state.rowKeys).filter(
            ([path]) => targetRows.has(path) || !resolveCollection(schema, path),
          ),
        );
      hooks.restoreCollectionRows?.(keys);
    }
    // Derived commands can change schema entries while values are restored.
    const currentSchema = { ...hooks.getReadonlySchema() };

    for (const [path, value] of Object.entries(state.values)) {
      const field = Object.hasOwn(currentSchema, path) ? currentSchema[path] : undefined;
      if (field && isRestorableInput(field)) {
        dispatch({
          type: CommandType.SetValue,
          path,
          payload: value,
          origin: CommandOrigin.System,
        });
      }
    }

    for (const [path, field] of Object.entries(currentSchema)) {
      if (!isRestorableInput(field) || Object.hasOwn(state.values, path)) {
        continue;
      }
      if (applyDefaults && field.value !== undefined) {
        dispatch({
          type: CommandType.SetValue,
          path,
          payload: field.value,
          origin: CommandOrigin.System,
        });
      } else if (hooks.hasCurrentValue?.(path) ?? host.getBlackboard().get(path) !== undefined) {
        dispatch({ type: CommandType.Delete, path, origin: CommandOrigin.System });
      }
    }

    hooks.markStateImported?.();
  });
}

export function isRestorableInput(field: WtField): boolean {
  return !field.rule && !field.collection && !field.group;
}

export function resolveCollection(schema: Readonly<WtSchema>, path: string): WtField['collection'] {
  return resolveSnapshotField(schema, path)?.collection;
}

interface ImportedCollectionRows {
  readonly indices: ReadonlySet<number>;
  readonly emptyTemplate: boolean;
}

/** Select snapshot rows that have a collection and a surviving parent in the target schema. */
export function resolveImportedCollectionRows(
  schema: Readonly<WtSchema>,
  present: ReadonlyMap<string, ReadonlySet<number>>,
): Map<string, ImportedCollectionRows> {
  const result = new Map<string, ImportedCollectionRows>();
  for (const [path, indices] of Array.from(present).sort(([a], [b]) => a.length - b.length)) {
    const collection = resolveCollection(schema, path);
    if (!collection) continue;
    const parents = snapshotRowSegments(schema, path);
    if (!parents) continue;
    const missingParent = parents.some(
      ({ collectionPath, index }) => !result.get(collectionPath)?.indices.has(index),
    );
    if (!missingParent) {
      result.set(path, { indices, emptyTemplate: Object.keys(collection.itemSchema).length === 0 });
    }
  }
  return result;
}

function validateImportedCollectionLimits(
  host: EngineStateIoHost,
  schema: Readonly<WtSchema>,
  targetPresent: ReadonlyMap<string, ReadonlySet<number>>,
): void {
  const limits = host.getCollectionLimits?.() ?? {
    maxCollectionRows: EngineLimit.MaxCollectionRows,
    maxTotalCollectionRows: EngineLimit.MaxTotalCollectionRows,
    maxCollectionIndex: EngineLimit.MaxCollectionIndex,
  };
  let totalTargetRows = 0;

  for (const [collectionPath, indices] of targetPresent.entries()) {
    if (!resolveCollection(schema, collectionPath)) continue;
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
  targetRows: ReadonlyMap<string, ImportedCollectionRows>,
  applyDefaults: boolean,
): void {
  const exportedRows = host.exportCollectionRows?.() ?? {};
  for (const [collectionPath, { indices }] of targetRows) {
    const schema = hooks.getReadonlySchema();
    const collection = Object.hasOwn(schema, collectionPath)
      ? schema[collectionPath]?.collection
      : undefined;
    if (!collection) continue;
    const fields = Object.keys(collection.itemSchema);
    const keyedRows = Object.hasOwn(exportedRows, collectionPath)
      ? new Set(exportedRows[collectionPath]?.map(({ index }) => index))
      : undefined;
    const touchedPaths: string[] = [];
    let appended = false;
    for (const index of [...indices].sort((a, b) => a - b)) {
      // A metadata-only field can register a row before any template fields exist.
      // Explicit materialization fills gaps and preserves concrete overrides.
      const prefix = `${collectionPath}[${index}].`;
      const existing = keyedRows?.has(index) === true;
      const complete =
        fields.length === 0
          ? existing
          : fields.every((name) => Object.hasOwn(schema, prefix + name));
      if (complete) continue;
      const added = hooks.materializeItem(collectionPath, index, {
        existingRow: existing,
        applyDefaults,
      });
      for (const p of added) touchedPaths.push(p);
      appended = true;
    }
    if (appended) {
      hooks.recomputeCollectionDependents(
        collectionPath,
        touchedPaths.length > 0 ? touchedPaths : undefined,
      );
    }
  }
}

function pruneCollections(
  host: EngineStateIoHost,
  schema: Readonly<WtSchema>,
  present: ReadonlyMap<string, ReadonlySet<number>>,
  dispatch: (cmd: ActionCommand) => void,
): void {
  const exportedRows = host.exportCollectionRows?.() ?? {};
  for (const [path, field] of Object.entries(schema)) {
    if (!field.collection || !Object.hasOwn(schema, path) || !schema[path]?.collection) continue;
    const keep = present.get(path);
    const existingSet = new Set<number>(existingCollectionIndices(schema, path));
    if (Object.hasOwn(exportedRows, path)) {
      for (const entry of exportedRows[path] ?? []) {
        existingSet.add(entry.index);
      }
    }
    const unique = Array.from(existingSet).sort((a, b) => b - a);
    for (const index of unique) {
      if (!keep?.has(index)) {
        dispatch({ type: CommandType.RemoveItem, path, index, origin: CommandOrigin.System });
      }
    }
  }
}
