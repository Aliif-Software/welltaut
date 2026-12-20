import { ErrorCode } from '../constants';
import { type DependencyGraph, wildcardMatcher } from '../graph/dependency-graph';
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
  rowSegments,
  ROW_WILDCARD,
  type RowScope,
} from './path';
import { RowMap } from './row-index';
import { RowOrder, type RowBaseline } from './row-order';
import {
  importedRowKeySequence,
  schemaRowIndices,
  existingCollectionIndices as listCollectionIndices,
} from './state-io';
import { setOwnProperty, type StructuralUndoOp, type TransactionCoordinator } from './transaction';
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

  const newFields: Array<{ path: string; field: WtField; fieldName: string }> = [];
  for (const [fieldName, fieldDef] of Object.entries(itemSchema)) {
    const itemPath = `${command.path}[${nextIndex}].${fieldName}`;
    // An explicit sparse index can already contain a patched container or scalar.
    if (Object.hasOwn(schema, itemPath)) continue;
    // Keep field.value as the schema default so Reset and importState() do not treat creation overrides as schema defaults.
    const newField: WtField = { ...fieldDef };

    setOwnProperty(schema, itemPath, newField);
    onPathInserted?.(itemPath);
    newFields.push({ path: itemPath, field: newField, fieldName });
  }

  for (const { path, field, fieldName } of newFields) {
    const initialOverride =
      field.collection === undefined && Object.hasOwn(overrides, fieldName)
        ? overrides[fieldName]
        : undefined;
    // Replay retains the declared default for future resets without staging a temporary value.
    const initializeValue = initialOverride !== undefined || applyDefaults;
    compileField(path, field, initializeValue, initialOverride);
  }

  // Every field in one materialized row shares a canonical column prefix.
  const prefix = normalizeToWildcard(command.path) + ROW_WILDCARD + '.';
  const newPaths = newFields.map(({ path, fieldName }) => {
    dependencyGraph.addWildcardEdge(prefix + fieldName, path);
    return path;
  });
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

  // Word zero has no parent at any level. Visit those roots from low to
  // high, then the set bits in each word. Skip holes even at the slot limit.
  forEach(visit: (index: number) => void): void {
    const walk = (level: number, word: number) => {
      let mask = this.levels[level]?.get(word) ?? 0;
      while (mask) {
        const index = word * 32 + 31 - Math.clz32(mask & -mask);
        mask &= mask - 1;
        if (level) walk(level - 1, index);
        else visit(index);
      }
    };
    for (let level = 0; level < this.levels.length; level++) walk(level, 0);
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

type Listing = readonly CollectionRowEntry[];
interface Snapshots {
  numeric?: Listing;
  presentation?: Listing;
}
const emptyRows: Listing = Object.freeze([]);

export class CollectionRowRegistry {
  private readonly rows = new Map<string, Map<string, number>>();
  private readonly keysByIndex = new Map<string, RowMap<number, string>>();
  private totalRows = 0;
  private readonly orders = new Map<string, RowOrder>();

  order(path: string): RowOrder | undefined {
    return this.orders.get(path);
  }

  private orderedMap(path: string): Map<string, number> {
    const map = new Map<string, number>();
    this.orders.get(path)?.forEach((key, index) => map.set(key, index));
    return map;
  }
  private readonly indices = new Map<string, RowIndices>();
  private cache = new Map<string, Snapshots>();
  private readonly savedCaches: Map<string, Snapshots | undefined>[] = [];

  // Keep the first immutable entry, never a copy of the rows. Rollback and
  // inverse edits can then recover both original references in constant time.
  beginSnapshots(): void {
    this.savedCaches.push(new Map());
  }

  finishSnapshots(changes?: { paths: string[]; membership: Set<string> }): void {
    const saved = this.savedCaches.pop();
    if (!saved?.size) return;
    const changed = changes && new Set(changes.paths);
    const parent = changes && this.savedCaches.at(-1);
    for (const [path, before] of saved) {
      // A read-only child can fill a cold cache with its parent's staged
      // order. The parent still needs the original entry if it rolls back.
      if (parent && !parent.has(path)) parent.set(path, before);
      if (!changed?.has(path)) {
        if (before) this.cache.set(path, changes ? { ...this.cache.get(path), ...before } : before);
        else if (!changes) this.cache.delete(path);
        continue;
      }
      if (before?.numeric && !changes?.membership.has(path)) {
        this.cache.set(path, { ...this.cache.get(path), numeric: before.numeric });
      }
    }
  }

  resetSnapshots(): () => void {
    const saved = this.cache;
    this.cache = new Map();
    this.savedCaches.length = 0;
    return () => {
      this.cache = saved;
    };
  }

  private save(path: string, next?: Snapshots): void {
    if (!next && !this.cache.has(path)) return;
    const frame = this.savedCaches.at(-1);
    if (frame && !frame.has(path)) frame.set(path, this.cache.get(path));
    if (next) this.cache.set(path, next);
    else this.cache.delete(path);
  }

  invalidateOrder(path: string): void {
    const cached = this.cache.get(path);
    if (cached?.presentation)
      this.save(path, cached.numeric ? { numeric: cached.numeric } : undefined);
  }

  getPresentationRows(path: string): Listing {
    const cached = this.cache.get(path);
    if (cached?.presentation) return cached.presentation;
    const presentation = this.orders.get(path)?.rows() ?? emptyRows;
    this.save(path, { ...cached, presentation });
    return presentation;
  }
  private readonly descendants = new Map<string, Set<string>>();
  private readonly extras = new Map<string, Set<string>>();
  private rowKeySeq = 0;

  clear(): void {
    this.orders.clear();
    this.rows.clear();
    this.keysByIndex.clear();
    this.totalRows = 0;
    this.indices.clear();
    for (const path of this.cache.keys()) this.save(path);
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
  trackField(path: string, schema?: Readonly<WtSchema>, scope?: RowScope): void {
    if (!schema && !this.extras.size) return;
    const rows = scope?.indices ?? rowSegments(path);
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
    const matcher = wildcardMatcher(collectionPattern);
    const first = templateRows(collectionPattern)[0];
    const candidates =
      first && first.index !== '*'
        ? (this.descendants.get(collectionPattern.slice(0, first.end + 1)) ?? [])
        : this.rows.keys();
    const paths = Array.from(candidates).filter(matcher);
    return paths
      .sort(compareWildcardPaths)
      .flatMap((path) => this.getRows(path).map((row) => row.key));
  }

  // Numeric listings and detached exports share one sparse traversal.
  // A checkpoint never needs to populate the public snapshot cache first.
  private numericRows(path: string): CollectionRowEntry[] {
    const keys = this.keysByIndex.get(path);
    const rows: CollectionRowEntry[] = [];
    this.indices.get(path)?.forEach((index) => {
      const key = keys?.get(index);
      if (key !== undefined) rows.push({ key, index });
    });
    return rows;
  }

  getRows(collectionPath: string): readonly CollectionRowEntry[] {
    const cached = this.cache.get(collectionPath);
    if (cached?.numeric) return cached.numeric;
    const entries = this.numericRows(collectionPath);
    if (!entries.length) return emptyRows;
    entries.forEach(Object.freeze);
    const frozen = Object.freeze(entries);
    this.save(collectionPath, { ...cached, numeric: frozen });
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

  private addRow(path: string, key: string, index: number, rank?: number): void {
    let rows = this.rows.get(path);
    let keys = this.keysByIndex.get(path);
    if (!rows || !keys) {
      rows = new Map();
      keys = new RowMap();
      this.rows.set(path, rows);
      this.keysByIndex.set(path, keys);
      this.indices.set(path, new RowIndices());
      this.orders.set(path, new RowOrder());
      this.trackCollection(path, true);
    }
    this.orders.get(path)?.add(key, index, rank);
    rows.set(key, index);
    keys.set(index, key);
    this.indices.get(path)?.update(index, true);
    this.totalRows++;
    this.save(path);
  }

  private deleteRow(path: string, index: number, baseline?: RowBaseline): number | undefined {
    const key = this.getRowKey(path, index);
    if (key === undefined) return;
    const rows = this.rows.get(path);
    const position = this.orders.get(path)?.delete(key, baseline);
    rows?.delete(key);
    this.keysByIndex.get(path)?.delete(index);
    this.indices.get(path)?.update(index, false);
    this.totalRows--;
    if (!rows?.size) this.replaceRows(path);
    this.save(path);
    return position;
  }

  private replaceRows(path: string, rows?: Map<string, number>): void {
    this.totalRows -= this.getRowCount(path);
    this.save(path);
    if (!rows?.size) {
      if (this.rows.delete(path)) this.trackCollection(path, false);
      this.orders.delete(path);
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
    this.orders.set(path, new RowOrder(rows));
    this.rows.set(path, rows);
    this.keysByIndex.set(path, keys);
    this.indices.set(path, indices);
    this.totalRows += rows.size;
  }

  /** Every live descendant collection is indexed once under this row. */
  subtreeRowCount(collectionPath: string, index: number): number {
    let count = 1;
    for (const path of this.descendants.get(`${collectionPath}[${index}].`) ?? [])
      count += this.getRowCount(path);
    return count;
  }

  captureNestedRows(collectionPath: string, concreteIndex: number): NestedCollectionRowBackup[] {
    const captured: NestedCollectionRowBackup[] = [];
    for (const path of this.descendants.get(`${collectionPath}[${concreteIndex}].`) ?? []) {
      // unregisterRow retires each nested map intact. A singleton already
      // has the only possible order and can become the undo record directly.
      const rows = this.rows.get(path);
      captured.push({ path, rows: rows?.size === 1 ? rows : this.orderedMap(path) });
    }
    return captured;
  }

  unregisterRow(
    collectionPath: string,
    concreteIndex: number,
    baseline?: RowBaseline,
  ): number | undefined {
    const rank = this.deleteRow(collectionPath, concreteIndex, baseline);
    for (const path of this.descendants.get(`${collectionPath}[${concreteIndex}].`) ?? []) {
      this.replaceRows(path);
    }
    return rank;
  }

  undoRowChange(op: Exclude<StructuralUndoOp, { kind: 'fullBackup' }>): void {
    if (op.kind === 'move') {
      this.order(op.collectionPath)?.move(op.rowKey, op.from);
    } else if (op.kind === 'append') {
      if (!op.didRegisterRow) return;
      this.deleteRow(op.collectionPath, op.concreteIndex);
      this.rowKeySeq = op.prevRowKeySeq;
    } else {
      this.undoRemoveRow(
        op.collectionPath,
        op.concreteIndex,
        op.removedRowKey,
        op.removedNestedRows,
        op.removedPosition,
      );
    }
  }

  undoRemoveRow(
    collectionPath: string,
    concreteIndex: number,
    removedRowKey: string | undefined,
    removedNestedRows: readonly NestedCollectionRowBackup[],
    position?: number,
  ): void {
    if (removedRowKey !== undefined) {
      this.addRow(collectionPath, removedRowKey, concreteIndex, position);
    }

    for (const nested of removedNestedRows) {
      this.replaceRows(nested.path, new Map(nested.rows));
    }
  }

  exportRows(): Record<string, readonly CollectionRowEntry[]> {
    const result: Record<string, readonly CollectionRowEntry[]> = {};
    for (const path of this.rows.keys()) setOwnProperty(result, path, this.numericRows(path));
    return result;
  }

  restoreRows(
    schema: WtSchema,
    rows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
    order?: Readonly<Record<string, readonly string[]>>,
  ): void {
    if (!rows) {
      for (const collectionPath of Array.from(this.rows.keys())) {
        if (this.isEmptyItemSchemaCollection(schema, collectionPath)) {
          this.replaceRows(collectionPath);
        }
      }
      this.reconcileAll(schema);
      return;
    }

    // Both wire versions have already passed shape, key and limit checks.
    // Reserve every imported sequence before inferring any missing V1 identity.
    let maxSeq = this.rowKeySeq;
    for (const entries of Object.values(rows)) {
      for (const entry of entries) maxSeq = Math.max(maxSeq, importedRowKeySequence(entry.key));
    }
    this.clear();
    this.rowKeySeq = maxSeq;
    this.reconcileAll(schema, rows, order);
  }

  reconcileAll(
    schema: WtSchema,
    savedRows?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
    order?: Readonly<Record<string, readonly string[]>>,
  ): void {
    const roots = new Set<string>();
    const indices = schemaRowIndices(schema, roots, savedRows);
    // Compiled snapshots contain concrete fields that were added outside their item template.
    this.extras.clear();
    if (roots.size) for (const path of Object.keys(schema)) this.trackField(path, schema);
    for (const trackedPath of Array.from(this.rows.keys())) {
      if (!roots.has(trackedPath)) {
        this.replaceRows(trackedPath);
      }
    }
    for (const root of roots) {
      this.reconcileCollection(
        schema,
        root,
        indices.get(root),
        savedRows && Object.hasOwn(savedRows, root) ? savedRows[root] : undefined,
        order && Object.hasOwn(order, root) ? order[root] : undefined,
      );
    }
  }

  orderChanges(baseline: ReadonlyMap<string, RowBaseline>): {
    paths: string[];
    membership: Set<string>;
  } {
    const paths: string[] = [];
    const membership = new Set<string>();
    for (const [path, links] of baseline) {
      const current = this.rows.get(path);
      const order = this.orders.get(path);
      let changed = false;
      for (const [key, initial] of links) {
        if (current?.get(key) !== initial?.index) {
          changed = true;
          membership.add(path);
          break;
        }
        if (order?.previous(key) !== initial?.previous) changed = true;
      }
      if (changed) paths.push(path);
    }
    return { paths, membership };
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
    for (const path of this.rows.keys()) copy.set(path, this.orderedMap(path));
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
    entries?: readonly CollectionRowEntry[],
    order?: readonly string[],
  ): void {
    const empty = this.isEmptyItemSchemaCollection(schema, collectionPath);
    // Build a single sequence in its final order. Numeric identity never depends
    // on that order. An empty item template has no concrete fields to enumerate.
    const next = new Map<string, number>();
    if (order) {
      const slots = new Map(entries?.map(({ key, index }) => [key, index]));
      for (const key of order) {
        const index = slots.get(key);
        if (index !== undefined && (empty || present?.has(index))) next.set(key, index);
      }
      // An inferred prefix can also have unkeyed ad hoc fields.
      const declared = Object.hasOwn(schema, collectionPath) && schema[collectionPath]?.collection;
      if (
        next.size !== order.length ||
        (declared && !empty && next.size !== (present?.size ?? 0))
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Snapshot rows do not match the materialized collection.',
          { operation: 'importState', reason: 'stateOrder', path: collectionPath },
        );
      }
    } else {
      const keys = entries
        ? new Map(entries.map(({ key, index }) => [index, key]))
        : this.keysByIndex.get(collectionPath);
      const indices = empty ? keys?.keys() : present;
      for (const index of Array.from(indices ?? []).sort((a, b) => a - b))
        next.set(keys?.get(index) ?? this.nextRowKey(collectionPath), index);
    }
    this.replaceRows(collectionPath, next);
  }
}
