import { CommandOrigin, CommandType, EngineLimit, ErrorCode } from '../constants';
import type { DependencyGraph } from '../graph/dependency-graph';
import { type CollectionLimits, assertRowCounts, assertRowIndex } from './collection-limits';
import type { CollectionRowRegistry } from './collection-runtime';
import { resolveSnapshotField } from './collection-template';
import { WtProtocolError } from './errors';
import type {
  ActionCommand,
  BatchCallback,
  ChangeSet,
  CollectionRowEntry,
  WtSchema,
  WtField,
  ExportedEngineState,
  EngineStateV2,
  ImportStateOptions,
  RemoveItemCommand,
  ReadonlyBlackboard,
} from './model';
import { validateOrderedState, validateRowKeys } from './ordered-state';
import { RowMap } from './row-index';
import { cloneCompiledField, cloneSchema, isPlainRecord } from './schema-validator';
import {
  buildExportedState,
  collectAllPresentCollectionIndices,
  schemaRowIndices,
  snapshotRowSegments,
} from './state-io';
import { StateVersion } from './state-version';
import { setOwnProperty } from './transaction';
import type { CompiledField, VisibilityStateStore } from './visibility-runtime';

export interface EngineStateBackup {
  schema: WtSchema;
  compiledFields: Map<string, CompiledField>;
  dependencyGraph: DependencyGraph;
  collectionRows: Map<string, Map<string, number>>;
  rowKeySeq: number;
  omitVisibilityPaths: Set<string>;
  resetVisibilityPaths: Set<string>;
}

export function createEngineStateBackup(params: {
  readonly schema: WtSchema;
  readonly compiledFields: ReadonlyMap<string, CompiledField>;
  readonly dependencyGraph: DependencyGraph;
  readonly rowRegistry: CollectionRowRegistry;
  readonly visibilityStore: VisibilityStateStore;
}): EngineStateBackup {
  const compiledFieldsCopy = new Map<string, CompiledField>();
  for (const [path, compiled] of params.compiledFields.entries()) {
    compiledFieldsCopy.set(path, cloneCompiledField(compiled));
  }
  return {
    schema: cloneSchema(params.schema),
    compiledFields: compiledFieldsCopy,
    dependencyGraph: params.dependencyGraph.clone(),
    collectionRows: params.rowRegistry.cloneRowsMap(),
    rowKeySeq: params.rowRegistry.getRowKeySeq(),
    omitVisibilityPaths: params.visibilityStore.cloneOmitPaths(),
    resetVisibilityPaths: params.visibilityStore.cloneResetPaths(),
  };
}

export function restoreEngineStateBackup(
  backup: EngineStateBackup,
  rowRegistry: CollectionRowRegistry,
  visibilityStore: VisibilityStateStore,
): {
  readonly schema: WtSchema;
  readonly compiledFields: RowMap<string, CompiledField>;
  readonly dependencyGraph: DependencyGraph;
} {
  const restoredCompiledFields = new RowMap<string, CompiledField>();
  for (const [path, compiled] of backup.compiledFields.entries()) {
    restoredCompiledFields.set(path, cloneCompiledField(compiled));
  }
  rowRegistry.restoreFromBackup(backup.collectionRows, backup.rowKeySeq, backup.schema);
  visibilityStore.restoreIndexes(backup.omitVisibilityPaths, backup.resetVisibilityPaths);
  return {
    schema: cloneSchema(backup.schema),
    compiledFields: restoredCompiledFields,
    dependencyGraph: backup.dependencyGraph.clone(),
  };
}

export interface EngineStateIoHost {
  getSchemaVersion(): string | undefined;
  getBlackboard(): ReadonlyBlackboard;
  isCompiled(): boolean;
  batch<Result>(fn: BatchCallback<Result>): ChangeSet;
  getCollectionLimits?(): CollectionLimits;
  exportCollectionRows?(): Record<string, readonly CollectionRowEntry[]>;
}

export interface EngineStateIoHooks {
  getReadonlySchema(): Readonly<WtSchema>;
  getLiveCollectionRows?(): Record<string, readonly CollectionRowEntry[]>;
  replayCommand?(command: ActionCommand): void;
  prune?(command: RemoveItemCommand): void;
  restoreRuntimeSchema?(schema: Readonly<WtSchema>): void;
  materializeItem(
    collectionPath: string,
    index: number,
    options: { readonly existingRow: boolean; readonly applyDefaults: boolean },
  ): readonly string[];
  recomputeCollectionDependents(collectionPath: string, touchedPaths?: readonly string[]): void;
  restoreCollectionRows?(rows?: Readonly<Record<string, readonly CollectionRowEntry[]>>): void;
  restorePresence?(containers: ReadonlySet<string>): void;
  markStateImported?(): void;
  hasCurrentValue?(path: string): boolean;
}

export function exportEngineState(
  host: EngineStateIoHost,
  schema: Readonly<WtSchema>,
  registry: CollectionRowRegistry,
  presentContainers: readonly string[],
): EngineStateV2 {
  if (!host.isCompiled()) {
    throw new WtProtocolError(ErrorCode.EngineNotCompiled, 'Engine not compiled. Call compile() first.');
  }
  const rows = registry.exportRows();
  for (const [path, field] of Object.entries(schema)) {
    if (field.collection && !Object.hasOwn(rows, path)) setOwnProperty(rows, path, []);
  }
  const order: EngineStateV2['order'] = {};
  for (const path of Object.keys(rows)) {
    const keys: string[] = [];
    registry.order(path)?.forEach((key) => keys.push(key));
    setOwnProperty(order, path, keys);
  }
  return buildExportedState(host.getBlackboard().snapshot(), host.getSchemaVersion(), rows, order, presentContainers);
}

export function assertValidImportedStateStructure(state: unknown): asserts state is ExportedEngineState {
  if (!isPlainRecord(state)) {
    throw new WtProtocolError(ErrorCode.InvalidCommand, 'Imported state must be a plain object');
  }
  const version: unknown = Object.getOwnPropertyDescriptor(state, 'version')?.value;
  if (version !== StateVersion.Legacy && version !== StateVersion.Ordered) {
    throw new WtProtocolError(ErrorCode.UnsupportedStateVersion, 'Unsupported state version.');
  }
  const schemaVersion = Object.getOwnPropertyDescriptor(state, 'schemaVersion');
  if (
    schemaVersion &&
    (!('value' in schemaVersion) || (schemaVersion.value !== undefined && typeof schemaVersion.value !== 'string'))
  ) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      'Imported state "schemaVersion" must be a string when provided',
    );
  }
  if (version === StateVersion.Ordered) return;
  const rowKeys = state['rowKeys'];
  if (
    !isPlainRecord(state['values']) ||
    !isPlainRecord(state['errors']) ||
    (rowKeys !== undefined && !isPlainRecord(rowKeys))
  ) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      'Imported values, errors and optional rowKeys must be plain objects.',
    );
  }
  if (rowKeys) {
    for (const [root, rows] of Object.entries(rowKeys)) validateRowKeys(root, rows);
  }
}

export function validateImportedRows(
  host: EngineStateIoHost,
  state: ExportedEngineState,
  schema: Readonly<WtSchema>,
  exactSchema: boolean,
) {
  const ordered =
    state.version === StateVersion.Ordered
      ? validateOrderedState(state, schema, collectionLimits(host), exactSchema)
      : undefined;
  const present = ordered?.slots ?? collectAllPresentCollectionIndices(state, schema);
  if (!ordered) validateImportedCollectionLimits(host, schema, present);
  return { ordered, present };
}

export interface RuntimeCheckpoint {
  readonly schema: Readonly<WtSchema> | undefined;
  readonly sourceRows?: ExportedEngineState['rowKeys'];
}

export function importEngineState(
  host: EngineStateIoHost,
  hooks: EngineStateIoHooks,
  state: ExportedEngineState,
  options?: ImportStateOptions,
  checkpoint?: RuntimeCheckpoint,
): ChangeSet {
  if (!host.isCompiled()) {
    throw new WtProtocolError(ErrorCode.EngineNotCompiled, 'Engine not compiled. Call compile() first.');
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

  const runtimeSchema = checkpoint?.schema;
  const exactSchema = runtimeSchema !== undefined && !checkpoint?.sourceRows;
  const targetSchema = runtimeSchema ?? hooks.getReadonlySchema();
  const { ordered, present } = validateImportedRows(host, state, targetSchema, exactSchema);
  const applyDefaults = options?.applyDefaults ?? state.version === StateVersion.Legacy;

  return host.batch((batchDispatch) => {
    const dispatch = hooks.replayCommand ?? batchDispatch;
    if (runtimeSchema) hooks.restoreRuntimeSchema?.(runtimeSchema);
    // A row-changing transform needs the saved declarations and normal membership reconciliation.
    if (exactSchema && hooks.restoreRuntimeSchema) {
      // A migration may omit keys to request row inference. An explicit empty record opts out.
      hooks.restoreCollectionRows?.(state.rowKeys);
    } else {
      pruneCollections(host, hooks, hooks.getReadonlySchema(), present, hooks.prune ?? dispatch);
      const targetRows = resolveImportedCollectionRows(hooks.getReadonlySchema(), present);
      ensureCollectionStructure(host, hooks, targetRows, applyDefaults, ordered?.partial);
      // An empty itemSchema can restore rows from keys alone. Exclude orphaned descendants.
      const schema = hooks.getReadonlySchema();
      const keys =
        state.rowKeys &&
        Object.fromEntries(
          Object.entries(state.rowKeys).filter(([path]) => targetRows.has(path) || !resolveCollection(schema, path)),
        );
      hooks.restoreCollectionRows?.(keys);
    }
    if (ordered) hooks.restorePresence?.(ordered.present);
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
    const missingParent = parents.some(({ collectionPath, index }) => !result.get(collectionPath)?.indices.has(index));
    if (!missingParent) {
      result.set(path, { indices, emptyTemplate: Object.keys(collection.itemSchema).length === 0 });
    }
  }
  return result;
}

function collectionLimits(host: EngineStateIoHost) {
  return (
    host.getCollectionLimits?.() ?? {
      maxCollectionRows: EngineLimit.MaxCollectionRows,
      maxTotalCollectionRows: EngineLimit.MaxTotalCollectionRows,
      maxCollectionIndex: EngineLimit.MaxCollectionIndex,
    }
  );
}

function validateImportedCollectionLimits(
  host: EngineStateIoHost,
  schema: Readonly<WtSchema>,
  targetPresent: ReadonlyMap<string, ReadonlySet<number>>,
): void {
  const limits = collectionLimits(host);
  let totalTargetRows = 0;

  for (const [collectionPath, indices] of targetPresent.entries()) {
    if (!resolveCollection(schema, collectionPath)) continue;
    for (const index of indices) assertRowIndex(collectionPath, index, limits.maxCollectionIndex);
    totalTargetRows += indices.size;
    assertRowCounts(limits, collectionPath, indices.size, totalTargetRows);
  }
}

function ensureCollectionStructure(
  host: EngineStateIoHost,
  hooks: EngineStateIoHooks,
  targetRows: ReadonlyMap<string, ImportedCollectionRows>,
  applyDefaults: boolean,
  partial?: ReadonlySet<string>,
): void {
  const exportedRows = hooks.getLiveCollectionRows?.() ?? host.exportCollectionRows?.() ?? {};
  for (const [collectionPath, { indices }] of targetRows) {
    const schema = hooks.getReadonlySchema();
    const collection = Object.hasOwn(schema, collectionPath) ? schema[collectionPath]?.collection : undefined;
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
      if (partial?.has(prefix)) continue;
      const existing = keyedRows?.has(index) === true;
      const complete = fields.length === 0 ? existing : fields.every((name) => Object.hasOwn(schema, prefix + name));
      if (complete) continue;
      const added = hooks.materializeItem(collectionPath, index, {
        existingRow: existing,
        applyDefaults,
      });
      for (const p of added) touchedPaths.push(p);
      appended = true;
    }
    if (appended) {
      hooks.recomputeCollectionDependents(collectionPath, touchedPaths.length > 0 ? touchedPaths : undefined);
    }
  }
}

function pruneCollections(
  host: EngineStateIoHost,
  hooks: EngineStateIoHooks,
  schema: Readonly<WtSchema>,
  present: ReadonlyMap<string, ReadonlySet<number>>,
  dispatch: (cmd: RemoveItemCommand) => void,
): void {
  const exportedRows = hooks.getLiveCollectionRows?.() ?? host.exportCollectionRows?.() ?? {};
  const indices = schemaRowIndices(schema);
  for (const [path, field] of Object.entries(schema)) {
    if (!field.collection || !Object.hasOwn(schema, path) || !schema[path]?.collection) continue;
    const keep = present.get(path);
    const existingSet = indices.get(path) ?? new Set<number>();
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
