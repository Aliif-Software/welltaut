import { ErrorCode, MigrationPolicyKind } from '../constants';
import { inferContainers } from './container-presence';
import { assertValidImportedStateStructure, isRestorableInput, validateImportedRows } from './engine-state-io';
import { WtProtocolError } from './errors';
import { isValidEngineValue } from './field-guards';
import {
  type Checkpoint,
  type FullCheckpoint,
  type MigrationRetry,
  applyDelta,
  copyStateRecords,
  materializedState,
  restorableRowsEqual,
} from './history-checkpoint';
import type { ExportedEngineState, IWtEngine, WtSchema } from './model';
import { StateVersion } from './state-version';
import { cloneValue, valuesEqual } from './transaction';

export type MigrationPolicy =
  | { readonly kind: typeof MigrationPolicyKind.Clear }
  | {
      readonly kind: typeof MigrationPolicyKind.Transform;
      readonly transform: (state: ExportedEngineState) => ExportedEngineState;
    };

export function assertCheckpointVersion(engine: IWtEngine, state: ExportedEngineState): void {
  if (engine.getSchemaVersion() !== state.schemaVersion) {
    throw new WtProtocolError(ErrorCode.HistorySchemaVersionMismatch, ErrorCode.HistorySchemaVersionMismatch);
  }
}

export function restorableStatesEqual(
  schema: Readonly<WtSchema>,
  left: ExportedEngineState,
  right: ExportedEngineState,
): boolean {
  // An import restores inputs and row identities. Calculations regenerate their values and errors.
  const ordered =
    right.version === StateVersion.Ordered ? right : left.version === StateVersion.Ordered ? left : undefined;
  if (ordered) {
    const other = ordered === right ? left : right;
    if (other.version === StateVersion.Ordered) {
      if (!valuesEqual(other.order, ordered.order) || !valuesEqual(other.presentContainers, ordered.presentContainers))
        return false;
    } else {
      // A v1 import resets display order to ascending slots and infers containers from schema and inputs.
      if (Object.keys(ordered.order).length !== Object.keys(ordered.rowKeys).length) return false;
      const nonEmptyRoots: string[] = [];
      for (const [path, rows] of Object.entries(ordered.rowKeys)) {
        const orderKeys = Object.hasOwn(ordered.order, path) ? ordered.order[path] : undefined;
        if (!orderKeys || orderKeys.length !== rows.length || rows.some(({ key }, i) => orderKeys[i] !== key)) {
          return false;
        }
        if (rows.length > 0) nonEmptyRoots.push(path);
      }
      const inferred = [...inferContainers(schema, (path) => Object.hasOwn(other.values, path), nonEmptyRoots)].sort();
      if (!valuesEqual(inferred, ordered.presentContainers)) return false;
    }
  }
  const rowsMatch =
    left.rowKeys === undefined && right.rowKeys !== undefined
      ? restorableRowsEqual(left, right, schema)
      : left.rowKeys !== undefined && right.rowKeys === undefined
        ? restorableRowsEqual(right, left, schema)
        : restorableRowsEqual(left, right, schema);
  if (!rowsMatch) return false;
  for (const [path, field] of Object.entries(schema)) {
    if (!isRestorableInput(field)) continue;
    const hasLeft = Object.hasOwn(left.values, path);
    const hasRight = Object.hasOwn(right.values, path);
    if (hasLeft !== hasRight || (hasLeft && !valuesEqual(left.values[path], right.values[path]))) {
      return false;
    }
  }
  return true;
}

export function migrateHistoryCheckpoints(
  transform: (state: ExportedEngineState) => ExportedEngineState,
  currentCompile: boolean,
  subscribed: boolean,
  undoStack: Checkpoint[],
  redoStack: Checkpoint[],
  retry: MigrationRetry | undefined,
  engine: IWtEngine,
  maxDepth: number,
  getSchema: () => Readonly<WtSchema>,
  getLatest: () => ExportedEngineState | undefined,
  capture: () => FullCheckpoint,
): { readonly undo: Checkpoint[]; readonly redo: Checkpoint[] } {
  const sameCompile = currentCompile && !retry;
  const acrossCompiles = !sameCompile && engine.isCompiled();
  const undo = retry?.undo ?? undoStack;
  const redo = retry?.redo ?? redoStack;
  let state: FullCheckpoint | undefined;
  let baseline: FullCheckpoint | undefined;
  const materialize = (checkpoint: Checkpoint): FullCheckpoint => {
    if ('state' in checkpoint) {
      state = { state: copyStateRecords(materializedState(checkpoint)) };
      baseline = sameCompile ? checkpoint : undefined;
    } else if (state) {
      applyDelta(state, checkpoint);
    }
    if (!state) throw new Error('History delta is missing a baseline checkpoint');
    const snapshot = copyStateRecords(materializedState(state));
    return baseline?.runtimeSchema
      ? { state: snapshot, runtimeSchema: baseline.runtimeSchema, sourceRows: baseline.sourceRows }
      : { state: snapshot };
  };
  let liveSchema: Readonly<WtSchema> | undefined;
  const migrate = (checkpoint: FullCheckpoint): FullCheckpoint => {
    const { state: original, runtimeSchema } = checkpoint;
    const transformed = cloneValue(transform(cloneValue(original) as ExportedEngineState));
    // Reject stale checkpoints before replacing either stack or consuming a retry.
    assertValidImportedStateStructure(transformed);
    if (transformed.version === StateVersion.Legacy) {
      for (const [path, value] of Object.entries(transformed.values)) {
        if (!isValidEngineValue(value)) {
          throw new WtProtocolError(ErrorCode.MigrationError, `Invalid migrated value at "${path}"`);
        }
      }
    }
    if (acrossCompiles) assertCheckpointVersion(engine, transformed);
    if (!runtimeSchema || original.schemaVersion !== transformed.schemaVersion) {
      liveSchema ??= getSchema();
      validateImportedRows(engine, transformed, liveSchema, false);
      return { state: transformed };
    }
    let sourceRows = checkpoint.sourceRows;
    if (!sourceRows) {
      // V2 requires a complete row registry. Legacy states can infer rows from field paths.
      const unchanged =
        transformed.version === StateVersion.Ordered
          ? valuesEqual(original.rowKeys, transformed.rowKeys)
          : restorableRowsEqual(original, transformed, runtimeSchema);
      if (!unchanged) sourceRows = original.rowKeys ?? {};
    }
    validateImportedRows(engine, transformed, runtimeSchema, !sourceRows);
    return { state: transformed, runtimeSchema, sourceRows };
  };
  const nextUndo = undo.map((checkpoint) => migrate(materialize(checkpoint)));
  const nextRedo = [...redo].reverse().map(materialize).reverse().map(migrate);
  const latest = nextUndo.at(-1);
  if (latest && sameCompile) {
    const live = engine.exportState();
    if (!valuesEqual(latest.state, live)) {
      // While detached, edits preceding the transform still need reconciliation on mount.
      latest.liveAtMigration = subscribed ? live : (getLatest() ?? live);
    }
  } else if (latest && acrossCompiles) {
    const live = capture();
    if (restorableStatesEqual((liveSchema ??= getSchema()), latest.state, live.state)) {
      // The live export includes the keys that were inferred for an unkeyed migration.
      nextUndo[nextUndo.length - 1] = live;
    } else {
      nextUndo.push(live);
      if (nextUndo.length > maxDepth + 1) nextUndo.shift();
      nextRedo.length = 0;
    }
  }
  return { undo: nextUndo, redo: nextRedo };
}
