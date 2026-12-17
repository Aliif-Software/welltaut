import { ErrorCode } from '../constants';
import { type DependencyGraph, wildcardPatternToRegex } from '../graph/dependency-graph';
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
  compareWildcardPaths,
  templateRows,
  normalizeToWildcard,
  innermostRowOwner,
  rowSegments,
  ROW_WILDCARD,
} from './path';
import { RowMap } from './row-index';
import {
  importedRowKeySequence,
  schemaRowIndices,
  existingCollectionIndices as listCollectionIndices,
} from './state-io';
import { setOwnProperty, type TransactionCoordinator } from './transaction';
import type { CompiledField } from './visibility-runtime';

export { listCollectionIndices };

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
  compiledFields: ReadonlyMap<string, CompiledField>,
  dependencyGraph: DependencyGraph,
  transactionCoordinator: TransactionCoordinator,
  compileField: (
    path: string,
    field: WtField,
    initializeValue: boolean,
    initialValueOverride?: EngineValue,
  ) => void,
  scheduleField: (path: string) => void,
  nextIndex: number,
  applyDefaults: boolean,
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
    if (Object.hasOwn(schema, itemPath)) continue;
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
    const initializeValue = initialOverride !== undefined || applyDefaults;
    compileField(path, field, initializeValue, initialOverride);
  }

  const newPaths = newFields.map((entry) => entry.path);

  for (const path of newPaths) {
    const wildcardPath = normalizeToWildcard(path);
    dependencyGraph.addWildcardEdge(wildcardPath, path);
  }
  if (wildcardConcretePaths) {
    for (const path of newPaths) {
      dependencyGraph.wireWildcardEdgesForTarget(path, wildcardConcretePaths);
    }
  }

  onRowMaterialized?.(nextIndex);

  for (const path of newPaths) {
    const field = compiledFields.get(path);
    if (field?.ruleAST?.ok || field?.visibilityAST?.ok) scheduleField(path);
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
  rowRegistry: CollectionRowRegistry,
  includeDescendants = true,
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
  for (const path of rowRegistry.adHocPaths(rowPrefix)) {
    if (!seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
  }

  if (!includeDescendants || nestedCollections.length === 0) {
    return paths;
  }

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

/**
 * Remove all fields for a collection item index (including materialized nested descendants) from
 * schema, graph, and stage deletions. Returns removed field paths.
 */
export function executeRemoveCollectionItem(
  command: RemoveItemCommand,
  schema: WtSchema,
  dependencyGraph: DependencyGraph,
  blackboard: IBlackboard,
  transactionCoordinator: TransactionCoordinator,
  targetPaths: readonly string[],
): string[] {
  const collectionField = Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
  if (!collectionField?.collection?.itemSchema) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: No collection schema defined at "${command.path}"`,
    );
  }

  const removedPaths: string[] = [];

  for (const itemPath of targetPaths) {
    if (!Object.hasOwn(schema, itemPath)) continue;
    removedPaths.push(itemPath);
    dependencyGraph.unregister(itemPath);
    delete schema[itemPath];
    if (!transactionCoordinator.isActive()) {
      blackboard.delete(itemPath);
    }
  }

  if (removedPaths.length === 0) return removedPaths;

  for (const path of removedPaths) {
    const wildcardPath = normalizeToWildcard(path);
    dependencyGraph.removeWildcardEdge(wildcardPath, path);
  }

  for (const path of removedPaths) {
    transactionCoordinator.stageDeletion(path, true);
  }
  return removedPaths;
}

export interface NestedCollectionRowBackup {
  readonly path: string;
  readonly rows: Map<string, number>;
}

// Each bit represents an index, then a nonempty word in the level below.
// Word zero needs no parent. Safe integers require at most eleven levels,
// even for very sparse rows. Only nonempty words occupy space.
class RowIndices {
  private readonly levels: Map<number, number>[] = [];

  update(index: number, add: boolean): void {
    for (let level = 0; ; level++) {
      const words = (this.levels[level] ??= new Map());
      const word = Math.floor(index / 32);
      const bit = 1 << (index % 32);
      const before = words.get(word) ?? 0;
      const after = add ? before | bit : before & ~bit;
      if (after) words.set(word, after);
      else words.delete(word);
      if (word === 0 || (before === 0) === (after === 0)) break;
      index = word;
    }
  }

  maximum(): number | undefined {
    let word = 0;
    for (let level = this.levels.length - 1; level >= 0; level--) {
      const mask = this.levels[level]?.get(word);
      if (mask) word = word * 32 + 31 - Math.clz32(mask);
    }
    return this.levels[0]?.size ? word : undefined;
  }
}

export class CollectionRowRegistry {
  private readonly rows = new Map<string, Map<string, number>>();
  private readonly keysByIndex = new Map<string, RowMap<number, string>>();
  private totalRows = 0;
  private readonly indices = new Map<string, RowIndices>();
  private readonly cache = new Map<string, readonly CollectionRowEntry[]>();
  private readonly descendants = new Map<string, Set<string>>();
  private readonly extras = new Map<string, Set<string>>();
  private rowKeySeq = 0;

  clear(): void {
    this.rows.clear();
    this.keysByIndex.clear();
    this.totalRows = 0;
    this.indices.clear();
    this.cache.clear();
    this.descendants.clear();
    this.extras.clear();
    this.rowKeySeq = 0;
  }

  private track(index: Map<string, Set<string>>, prefix: string, path: string, add: boolean): void {
    let bucket = index.get(prefix);
    if (add) {
      if (!bucket) index.set(prefix, (bucket = new Set()));
      bucket.add(path);
    } else if (bucket?.delete(path) && bucket.size === 0) index.delete(prefix);
  }

  private trackCollection(path: string, add: boolean): void {
    for (const { end } of rowSegments(path)) {
      this.track(this.descendants, path.slice(0, end + 1), path, add);
    }
  }

  // Declared fields are reached through the item schema. Keep exact paths for
  // everything else, including descendants below an implicit collection.
  trackField(path: string, schema?: Readonly<WtSchema>): void {
    if (!schema && !this.extras.size) return;
    const rows = rowSegments(path);
    for (const [i, row] of rows.entries()) {
      const prefix = path.slice(0, row.end + 1);
      if (!schema) {
        this.track(this.extras, prefix, path, false);
        continue;
      }
      const fields = schema[row.collectionPath]?.collection?.itemSchema;
      if (!fields) continue;
      const child = rows[i + 1];
      const name = path.slice(prefix.length, child?.start);
      if (
        Object.hasOwn(fields, name) &&
        (!child || (fields[name]?.collection && schema[child.collectionPath]?.collection))
      )
        continue;
      this.track(this.extras, prefix, path, true);
    }
  }

  hasAdHocPatchedPaths(rowPrefix: string): boolean {
    return this.extras.has(rowPrefix);
  }

  adHocPaths(rowPrefix: string): Iterable<string> {
    return this.extras.get(rowPrefix) ?? [];
  }

  getRowKeySeq(): number {
    return this.rowKeySeq;
  }

  setRowKeySeq(seq: number): void {
    this.rowKeySeq = seq;
  }

  getMaxIndex(collectionPath: string): number | undefined {
    return this.indices.get(collectionPath)?.maximum();
  }

  /** Number of materialized rows currently tracked for a single collection path. */
  getRowCount(collectionPath: string): number {
    return this.rows.get(collectionPath)?.size ?? 0;
  }

  /** Total materialized rows across all tracked collections in the engine. */
  getTotalRowCount(): number {
    return this.totalRows;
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
    const first = templateRows(collectionPattern)[0];
    const candidates =
      first && first.index !== '*'
        ? (this.descendants.get(collectionPattern.slice(0, first.end + 1)) ?? [])
        : this.rows.keys();
    const paths = Array.from(candidates).filter((path) => matcher.test(path));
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
    return this.keysByIndex.get(collectionPath)?.get(index);
  }

  getConcreteIndex(collectionPath: string, rowKey: string): number | undefined {
    return this.rows.get(collectionPath)?.get(rowKey);
  }

  resolvePath(collectionPath: string, rowKey: string, fieldName: string): string {
    const concreteIndex = this.rows.get(collectionPath)?.get(rowKey);
    return concreteIndex === undefined ? '' : `${collectionPath}[${concreteIndex}].${fieldName}`;
  }

  registerRow(collectionPath: string, concreteIndex: number): string | undefined {
    if (this.getRowKey(collectionPath, concreteIndex) !== undefined) return undefined;
    const key = this.nextRowKey(collectionPath);
    this.addRow(collectionPath, key, concreteIndex);
    return key;
  }

  private addRow(path: string, key: string, index: number): void {
    let rows = this.rows.get(path);
    let keys = this.keysByIndex.get(path);
    if (!rows || !keys) {
      rows = new Map();
      keys = new RowMap();
      this.rows.set(path, rows);
      this.keysByIndex.set(path, keys);
      this.indices.set(path, new RowIndices());
      this.trackCollection(path, true);
    }
    rows.set(key, index);
    keys.set(index, key);
    this.indices.get(path)?.update(index, true);
    this.totalRows++;
    this.cache.delete(path);
  }

  private deleteRow(path: string, index: number): void {
    const key = this.getRowKey(path, index);
    if (key === undefined) return;
    const rows = this.rows.get(path);
    rows?.delete(key);
    this.keysByIndex.get(path)?.delete(index);
    this.indices.get(path)?.update(index, false);
    this.totalRows--;
    if (!rows?.size) this.replaceRows(path);
    this.cache.delete(path);
  }

  private replaceRows(path: string, rows?: Map<string, number>): void {
    this.totalRows -= this.getRowCount(path);
    this.cache.delete(path);
    if (!rows?.size) {
      if (this.rows.delete(path)) this.trackCollection(path, false);
      this.keysByIndex.delete(path);
      this.indices.delete(path);
      return;
    }
    const keys = new RowMap<number, string>();
    const indices = new RowIndices();
    for (const [key, index] of rows) {
      keys.set(index, key);
      indices.update(index, true);
    }
    if (!this.rows.has(path)) this.trackCollection(path, true);
    this.rows.set(path, rows);
    this.keysByIndex.set(path, keys);
    this.indices.set(path, indices);
    this.totalRows += rows.size;
  }

  captureNestedRows(collectionPath: string, concreteIndex: number): NestedCollectionRowBackup[] {
    const captured: NestedCollectionRowBackup[] = [];
    for (const path of this.descendants.get(`${collectionPath}[${concreteIndex}].`) ?? []) {
      captured.push({ path, rows: new Map(this.rows.get(path)) });
    }
    return captured;
  }

  unregisterRow(collectionPath: string, concreteIndex: number): void {
    this.deleteRow(collectionPath, concreteIndex);
    for (const path of this.descendants.get(`${collectionPath}[${concreteIndex}].`) ?? []) {
      this.replaceRows(path);
    }
  }

  undoAppendRow(collectionPath: string, concreteIndex: number, prevRowKeySeq: number): void {
    this.deleteRow(collectionPath, concreteIndex);
    this.cache.delete(collectionPath);
    this.rowKeySeq = prevRowKeySeq;
  }

  undoRemoveRow(
    collectionPath: string,
    concreteIndex: number,
    removedRowKey: string | undefined,
    removedNestedRows: readonly NestedCollectionRowBackup[],
  ): void {
    if (removedRowKey !== undefined) {
      this.addRow(collectionPath, removedRowKey, concreteIndex);
    }
    this.cache.delete(collectionPath);

    for (const nested of removedNestedRows) {
      this.replaceRows(nested.path, new Map(nested.rows));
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
          this.replaceRows(collectionPath);
        }
      }
      this.reconcileAll(schema);
      return;
    }

    const indices = schemaRowIndices(schema);
    let maxSeq = 0;
    const pendingRows = new Map<string, Map<string, number>>();
    for (const [collectionPath, entries] of Object.entries(rows)) {
      if (!Array.isArray(entries)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Invalid imported rowKeys for collection "${collectionPath}": expected an array`,
        );
      }
      const empty = this.isEmptyItemSchemaCollection(schema, collectionPath);
      const validIndices = indices.get(collectionPath);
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
        if ((!empty && !validIndices?.has(entry.index)) || seenIndices.has(entry.index)) continue;
        rowMap.set(entry.key, entry.index);
        seenIndices.add(entry.index);
      }
      if (rowMap.size > 0) {
        pendingRows.set(collectionPath, rowMap);
      }
    }
    maxSeq = Math.max(this.rowKeySeq, maxSeq);
    this.clear();
    for (const [collectionPath, rowMap] of pendingRows) {
      this.replaceRows(collectionPath, rowMap);
    }
    this.rowKeySeq = maxSeq;
    this.reconcileAll(schema, rows, indices);
  }

  reconcileAll(
    schema: WtSchema,
    savedRows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
    indices = schemaRowIndices(schema),
  ): void {
    const roots = this.collectSchemaCollectionRoots(schema, savedRows);
    // Compiled snapshots contain concrete fields that were added outside their item template.
    this.extras.clear();
    if (roots.size) for (const path of Object.keys(schema)) this.trackField(path, schema);
    for (const trackedPath of Array.from(this.rows.keys())) {
      if (!roots.has(trackedPath)) {
        this.replaceRows(trackedPath);
      }
    }
    for (const root of roots) {
      this.reconcileCollection(schema, root, indices.get(root));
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

  restoreFromBackup(
    rows: ReadonlyMap<string, ReadonlyMap<string, number>>,
    rowKeySeq: number,
    schema: Readonly<WtSchema>,
  ): void {
    this.clear();
    for (const [path, entries] of rows) this.replaceRows(path, new Map(entries));
    for (const path of Object.keys(schema)) this.trackField(path, schema);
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
      const owner = innermostRowOwner(path);
      // Keyed snapshots distinguish ad-hoc declarations from inferred flat rows.
      if (owner && (savedRows === undefined || Object.hasOwn(savedRows, owner.collectionPath)))
        roots.add(owner.collectionPath);
    }
    return roots;
  }

  private isEmptyItemSchemaCollection(schema: WtSchema, collectionPath: string): boolean {
    const itemSchema = Object.hasOwn(schema, collectionPath)
      ? schema[collectionPath]?.collection?.itemSchema
      : undefined;
    return itemSchema !== undefined && Object.keys(itemSchema).length === 0;
  }

  private reconcileCollection(
    schema: WtSchema,
    collectionPath: string,
    present?: ReadonlySet<number>,
  ): void {
    const indices = Array.from(
      this.isEmptyItemSchemaCollection(schema, collectionPath)
        ? (this.keysByIndex.get(collectionPath)?.keys() ?? [])
        : (present ?? []),
    ).sort((a, b) => a - b);
    const next = new Map<string, number>();
    const indexToKey = this.keysByIndex.get(collectionPath);
    for (const concreteIndex of indices) {
      const key = indexToKey?.get(concreteIndex) ?? this.nextRowKey(collectionPath);
      next.set(key, concreteIndex);
    }

    this.replaceRows(collectionPath, next);
  }
}
