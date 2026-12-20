import { type MoveDelta } from './engine-internal';
import { resolveImportedCollectionRows } from './engine-state-io';
import type { ChangeSet, CollectionRowEntry, ExportedEngineState, ValueNode, WtSchema } from './model';
import { RowOrder } from './row-order';
import { collectAllPresentCollectionIndices } from './state-io';
import { StateVersion } from './state-version';
import { setOwnProperty } from './transaction';

type ValueDelta = readonly (readonly [path: string, node: ValueNode | undefined])[];
export type FullCheckpoint = {
  readonly state: ExportedEngineState;
  readonly runtimeSchema?: Readonly<WtSchema>;
  // A row-changing transform leaves these declarations bound to the original rows.
  readonly sourceRows?: ExportedEngineState['rowKeys'];
  folded?: Map<string, RowOrder>;
  // A same-compile transform can change the checkpoint without changing the live form.
  liveAtMigration?: ExportedEngineState;
};
export type DeltaCheckpoint = { readonly delta: ValueDelta; readonly moveDelta: MoveDelta | undefined };
export type Checkpoint = FullCheckpoint | DeltaCheckpoint;
export type PublicReplay = { first?: ChangeSet; checkpoints: FullCheckpoint[] };
export type MigrationRetry = {
  readonly undo: readonly Checkpoint[];
  readonly redo: readonly Checkpoint[];
};

export function applyDelta(checkpoint: FullCheckpoint, { delta, moveDelta }: DeltaCheckpoint): void {
  const { state } = checkpoint;
  if (moveDelta && state.version === StateVersion.Ordered) {
    for (const { collectionPath: path, rowKey, to } of moveDelta.moves) {
      const keys = state.order[path];
      if (!keys) continue;
      // Build once per edited collection. Both depth eviction and bulk replay
      // fold subsequent moves into the same sequence before listing any keys.
      const orders = (checkpoint.folded ??= new Map());
      let tree = orders.get(path);
      if (!tree) {
        tree = new RowOrder(new Map(keys.map((key, index) => [key, index])));
        orders.set(path, tree);
      }
      tree.move(rowKey, to);
    }
  }
  for (const [path, node] of delta) {
    if (node?.kind === 'value') setOwnProperty(state.values, path, node.value);
    else delete state.values[path];
    if (node?.kind === 'error') setOwnProperty(state.errors, path, node.error);
    else delete state.errors[path];
  }
}

export function materializedState(checkpoint: FullCheckpoint): ExportedEngineState {
  const { state, folded } = checkpoint;
  if (!folded || state.version !== StateVersion.Ordered) return state;
  const order = { ...state.order };
  for (const [path, tree] of folded) {
    const keys: string[] = [];
    tree.forEach((key) => keys.push(key));
    setOwnProperty(order, path, keys);
  }
  return { ...state, order };
}

export function copyStateRecords(state: ExportedEngineState): ExportedEngineState {
  if (state.version === StateVersion.Ordered)
    return {
      ...state,
      values: { ...state.values },
      errors: { ...state.errors },
      order: { ...state.order },
    };
  return { ...state, values: { ...state.values }, errors: { ...state.errors } };
}

export function lastFullCheckpointIndex(stack: readonly Checkpoint[]): number {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const checkpoint = stack[index];
    if (checkpoint && 'state' in checkpoint) return index;
  }
  return -1;
}

export function checkpointSchema(stack: readonly Checkpoint[]): Readonly<WtSchema> | undefined {
  const baseline = stack[lastFullCheckpointIndex(stack)];
  return baseline && 'state' in baseline ? baseline.runtimeSchema : undefined;
}

export function readCheckpoint(stack: readonly Checkpoint[]): ExportedEngineState | undefined {
  const index = lastFullCheckpointIndex(stack);
  const baseline = stack[index];
  if (!baseline || !('state' in baseline)) return undefined;
  const base = materializedState(baseline);
  if (index === stack.length - 1) return base;
  const current: FullCheckpoint = { state: copyStateRecords(base) };
  for (const checkpoint of stack.slice(index + 1)) {
    if ('delta' in checkpoint) applyDelta(current, checkpoint);
  }
  return materializedState(current);
}

export function areRowKeysEqual(
  a: Readonly<Record<string, readonly CollectionRowEntry[]>> | undefined,
  b: Readonly<Record<string, readonly CollectionRowEntry[]>> | undefined,
): boolean {
  const keysA = a ? Object.keys(a).filter((k) => (a[k]?.length ?? 0) > 0) : [];
  const keysB = b ? Object.keys(b).filter((k) => (b[k]?.length ?? 0) > 0) : [];
  if (keysA.length !== keysB.length) return false;
  for (const collectionPath of keysA) {
    const entriesA = a && Object.hasOwn(a, collectionPath) ? a[collectionPath] : undefined;
    const entriesB = b && Object.hasOwn(b, collectionPath) ? b[collectionPath] : undefined;
    if (!entriesA || !entriesB || entriesA.length !== entriesB.length) return false;
    const indicesByKey = new Map(entriesB.map(({ key, index }) => [key, index]));
    if (entriesA.some(({ key, index }) => indicesByKey.get(key) !== index)) return false;
  }
  return true;
}

function rowsByCollection(
  state: ExportedEngineState,
  schema: Readonly<WtSchema>,
): Map<string, Map<number, string | undefined>> {
  const result = new Map<string, Map<number, string | undefined>>();
  const collections = resolveImportedCollectionRows(schema, collectAllPresentCollectionIndices(state, schema));
  for (const [path, { indices, emptyTemplate }] of collections) {
    const rows = new Map<number, string | undefined>();
    const keys = state.rowKeys && Object.hasOwn(state.rowKeys, path) ? state.rowKeys[path] : undefined;
    for (const { key, index } of keys ?? []) {
      if (indices.has(index) && !rows.has(index)) rows.set(index, key);
    }
    // Empty templates need explicit keys, even when a value path contains the row index.
    if (!emptyTemplate) {
      for (const index of indices) {
        if (!rows.has(index)) rows.set(index, undefined);
      }
    }
    if (rows.size > 0) result.set(path, rows);
  }
  return result;
}

export function restorableRowsEqual(
  checkpoint: ExportedEngineState,
  live: ExportedEngineState,
  schema: Readonly<WtSchema>,
): boolean {
  const expected = rowsByCollection(checkpoint, schema);
  const actual = rowsByCollection(live, schema);
  if (expected.size !== actual.size) return false;
  for (const [path, rows] of expected) {
    const liveRows = actual.get(path);
    if (!liveRows || rows.size !== liveRows.size) return false;
    for (const [index, key] of rows) {
      // Legacy imports without a rowKeys record reuse the live key at an existing index.
      if (!liveRows.has(index) || (checkpoint.rowKeys !== undefined && liveRows.get(index) !== key)) {
        return false;
      }
    }
  }
  return true;
}
