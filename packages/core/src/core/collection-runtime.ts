import { ErrorCode } from '../constants';
import { type DependencyGraph, wildcardPatternToRegex } from '../graph/dependency-graph';
import {
  compareWildcardPaths,
  normalizeWildcardPath,
  ROW_FIELD_PATTERN,
  ROW_INDEX_PATTERN,
  ROW_WILDCARD,
} from './collection-template';
import { WtProtocolError } from './errors';
import type {
  AppendItemCommand,
  CollectionRowEntry,
  WtField,
  WtSchema,
  EngineValue,
  IBlackboard,
  RemoveItemCommand,
} from './model';
import {
  importedRowKeySequence,
  existingCollectionIndices as listCollectionIndices,
} from './state-io';
import { setOwnProperty, type TransactionCoordinator } from './transaction';
import type { CompiledField } from './visibility-runtime';

export { listCollectionIndices };

/** Next free index for `collectionPath[i].…` entries in the schema. */
export function getNextCollectionIndex(schema: WtSchema, collectionPath: string): number {
  const prefix = `${collectionPath}[`;
  let maxIndex = -1;

  for (const path of Object.keys(schema)) {
    if (!path.startsWith(prefix)) continue;
    const remainder = path.slice(prefix.length);
    const match = remainder.match(/^(0|[1-9]\d*)\]\./);
    if (match?.[1]) {
      const idx = parseInt(match[1], 10);
      if (idx > maxIndex) maxIndex = idx;
    }
  }

  return maxIndex + 1;
}

/** Rebuild wildcard edges for all concrete paths under a collection. */
export function syncCollectionWildcards(
  schema: WtSchema,
  dependencyGraph: DependencyGraph,
  collectionPath: string,
): void {
  const normalizedRoot = normalizeWildcardPath(collectionPath);
  const clearPrefix = `${normalizedRoot}[`;
  dependencyGraph.clearDynamicEdgesForPrefix(clearPrefix);
  const concretePaths = new Set<string>();

  for (const path of Object.keys(schema)) {
    const normalizedPath = normalizeWildcardPath(path);
    if (normalizedPath.startsWith(clearPrefix) && !path.includes('[*]')) {
      concretePaths.add(path);
    }
  }

  const wildcardGroups = new Map<string, string[]>();
  for (const path of concretePaths) {
    const wildcardPath = normalizeWildcardPath(path);
    const group = wildcardGroups.get(wildcardPath);
    if (group) {
      group.push(path);
    } else {
      wildcardGroups.set(wildcardPath, [path]);
    }
  }

  for (const [wildcardPath, paths] of wildcardGroups) {
    dependencyGraph.replaceWildcardEdges(wildcardPath, paths);
  }
}

/**
 * Collect all wildcard dependency keys (`items[*]`, `items[*].field`, and nested wildcards) under a
 * collection.
 */
export function collectCollectionWildcardKeys(
  schema: Readonly<WtSchema>,
  collectionPath: string,
  normalizedRoot: string,
): string[] {
  const keys: string[] = [`${normalizedRoot}[*]`];
  if (collectionPath !== normalizedRoot) {
    keys.push(`${collectionPath}[*]`);
  }
  const collectionField = Object.hasOwn(schema, collectionPath)
    ? schema[collectionPath]
    : undefined;
  const itemSchema = collectionField?.collection?.itemSchema;
  if (!itemSchema) return keys;

  const visit = (prefix: string, fields: Record<string, WtField>): void => {
    for (const [name, field] of Object.entries(fields)) {
      const wildcardPath = `${prefix}.${name}`;
      keys.push(wildcardPath);
      if (field.collection?.itemSchema) {
        keys.push(`${wildcardPath}[*]`);
        visit(`${wildcardPath}[*]`, field.collection.itemSchema);
      }
    }
  };

  visit(`${normalizedRoot}[*]`, itemSchema);
  if (collectionPath !== normalizedRoot) {
    visit(`${collectionPath}[*]`, itemSchema);
  }
  return keys;
}

/** Materialize a new collection item index in schema, compile fields, and stage values. */
export function executeAppendCollectionItem(
  command: AppendItemCommand,
  schema: WtSchema,
  compiledFields: Map<string, CompiledField>,
  dependencyGraph: DependencyGraph,
  transactionCoordinator: TransactionCoordinator,
  compileField: (
    path: string,
    field: WtField,
    initializeValue: boolean,
    initialValueOverride?: EngineValue,
  ) => void,
  recomputeField: (path: string) => void,
  explicitIndex?: number,
  options: { readonly useIncrementalWildcards?: boolean; readonly applyDefaults?: boolean } = {},
  onRowMaterialized?: (index: number) => void,
  wildcardConcretePaths?: ReadonlyMap<string, ReadonlySet<string>>,
  onPathInserted?: (path: string) => void,
): { index: number; paths: string[] } {
  const collectionField = Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
  if (!collectionField?.collection?.itemSchema) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: No collection schema defined at "${command.path}"`,
    );
  }

  const nextIndex = explicitIndex ?? getNextCollectionIndex(schema, command.path);
  const itemSchema = collectionField.collection.itemSchema;
  const overrides = command.payload || {};

  for (const [fieldName, fieldDef] of Object.entries(itemSchema)) {
    if (fieldDef.group === true && Object.hasOwn(overrides, fieldName)) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        `Cannot write scalar override to object group field "${command.path}[${nextIndex}].${fieldName}"`,
      );
    }
  }

  const newFields: Array<{ path: string; field: WtField }> = [];
  for (const [fieldName, fieldDef] of Object.entries(itemSchema)) {
    const itemPath = `${command.path}[${nextIndex}].${fieldName}`;
    // An explicit sparse index can already contain a patched container or scalar.
    if (explicitIndex !== undefined && Object.hasOwn(schema, itemPath)) continue;
    // Keep field.value as the schema default so Reset and importState() do not treat creation overrides as schema defaults.
    const newField: WtField = { ...fieldDef };

    setOwnProperty(schema, itemPath, newField);
    onPathInserted?.(itemPath);
    newFields.push({ path: itemPath, field: newField });
  }

  for (const { path, field } of newFields) {
    const fieldName = path.slice(`${command.path}[${nextIndex}].`.length);
    const initialOverride =
      field.collection === undefined && Object.hasOwn(overrides, fieldName)
        ? overrides[fieldName]
        : undefined;
    // Replay retains the declared default for future resets without staging a temporary value.
    const initializeValue = initialOverride !== undefined || options.applyDefaults !== false;
    compileField(path, field, initializeValue, initialOverride);
  }

  const newPaths = newFields.map((entry) => entry.path);
  if (options.useIncrementalWildcards) {
    for (const path of newPaths) {
      const wildcardPath = normalizeWildcardPath(path);
      dependencyGraph.addWildcardEdge(wildcardPath, path);
    }
    if (wildcardConcretePaths) {
      for (const path of newPaths) {
        dependencyGraph.wireWildcardEdgesForTarget(path, wildcardConcretePaths);
      }
    }
  } else {
    syncCollectionWildcards(schema, dependencyGraph, command.path);
  }

  onRowMaterialized?.(nextIndex);

  const computedNewPaths = newPaths.filter((path) => compiledFields.get(path)?.ruleAST?.ok);
  if (computedNewPaths.length > 0) {
    const computedSet = new Set(computedNewPaths);
    for (const path of dependencyGraph.getExecutionPlan(computedNewPaths)) {
      if (computedSet.has(path)) {
        recomputeField(path);
      }
    }
  }

  for (const path of newPaths) {
    // The committed path may still belong to a row removed earlier in this batch.
    const node = transactionCoordinator.getPendingNode(path);
    if (node) {
      transactionCoordinator.stageNode(path, node, true);
    }
  }

  return { index: nextIndex, paths: newPaths };
}

/**
 * Collect all materialized schema paths belonging to a concrete collection row, including nested
 * descendants. Flat collections run in O(|itemSchema|); nested collections use `rowRegistry` when
 * available to walk only descendants of that row instead of scanning the full schema.
 */
export function collectCollectionRowPaths(
  schema: Readonly<WtSchema>,
  collectionPath: string,
  index: number,
  rowRegistry?: CollectionRowRegistry,
): string[] {
  const itemSchema = Object.hasOwn(schema, collectionPath)
    ? schema[collectionPath]?.collection?.itemSchema
    : undefined;
  if (!itemSchema) return [];

  const paths: string[] = [];
  const seen = new Set<string>();
  const nestedCollections: string[] = [];
  for (const [fieldName, fieldDef] of Object.entries(itemSchema)) {
    const itemPath = `${collectionPath}[${index}].${fieldName}`;
    if (!Object.hasOwn(schema, itemPath)) continue;
    paths.push(itemPath);
    seen.add(itemPath);
    if (fieldDef.collection?.itemSchema) {
      nestedCollections.push(itemPath);
    }
  }

  const rowPrefix = `${collectionPath}[${index}].`;
  if (rowRegistry?.hasAdHocPatchedPaths(rowPrefix)) {
    for (const path of Object.keys(schema)) {
      if (path.startsWith(rowPrefix) && !seen.has(path)) {
        paths.push(path);
        seen.add(path);
      }
    }
  }

  if (nestedCollections.length === 0) {
    return paths;
  }

  if (rowRegistry) {
    for (const nestedPath of nestedCollections) {
      for (const row of rowRegistry.getRows(nestedPath)) {
        for (const descPath of collectCollectionRowPaths(
          schema,
          nestedPath,
          row.index,
          rowRegistry,
        )) {
          if (!seen.has(descPath)) {
            paths.push(descPath);
            seen.add(descPath);
          }
        }
      }
    }
    return paths;
  }

  for (const path of Object.keys(schema)) {
    if (path.startsWith(rowPrefix) && !seen.has(path)) {
      paths.push(path);
      seen.add(path);
    }
  }
  return paths;
}

/**
 * Remove all fields for a collection item index (including materialized nested descendants) from
 * schema, graph, and stage deletions. Returns removed field paths.
 */
export function executeRemoveCollectionItem(
  command: RemoveItemCommand,
  schema: WtSchema,
  compiledFields: Map<string, CompiledField>,
  dependencyGraph: DependencyGraph,
  blackboard: IBlackboard,
  transactionCoordinator: TransactionCoordinator,
  useIncrementalWildcards: boolean = false,
  preCollectedPaths?: readonly string[],
): string[] {
  const collectionField = Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
  if (!collectionField?.collection?.itemSchema) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: No collection schema defined at "${command.path}"`,
    );
  }

  const targetPaths =
    preCollectedPaths ?? collectCollectionRowPaths(schema, command.path, command.index);
  const removedPaths: string[] = [];

  for (const itemPath of targetPaths) {
    if (!Object.hasOwn(schema, itemPath)) continue;
    removedPaths.push(itemPath);
    dependencyGraph.unregister(itemPath);
    compiledFields.delete(itemPath);
    delete schema[itemPath];
    if (!transactionCoordinator.isActive()) {
      blackboard.delete(itemPath);
    }
  }

  if (removedPaths.length === 0) return removedPaths;

  if (useIncrementalWildcards) {
    for (const path of removedPaths) {
      const wildcardPath = normalizeWildcardPath(path);
      dependencyGraph.removeWildcardEdge(wildcardPath, path);
    }
  } else {
    syncCollectionWildcards(schema, dependencyGraph, command.path);
  }

  for (const path of removedPaths) {
    transactionCoordinator.stageDeletion(path, true);
  }
  return removedPaths;
}

export interface NestedCollectionRowBackup {
  readonly path: string;
  readonly rows: Map<string, number>;
  readonly maxIndex: number | undefined;
}

/**
 * Owns transactional collection row identity (`key <-> concreteIndex`), cached sorted row lists,
 * monotonic per-collection max indices, and global row key sequence generation.
 */
export class CollectionRowRegistry {
  private rows = new Map<string, Map<string, number>>();
  private maxIndex = new Map<string, number>();
  private readonly cache = new Map<string, readonly CollectionRowEntry[]>();
  private readonly adHocRowPrefixes = new Set<string>();
  private rowKeySeq = 0;

  clear(): void {
    this.rows.clear();
    this.maxIndex.clear();
    this.cache.clear();
    this.adHocRowPrefixes.clear();
    this.rowKeySeq = 0;
  }

  trackAdHocRowField(path: string, rowPrefix: string, itemSchema: Readonly<WtSchema>): void {
    const relative = path.slice(rowPrefix.length);
    if (!relative || Object.hasOwn(itemSchema, relative)) return;
    // A terminal index belongs to the field name. Only a complete row prefix has descendants.
    const bracket = relative.search(ROW_INDEX_PATTERN);
    const nestedName = bracket > 0 ? relative.slice(0, bracket) : undefined;
    const declaredNestedCollection =
      nestedName !== undefined &&
      Object.hasOwn(itemSchema, nestedName) &&
      itemSchema[nestedName]?.collection !== undefined;
    if (!declaredNestedCollection) this.adHocRowPrefixes.add(rowPrefix);
  }

  hasAdHocPatchedPaths(rowPrefix: string): boolean {
    if (this.adHocRowPrefixes.size === 0) return false;
    if (this.adHocRowPrefixes.has(rowPrefix)) return true;
    for (const prefix of this.adHocRowPrefixes) {
      if (prefix.startsWith(rowPrefix)) return true;
    }
    return false;
  }

  getRowKeySeq(): number {
    return this.rowKeySeq;
  }

  setRowKeySeq(seq: number): void {
    this.rowKeySeq = seq;
  }

  getMaxIndex(collectionPath: string): number | undefined {
    return this.maxIndex.get(collectionPath);
  }

  /** Number of materialized rows currently tracked for a single collection path. */
  getRowCount(collectionPath: string): number {
    return this.rows.get(collectionPath)?.size ?? 0;
  }

  /** Total materialized rows across all tracked collections in the engine. */
  getTotalRowCount(): number {
    let total = 0;
    for (const rows of this.rows.values()) {
      total += rows.size;
    }
    return total;
  }

  /** Per-collection materialized index sets for resource-limit checks. */
  getTrackedCollections(): ReadonlyMap<string, ReadonlyMap<string, number>> {
    return this.rows;
  }

  /** A terminal wildcard enumerates rows, including those with no materialized fields. */
  getRowKeys(collectionPattern: string): string[] {
    if (collectionPattern.includes(ROW_WILDCARD) === false) {
      return this.getRows(collectionPattern).map((row) => row.key);
    }
    const matcher = wildcardPatternToRegex(collectionPattern);
    const paths = Array.from(this.rows.keys()).filter((path) => matcher.test(path));
    return paths
      .sort(compareWildcardPaths)
      .flatMap((path) => this.getRows(path).map((row) => row.key));
  }

  getRows(collectionPath: string): readonly CollectionRowEntry[] {
    const cached = this.cache.get(collectionPath);
    if (cached) return cached;
    const rows = this.rows.get(collectionPath);
    if (!rows || rows.size === 0) {
      const empty: readonly CollectionRowEntry[] = Object.freeze([]);
      this.cache.set(collectionPath, empty);
      return empty;
    }
    const entries = Array.from(rows.entries(), ([key, index]) =>
      Object.freeze({ key, index }),
    ).sort((a, b) => a.index - b.index);
    const frozen = Object.freeze(entries);
    this.cache.set(collectionPath, frozen);
    return frozen;
  }

  getRowKey(collectionPath: string, index: number): string | undefined {
    const rows = this.rows.get(collectionPath);
    if (!rows) return undefined;
    for (const [key, concreteIndex] of rows.entries()) {
      if (concreteIndex === index) return key;
    }
    return undefined;
  }

  getConcreteIndex(collectionPath: string, rowKey: string): number | undefined {
    return this.rows.get(collectionPath)?.get(rowKey);
  }

  resolvePath(collectionPath: string, rowKey: string, fieldName: string): string {
    const concreteIndex = this.rows.get(collectionPath)?.get(rowKey);
    return concreteIndex === undefined ? '' : `${collectionPath}[${concreteIndex}].${fieldName}`;
  }

  registerRow(collectionPath: string, concreteIndex: number): string | undefined {
    let rows = this.rows.get(collectionPath);
    if (!rows) {
      rows = new Map();
      this.rows.set(collectionPath, rows);
    }
    const prevMax = this.maxIndex.get(collectionPath);
    if (prevMax === undefined || concreteIndex > prevMax) {
      this.maxIndex.set(collectionPath, concreteIndex);
    }
    for (const existingIndex of rows.values()) {
      if (existingIndex === concreteIndex) {
        this.cache.delete(collectionPath);
        return undefined;
      }
    }
    const key = this.nextRowKey(collectionPath);
    rows.set(key, concreteIndex);
    this.cache.delete(collectionPath);
    return key;
  }

  captureNestedRows(collectionPath: string, concreteIndex: number): NestedCollectionRowBackup[] {
    const nestedPrefix = `${collectionPath}[${concreteIndex}].`;
    const captured: NestedCollectionRowBackup[] = [];
    for (const [trackedPath, trackedRows] of this.rows.entries()) {
      if (trackedPath.startsWith(nestedPrefix)) {
        captured.push({
          path: trackedPath,
          rows: new Map(trackedRows),
          maxIndex: this.maxIndex.get(trackedPath),
        });
      }
    }
    return captured;
  }

  unregisterRow(collectionPath: string, concreteIndex: number): void {
    const rows = this.rows.get(collectionPath);
    if (rows) {
      for (const [key, existingIndex] of rows.entries()) {
        if (existingIndex === concreteIndex) {
          rows.delete(key);
          break;
        }
      }
      if (rows.size === 0) {
        this.rows.delete(collectionPath);
        this.maxIndex.delete(collectionPath);
      } else if (this.maxIndex.get(collectionPath) === concreteIndex) {
        let nextMax = -1;
        for (const remainingIndex of rows.values()) {
          if (remainingIndex > nextMax) nextMax = remainingIndex;
        }
        this.maxIndex.set(collectionPath, nextMax);
      }
    }
    this.cache.delete(collectionPath);

    const nestedPrefix = `${collectionPath}[${concreteIndex}].`;
    for (const trackedPath of Array.from(this.rows.keys())) {
      if (trackedPath.startsWith(nestedPrefix)) {
        this.rows.delete(trackedPath);
        this.maxIndex.delete(trackedPath);
        this.cache.delete(trackedPath);
      }
    }
  }

  undoAppendRow(
    collectionPath: string,
    concreteIndex: number,
    prevMaxIndex: number | undefined,
    prevRowKeySeq: number,
  ): void {
    const rows = this.rows.get(collectionPath);
    if (rows) {
      for (const [key, existingIndex] of rows.entries()) {
        if (existingIndex === concreteIndex) {
          rows.delete(key);
          break;
        }
      }
      if (rows.size === 0) {
        this.rows.delete(collectionPath);
      }
    }
    if (prevMaxIndex === undefined) {
      this.maxIndex.delete(collectionPath);
    } else {
      this.maxIndex.set(collectionPath, prevMaxIndex);
    }
    this.cache.delete(collectionPath);
    this.rowKeySeq = prevRowKeySeq;
  }

  undoRemoveRow(
    collectionPath: string,
    concreteIndex: number,
    removedRowKey: string | undefined,
    prevMaxIndex: number | undefined,
    removedNestedRows: readonly NestedCollectionRowBackup[],
  ): void {
    if (removedRowKey !== undefined) {
      let rows = this.rows.get(collectionPath);
      if (!rows) {
        rows = new Map<string, number>();
        this.rows.set(collectionPath, rows);
      }
      rows.set(removedRowKey, concreteIndex);
    }
    if (prevMaxIndex === undefined) {
      this.maxIndex.delete(collectionPath);
    } else {
      this.maxIndex.set(collectionPath, prevMaxIndex);
    }
    this.cache.delete(collectionPath);

    for (const nested of removedNestedRows) {
      this.rows.set(nested.path, new Map(nested.rows));
      if (nested.maxIndex !== undefined) {
        this.maxIndex.set(nested.path, nested.maxIndex);
      }
      this.cache.delete(nested.path);
    }
  }

  exportRows(): Record<string, readonly CollectionRowEntry[]> {
    const result: Record<string, readonly CollectionRowEntry[]> = {};
    for (const collectionPath of this.rows.keys()) {
      const rows = this.getRows(collectionPath);
      if (rows.length > 0) {
        setOwnProperty(
          result,
          collectionPath,
          rows.map((row) => ({ key: row.key, index: row.index })),
        );
      }
    }
    return result;
  }

  restoreRows(
    schema: WtSchema,
    rows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
  ): void {
    this.cache.clear();
    if (!rows) {
      for (const collectionPath of Array.from(this.rows.keys())) {
        if (this.isEmptyItemSchemaCollection(schema, collectionPath)) {
          this.rows.delete(collectionPath);
          this.maxIndex.delete(collectionPath);
        }
      }
      this.reconcileAll(schema);
      return;
    }

    let maxSeq = 0;
    const pendingRows = new Map<string, Map<string, number>>();
    for (const [collectionPath, entries] of Object.entries(rows)) {
      if (!Array.isArray(entries)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Invalid imported rowKeys for collection "${collectionPath}": expected an array`,
        );
      }
      const validIndices = this.isEmptyItemSchemaCollection(schema, collectionPath)
        ? new Set(
            entries
              .filter(
                (e) =>
                  typeof e === 'object' &&
                  e !== null &&
                  Number.isSafeInteger(e.index) &&
                  e.index >= 0,
              )
              .map((e) => e.index),
          )
        : new Set(listCollectionIndices(schema, collectionPath));
      const rowMap = new Map<string, number>();
      const seenIndices = new Set<number>();
      for (const entry of entries) {
        if (
          typeof entry !== 'object' ||
          entry === null ||
          typeof entry.key !== 'string' ||
          entry.key.length === 0 ||
          !Number.isSafeInteger(entry.index) ||
          entry.index < 0
        ) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Invalid imported rowKey entry for collection "${collectionPath}"`,
          );
        }
        if (rowMap.has(entry.key)) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Duplicate imported rowKey "${entry.key}" in collection "${collectionPath}"`,
          );
        }
        maxSeq = Math.max(maxSeq, importedRowKeySequence(entry.key));
        if (!validIndices.has(entry.index) || seenIndices.has(entry.index)) continue;
        rowMap.set(entry.key, entry.index);
        seenIndices.add(entry.index);
      }
      if (rowMap.size > 0) {
        pendingRows.set(collectionPath, rowMap);
      }
    }
    this.rows.clear();
    this.maxIndex.clear();
    for (const [collectionPath, rowMap] of pendingRows) {
      this.rows.set(collectionPath, rowMap);
    }
    this.rowKeySeq = Math.max(this.rowKeySeq, maxSeq);
    this.reconcileAll(schema, rows);
  }

  reconcileAll(
    schema: WtSchema,
    savedRows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
  ): void {
    const roots = this.collectSchemaCollectionRoots(schema, savedRows);
    // Compiled snapshots contain concrete fields that were added outside their item template.
    this.adHocRowPrefixes.clear();
    if (roots.size > 0) {
      for (const path of Object.keys(schema)) {
        for (const match of path.matchAll(/\[(?:0|[1-9]\d*)\]\./g)) {
          if (match.index === undefined) continue;
          const collectionPath = path.slice(0, match.index);
          const itemSchema = Object.hasOwn(schema, collectionPath)
            ? schema[collectionPath]?.collection?.itemSchema
            : undefined;
          if (itemSchema) {
            const rowPrefix = path.slice(0, match.index + match[0].length);
            this.trackAdHocRowField(path, rowPrefix, itemSchema);
          }
        }
      }
    }
    for (const trackedPath of Array.from(this.rows.keys())) {
      if (!roots.has(trackedPath)) {
        this.rows.delete(trackedPath);
        this.cache.delete(trackedPath);
      }
    }
    for (const root of roots) {
      this.reconcileCollection(schema, root);
    }
  }

  hasDeltasChanged(
    baseline: ReadonlyMap<string, ReadonlyMap<string, number | undefined>>,
  ): boolean {
    if (baseline.size === 0) return false;
    for (const [collectionPath, keys] of baseline) {
      const current = this.rows.get(collectionPath);
      for (const [rowKey, initialIndex] of keys) {
        if (current?.get(rowKey) !== initialIndex) {
          return true;
        }
      }
    }
    return false;
  }

  hasSnapshotChanged(prior: ReadonlyMap<string, ReadonlyMap<string, number>>): boolean {
    if (this.rows.size !== prior.size) return true;
    for (const [collectionPath, currentRows] of this.rows.entries()) {
      const priorRows = prior.get(collectionPath);
      if (!priorRows || priorRows.size !== currentRows.size) return true;
      for (const [rowKey, index] of currentRows.entries()) {
        if (priorRows.get(rowKey) !== index) return true;
      }
    }
    return false;
  }

  cloneRowsMap(): Map<string, Map<string, number>> {
    const copy = new Map<string, Map<string, number>>();
    for (const [collectionPath, rows] of this.rows.entries()) {
      copy.set(collectionPath, new Map(rows));
    }
    return copy;
  }

  cloneMaxIndexMap(): Map<string, number> {
    return new Map(this.maxIndex);
  }

  cloneAdHocRowPrefixes(): Set<string> {
    return new Set(this.adHocRowPrefixes);
  }

  restoreFromBackup(
    rows: ReadonlyMap<string, ReadonlyMap<string, number>>,
    maxIndex: ReadonlyMap<string, number>,
    rowKeySeq: number,
    adHocRowPrefixes?: ReadonlySet<string>,
  ): void {
    this.rows = new Map(
      Array.from(rows.entries(), ([collectionPath, entries]) => [collectionPath, new Map(entries)]),
    );
    this.maxIndex = new Map(maxIndex);
    this.adHocRowPrefixes.clear();
    if (adHocRowPrefixes) {
      for (const prefix of adHocRowPrefixes) {
        this.adHocRowPrefixes.add(prefix);
      }
    }
    this.cache.clear();
    this.rowKeySeq = rowKeySeq;
  }

  private nextRowKey(collectionPath: string): string {
    if (!Number.isSafeInteger(this.rowKeySeq) || this.rowKeySeq >= Number.MAX_SAFE_INTEGER) {
      throw new WtProtocolError(
        ErrorCode.CollectionLimitExceeded,
        'Collection row key sequence exceeded maximum safe integer',
      );
    }
    this.rowKeySeq += 1;
    return `${collectionPath}#${this.rowKeySeq}`;
  }

  private collectSchemaCollectionRoots(
    schema: WtSchema,
    savedRows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
  ): Set<string> {
    const roots = new Set<string>();
    for (const [path, field] of Object.entries(schema)) {
      if (field.collection) roots.add(path);
      const match = ROW_FIELD_PATTERN.exec(path);
      // Keep inferred rows when compiling a flat schema or reading legacy snapshots.
      // A keyed snapshot can distinguish an ad-hoc bracketed field from a real row.
      if (match?.[1] && (!savedRows || Object.hasOwn(savedRows, match[1]))) roots.add(match[1]);
    }
    return roots;
  }

  private isEmptyItemSchemaCollection(schema: WtSchema, collectionPath: string): boolean {
    const itemSchema = Object.hasOwn(schema, collectionPath)
      ? schema[collectionPath]?.collection?.itemSchema
      : undefined;
    return itemSchema !== undefined && Object.keys(itemSchema).length === 0;
  }

  private reconcileCollection(schema: WtSchema, collectionPath: string): void {
    const indices = this.isEmptyItemSchemaCollection(schema, collectionPath)
      ? Array.from(new Set(this.rows.get(collectionPath)?.values() ?? [])).sort((a, b) => a - b)
      : listCollectionIndices(schema, collectionPath);
    const indexSet = new Set(indices);
    const existing = this.rows.get(collectionPath) ?? new Map<string, number>();
    const next = new Map<string, number>();
    const indexToKey = new Map<number, string>();

    for (const [key, concreteIndex] of existing.entries()) {
      if (indexSet.has(concreteIndex) && !indexToKey.has(concreteIndex)) {
        indexToKey.set(concreteIndex, key);
      }
    }
    for (const concreteIndex of indices) {
      const key = indexToKey.get(concreteIndex) ?? this.nextRowKey(collectionPath);
      next.set(key, concreteIndex);
    }

    if (next.size === 0) {
      this.rows.delete(collectionPath);
      this.maxIndex.delete(collectionPath);
    } else {
      this.rows.set(collectionPath, next);
      const lastIndex = indices[indices.length - 1];
      if (lastIndex !== undefined) {
        this.maxIndex.set(collectionPath, lastIndex);
      }
    }
    this.cache.delete(collectionPath);
  }
}
