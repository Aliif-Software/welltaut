import { MIGRATE_HISTORY, REBIND_HISTORY } from '../adapter-internal';
import { CommandType, EngineLimit, ErrorCode, MigrationPolicyKind } from '../constants';
import { inferContainers } from './container-presence';
import {
  type MoveDelta,
  ENGINE_INTERNAL_HOST,
  type EngineWithInternalHost,
  safeLogError,
} from './engine-internal';
import {
  assertValidImportedStateStructure,
  isRestorableInput,
  resolveImportedCollectionRows,
  validateImportedRows,
} from './engine-state-io';
import { assertNotPreview, WtProtocolError } from './errors';
import type {
  ActionCommand,
  ChangeSet,
  CollectionRowEntry,
  ExportedEngineState,
  IWtEngine,
  ValueNode,
  WtSchema,
} from './model';
import { RowOrder } from './row-order';
import { collectAllPresentCollectionIndices } from './state-io';
import { StateVersion } from './state-version';
import { cloneNode, setOwnProperty, valuesEqual } from './transaction';

const HistoryRebindMode = { Restore: 'restore', Replace: 'replace' } as const;
type HistoryRebindMode = (typeof HistoryRebindMode)[keyof typeof HistoryRebindMode];

type ValueDelta = readonly (readonly [path: string, node: ValueNode | undefined])[];
type FullCheckpoint = {
  readonly state: ExportedEngineState;
  readonly runtimeSchema?: Readonly<WtSchema>;
  // A row-changing transform leaves these declarations bound to the original rows.
  readonly sourceRows?: ExportedEngineState['rowKeys'];
  folded?: Map<string, RowOrder>;
  // A same-compile transform can change the checkpoint without changing the live form.
  liveAtMigration?: ExportedEngineState;
};
type DeltaCheckpoint = { readonly delta: ValueDelta; readonly moveDelta: MoveDelta | undefined };
type Checkpoint = FullCheckpoint | DeltaCheckpoint;
type PublicReplay = { first?: ChangeSet; checkpoints: FullCheckpoint[] };
type MigrationRetry = {
  readonly undo: readonly Checkpoint[];
  readonly redo: readonly Checkpoint[];
};

function applyDelta(checkpoint: FullCheckpoint, { delta, moveDelta }: DeltaCheckpoint): void {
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

function materializedState(checkpoint: FullCheckpoint): ExportedEngineState {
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

function copyStateRecords(state: ExportedEngineState): ExportedEngineState {
  if (state.version === StateVersion.Ordered)
    return {
      ...state,
      values: { ...state.values },
      errors: { ...state.errors },
      order: { ...state.order },
    };
  return { ...state, values: { ...state.values }, errors: { ...state.errors } };
}

function lastFullCheckpointIndex(stack: readonly Checkpoint[]): number {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const checkpoint = stack[index];
    if (checkpoint && 'state' in checkpoint) return index;
  }
  return -1;
}

function checkpointSchema(stack: readonly Checkpoint[]): Readonly<WtSchema> | undefined {
  const baseline = stack[lastFullCheckpointIndex(stack)];
  return baseline && 'state' in baseline ? baseline.runtimeSchema : undefined;
}

function readCheckpoint(stack: readonly Checkpoint[]): ExportedEngineState | undefined {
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

function areRowKeysEqual(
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
  const collections = resolveImportedCollectionRows(
    schema,
    collectAllPresentCollectionIndices(state, schema),
  );
  for (const [path, { indices, emptyTemplate }] of collections) {
    const rows = new Map<number, string | undefined>();
    const keys =
      state.rowKeys && Object.hasOwn(state.rowKeys, path) ? state.rowKeys[path] : undefined;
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

function restorableRowsEqual(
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
      if (
        !liveRows.has(index) ||
        (checkpoint.rowKeys !== undefined && liveRows.get(index) !== key)
      ) {
        return false;
      }
    }
  }
  return true;
}

export type MigrationPolicy =
  | { readonly kind: typeof MigrationPolicyKind.Clear }
  | {
      readonly kind: typeof MigrationPolicyKind.Transform;
      readonly transform: (state: ExportedEngineState) => ExportedEngineState;
    };

export interface HistorySnapshot {
  readonly version: number;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly depth: { readonly undo: number; readonly redo: number };
}

export interface EngineHistoryOptions {
  /** Max undo steps retained (default 50). */
  maxDepth?: number;
  /**
   * When true (default), record each committed change. Disable and call `checkpoint()` manually for
   * coarser history.
   */
  autoCheckpoint?: boolean;
}

/**
 * Undo/redo stack with compact value deltas between full runtime checkpoints. Attach after
 * `compile()` and detach when disposing the form.
 */
export class EngineHistory {
  private undoStack: Checkpoint[] = [];
  private redoStack: Checkpoint[] = [];
  private migrationRetry: MigrationRetry | undefined;
  private unsub: (() => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private snapshotVersion = 0;
  private snapshot: HistorySnapshot = Object.freeze({
    version: 0,
    canUndo: false,
    canRedo: false,
    depth: Object.freeze({ undo: 0, redo: 0 }),
  });
  private replay: 'internal' | PublicReplay | undefined;
  private recompiling: { subscribed: boolean } | undefined;
  private manuallyAttached = false;
  // An unversioned public engine has a valid identity of undefined.
  private baselineCompile: number | string | undefined | null = null;
  private host: EngineWithInternalHost[typeof ENGINE_INTERNAL_HOST] | undefined;
  private readonly maxDepth: number;
  private readonly autoCheckpoint: boolean;

  constructor(
    private engine: IWtEngine,
    options: EngineHistoryOptions = {},
  ) {
    this.host = (engine as Partial<EngineWithInternalHost>)[ENGINE_INTERNAL_HOST];
    this.maxDepth = options.maxDepth ?? EngineLimit.MaxEngineHistoryDepth;
    this.autoCheckpoint = options.autoCheckpoint !== false;
  }

  /** Start recording. Captures initial baseline snapshot. */
  attach(): void {
    assertNotPreview(this.host?.isInPreview?.());
    if (!this.engine.isCompiled()) {
      throw new WtProtocolError(
        ErrorCode.EngineNotCompiled,
        'Engine not compiled. Call compile() first.',
      );
    }
    this.detach();
    this.resetBaseline();
    this.manuallyAttached = true;
    this.ensureEngineSubscription();
    this.refresh();
  }

  detach(): void {
    assertNotPreview(this.host?.isInPreview?.());
    this.manuallyAttached = false;
    if (this.recompiling) this.recompiling.subscribed = false;
    this.disconnectEngine();
  }

  private disconnectEngine(): void {
    this.unsub?.();
    this.unsub = null;
  }

  /** Subscribe to history state changes. The engine subscription is managed automatically. */
  subscribe(listener: () => void): () => void {
    assertNotPreview(this.host?.isInPreview?.());
    const wasDetached = this.unsub === null;
    if (this.recompiling) {
      // A remount during an engine swap must not reconcile the old checkpoints with the new schema.
      this.recompiling.subscribed = true;
    } else if (this.replay) {
      // The in-flight restore owns reconciliation until it publishes the replayed checkpoint.
      this.ensureEngineSubscription();
    } else if (this.engine.isCompiled() && this.undoStack.length === 0) {
      this.resetBaseline();
      this.ensureEngineSubscription();
      this.refresh();
    } else if (wasDetached && this.engine.isCompiled() && this.undoStack.length > 0) {
      const latest = this.lastRecordedState();
      const current = this.engine.exportState();
      if (!this.isCurrentCompile() || latest?.schemaVersion !== current.schemaVersion) {
        this.resetBaseline(current);
      } else if (
        this.autoCheckpoint &&
        latest &&
        (this.runtimeSchemaChanged() || !this.restorableStatesEqual(latest, current))
      ) {
        this.pushCheckpoint(this.fullCheckpoint(current));
      }
      this.ensureEngineSubscription();
      this.refresh();
    } else {
      this.ensureEngineSubscription();
    }
    this.listeners.add(listener);
    return () => {
      assertNotPreview(this.host?.isInPreview?.());
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && !this.manuallyAttached) this.detach();
    };
  }

  getSnapshot(): HistorySnapshot {
    // Detached histories and public engine wrappers can miss a destroy notification.
    if (
      (!this.unsub || !this.host) &&
      !this.recompiling &&
      (this.snapshot.canUndo || this.snapshot.canRedo) &&
      !this.isCurrentCompile()
    ) {
      this.updateSnapshot();
    }
    return this.snapshot;
  }

  private compileIdentity(): number | string | undefined {
    // The public schema revision also changes on metadata edits.
    return (
      this.host?.getCompileRevision() ??
      this.engine.getCompileRevision?.() ??
      this.engine.getSchemaVersion()
    );
  }

  private isCurrentCompile(): boolean {
    return this.engine.isCompiled() && this.baselineCompile === this.compileIdentity();
  }

  private fullCheckpoint(state = this.engine.exportState()): FullCheckpoint {
    const runtimeSchema = this.host?.captureRuntimeSchema?.();
    return runtimeSchema ? { state, runtimeSchema } : { state };
  }

  private lastRecordedState(): ExportedEngineState | undefined {
    const tip = this.undoStack.at(-1);
    return tip && 'state' in tip
      ? (tip.liveAtMigration ?? materializedState(tip))
      : readCheckpoint(this.undoStack);
  }

  private committedSchema(): Readonly<WtSchema> {
    if (this.engine.isInTransaction() && this.host?.captureRuntimeSchema)
      return this.host.captureRuntimeSchema();
    return this.host?.getReadonlySchema() ?? this.engine.getSchema();
  }

  private runtimeSchemaChanged(): boolean {
    const previous = checkpointSchema(this.undoStack);
    return previous !== undefined && !valuesEqual(previous, this.committedSchema());
  }

  private restorableStatesEqual(left: ExportedEngineState, right: ExportedEngineState): boolean {
    // An import restores inputs and row identities. Calculations regenerate their values and errors.
    const schema = this.committedSchema();
    if (right.version === StateVersion.Ordered) {
      if (left.version === StateVersion.Ordered) {
        if (
          !valuesEqual(left.order, right.order) ||
          !valuesEqual(left.presentContainers, right.presentContainers)
        )
          return false;
      } else {
        // A v1 import resets display order to ascending slots and infers containers from schema and inputs.
        const nonEmptyRoots: string[] = [];
        for (const [path, rows] of Object.entries(right.rowKeys)) {
          if (rows.some(({ key }, i) => right.order[path]?.[i] !== key)) return false;
          if (rows.length > 0) nonEmptyRoots.push(path);
        }
        const inferred = [
          ...inferContainers(schema, (path) => Object.hasOwn(left.values, path), nonEmptyRoots),
        ].sort();
        if (!valuesEqual(inferred, right.presentContainers)) return false;
      }
    }
    if (!restorableRowsEqual(left, right, schema)) return false;
    for (const [path, field] of Object.entries(schema)) {
      if (!isRestorableInput(field)) continue;
      const hasLeft = Object.hasOwn(left.values, path);
      const hasRight = Object.hasOwn(right.values, path);
      if (
        hasLeft !== hasRight ||
        (hasLeft && !valuesEqual(left.values[path], right.values[path]))
      ) {
        return false;
      }
    }
    return true;
  }

  private resetBaseline(state = this.engine.exportState()): void {
    const baseline = this.fullCheckpoint(state);
    this.baselineCompile = this.compileIdentity();
    this.migrationRetry = undefined;
    this.undoStack = [baseline];
    this.redoStack = [];
  }

  private ensureEngineSubscription(): void {
    if (this.unsub) return;
    const host = this.host;
    const onCompile = () => {
      if (this.engine.isCompiled()) this.clear();
    };
    if (!host) {
      const compile = this.engine.subscribeToCompiles(onCompile);
      const values = this.autoCheckpoint
        ? this.engine.subscribe((cs) => this.record(cs))
        : undefined;
      this.unsub = () => {
        compile();
        values?.();
      };
      return;
    }
    this.unsub = host.attachLifecycleObserver({
      recordMoves: this.autoCheckpoint,
      onCompile,
      onAfterSilentCommit: (_cs, _resets, _writes, schemaChanged) => {
        if (this.finishReplay() || !this.autoCheckpoint) return;
        if (!this.isCurrentCompile() && this.engine.isCompiled()) {
          this.resetBaseline();
          this.refresh();
        } else if (schemaChanged && this.runtimeSchemaChanged()) {
          this.pushCheckpoint();
          this.refresh();
        }
      },
      onBeforeEmit: (changeSet, _resetPaths, _unchangedWrites, valueOnly, details) => {
        if (this.finishReplay() || !this.autoCheckpoint) return;
        // Capture from the committed blackboard before plugin and user observers receive ChangeSet.
        // A same-compile transform may have changed the saved state only.
        // Rejoin the live state with one full boundary before recording deltas.
        const tip = this.undoStack.at(-1);
        const delta =
          valueOnly &&
          tip &&
          ('delta' in tip ||
            (!tip.liveAtMigration && !tip.sourceRows && tip.state.version === StateVersion.Ordered))
            ? {
                moveDelta: details?.moveDelta,
                delta: [
                  ...Object.keys(changeSet.changes),
                  ...Object.keys(changeSet.errors),
                  ...changeSet.deletedPaths,
                ].map((path) => {
                  const node = host.getRawBlackboardNode(path);
                  return [path, node && cloneNode(node)] as const;
                }),
              }
            : undefined;

        this.record(changeSet, delta);
      },
      onDestroy: () => {
        this.disconnectEngine();
        // The engine invokes destroy observers before clearing its compiled flag.
        this.baselineCompile = null;
        if (this.snapshot.canUndo || this.snapshot.canRedo) this.refresh();
      },
    });
  }

  private finishReplay(): boolean {
    if (!this.replay) return false;
    this.replay = undefined;
    this.acceptReplayedCheckpoint();
    this.refresh();
    return true;
  }

  private acceptReplayedCheckpoint(): void {
    const tip = this.undoStack.at(-1);
    if (!tip || !('state' in tip)) return;
    // Listeners can remount before restoreHistoryCheckpoint returns. Reconcile against
    // the materialized rows and declarations as soon as this commit is visible.
    if (this.host?.restoreHistoryCheckpoint && (!tip.runtimeSchema || tip.sourceRows)) {
      this.undoStack[this.undoStack.length - 1] = this.fullCheckpoint(
        tip.sourceRows || tip.state.rowKeys === undefined
          ? this.engine.exportState()
          : materializedState(tip),
      );
    } else {
      delete tip.liveAtMigration;
    }
  }

  private record(cs: ChangeSet, delta?: DeltaCheckpoint): void {
    if (this.replay) {
      if (this.replay !== 'internal') {
        const { checkpoints } = this.replay;
        if (!checkpoints.length) this.replay.first = cs;
        checkpoints.push(this.fullCheckpoint());
        if (checkpoints.length > this.maxDepth + 1) {
          checkpoints.shift();
          delete this.replay.first;
        }
      }
      return;
    }
    if ((this.undoStack.length === 0 || !this.isCurrentCompile()) && this.engine.isCompiled()) {
      this.resetBaseline();
      this.refresh();
      return;
    }
    if (delta) {
      if (delta.delta.length > 0 || delta.moveDelta) {
        this.pushCheckpoint(delta);
        this.refresh();
      }
      return;
    }
    const hasPayloadChanges =
      cs.presenceChangedPaths !== undefined ||
      cs.orderChangedPaths !== undefined ||
      Object.keys(cs.changes).length > 0 ||
      cs.deletedPaths.length > 0 ||
      Object.keys(cs.errors).length > 0;

    if (!hasPayloadChanges && !this.runtimeSchemaChanged()) {
      const previous = this.undoStack[lastFullCheckpointIndex(this.undoStack)];
      const rowKeys =
        previous && 'state' in previous
          ? (previous.liveAtMigration ?? previous.state).rowKeys
          : undefined;
      if (this.engine.exportCollectionRows) {
        if (areRowKeysEqual(this.engine.exportCollectionRows(), rowKeys)) {
          return;
        }
        this.pushCheckpoint();
        this.refresh();
        return;
      }

      const nextState = this.engine.exportState();
      if (areRowKeysEqual(nextState.rowKeys, rowKeys)) {
        return;
      }
      this.pushCheckpoint(this.fullCheckpoint(nextState));
      this.refresh();
      return;
    }

    this.pushCheckpoint();
    this.refresh();
  }

  private updateSnapshot(): void {
    this.snapshotVersion++;
    const depth = this.depth();
    this.snapshot = Object.freeze({
      version: this.snapshotVersion,
      canUndo: depth.undo > 0,
      canRedo: depth.redo > 0,
      depth: Object.freeze(depth),
    });
  }

  private refresh(): void {
    this.updateSnapshot();
    if (!this.listeners.size) return;
    if (this.host) this.host.adapters.afterPreparation(() => this.notify());
    else this.notify();
  }

  private notify(): void {
    const logger = this.host?.getLogger() ?? console;
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch (error) {
        safeLogError(logger, 'History listener error:', error);
      }
    }
  }

  /** Manual checkpoint (useful when autoCheckpoint is false). */
  checkpoint(): void {
    assertNotPreview(this.host?.isInPreview?.());
    if (!this.engine.isCompiled()) return;
    if (this.undoStack.length === 0 || !this.isCurrentCompile()) this.resetBaseline();
    else this.pushCheckpoint();
    this.refresh();
  }

  canUndo(): boolean {
    return this.isCurrentCompile() && this.undoStack.length > 1;
  }

  canRedo(): boolean {
    return this.isCurrentCompile() && this.redoStack.length > 0;
  }

  undo(): boolean {
    assertNotPreview(this.host?.isInPreview?.());
    this.assertNotInTransaction('undo');
    this.assertNotEmitting('undo');
    if (!this.canUndo()) return false;
    const current = this.undoStack[this.undoStack.length - 1];
    const nextUndo = this.undoStack.slice(0, -1);
    if (!current) return false;
    const previous = this.canReplayMove(current) ? undefined : readCheckpoint(nextUndo);
    if (previous) this.assertVersion(previous);

    const revision = this.snapshotVersion;
    const priorUndo = this.undoStack;
    const priorRedo = this.redoStack;
    this.undoStack = nextUndo;
    this.redoStack = [...this.redoStack, current];
    try {
      if (previous) this.apply(previous);
      else this.applyMoves(current, true);
    } catch (error) {
      this.undoStack = priorUndo;
      this.redoStack = priorRedo;
      throw error;
    }
    if (this.snapshotVersion === revision) this.refresh();
    return true;
  }

  redo(): boolean {
    assertNotPreview(this.host?.isInPreview?.());
    this.assertNotInTransaction('redo');
    this.assertNotEmitting('redo');
    if (!this.canRedo()) return false;
    const next = this.redoStack[this.redoStack.length - 1];
    if (!next) return false;
    const nextUndo = [...this.undoStack, next];
    const state = this.canReplayMove(next) ? undefined : readCheckpoint(nextUndo);
    if (state) this.assertVersion(state);

    const revision = this.snapshotVersion;
    const priorUndo = this.undoStack;
    const priorRedo = this.redoStack;
    this.redoStack = this.redoStack.slice(0, -1);
    this.undoStack = nextUndo;
    try {
      if (state) this.apply(state);
      else this.applyMoves(next, false);
    } catch (error) {
      this.undoStack = priorUndo;
      this.redoStack = priorRedo;
      throw error;
    }
    if (this.snapshotVersion === revision) this.refresh();
    return true;
  }

  migrate(policy: MigrationPolicy, recompile?: () => void): void {
    if (!recompile) return this[MIGRATE_HISTORY](policy);
    this[MIGRATE_HISTORY](policy, () => {
      recompile();
      return this.engine;
    });
  }

  private bindEngine(next: IWtEngine): void {
    this.engine = next;
    this.host = (next as Partial<EngineWithInternalHost>)[ENGINE_INTERNAL_HOST];
  }

  /** A restored owner has already replayed the exact runtime schema and inputs. */
  [REBIND_HISTORY](next: IWtEngine, mode: HistoryRebindMode): void {
    assertNotPreview(this.host?.isInPreview?.());
    this.host?.adapters.assertWritable();
    const target = (next as Partial<EngineWithInternalHost>)[ENGINE_INTERNAL_HOST];
    assertNotPreview(target?.isInPreview?.());
    target?.adapters.assertWritable();
    if (mode !== HistoryRebindMode.Restore && mode !== HistoryRebindMode.Replace) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Unknown history rebind mode.');
    }
    if (this.recompiling) {
      // The active migration owns the detached stacks and will apply the caller's policy.
      if (this.engine !== next) this.baselineCompile = null;
      this.bindEngine(next);
      return;
    }
    const subscribed = this.unsub !== null;
    this.disconnectEngine();
    this.bindEngine(next);
    if (subscribed) this.ensureEngineSubscription();
    if (mode === HistoryRebindMode.Replace) {
      this.clear();
      return;
    }
    this.baselineCompile = this.compileIdentity();
    this.refresh();
  }

  /** A framework may replace its owned engine during a synchronous recompile. */
  [MIGRATE_HISTORY](policy: MigrationPolicy, recompile?: () => IWtEngine): void {
    assertNotPreview(this.host?.isInPreview?.());
    const previous = this.engine;
    const wasCompiled = this.engine.isCompiled();
    // A public wrapper may recompile without changing its schema version.
    let compiled = false;
    const stop =
      this.host || !recompile || previous.getCompileRevision
        ? undefined
        : previous.subscribeToCompiles(() => {
            compiled = true;
          });
    try {
      if (recompile) this.recompileForMigration(recompile);
      this.migrateCheckpoints(
        policy,
        !compiled && previous === this.engine && this.isCurrentCompile(),
      );
    } catch (error) {
      if (this.unsub && this.undoStack.length === 0) {
        this.clear();
      } else if (
        compiled ||
        this.engine !== previous ||
        this.engine.isCompiled() !== wasCompiled ||
        (wasCompiled && !this.isCurrentCompile())
      ) {
        // A detached compile needs the same recovery as a migration callback.
        // Keep stale checkpoints unavailable even if capturing the new baseline fails.
        this.baselineCompile = null;
        try {
          if (this.engine.isCompiled() && this.undoStack.length > 0) {
            const retry = this.migrationRetry ?? { undo: this.undoStack, redo: this.redoStack };
            this.resetBaseline();
            this.migrationRetry = retry;
          }
        } finally {
          this.refresh();
        }
      }
      throw error;
    } finally {
      stop?.();
    }
  }

  private recompileForMigration(recompile: () => IWtEngine): void {
    const previous = this.engine;
    const pending = { subscribed: this.unsub !== null };
    this.disconnectEngine();
    this.recompiling = pending;
    try {
      const next = recompile();
      if (!next.isCompiled()) {
        throw new WtProtocolError(
          ErrorCode.EngineNotCompiled,
          'Migration requires a compiled engine.',
        );
      }
      // Distinct engines can have the same numeric compile revision.
      if (next !== previous) this.baselineCompile = null;
      this.bindEngine(next);
    } finally {
      this.recompiling = undefined;
      if (pending.subscribed) this.ensureEngineSubscription();
    }
  }

  private migrateCheckpoints(policy: MigrationPolicy, currentCompile: boolean): void {
    // The first subscriber can mount during recompile with no prior checkpoints to transform.
    if (policy.kind === MigrationPolicyKind.Clear || (this.unsub && this.undoStack.length === 0)) {
      this.clear();
      return;
    }
    const sameCompile = currentCompile && !this.migrationRetry;
    const acrossCompiles = !sameCompile && this.engine.isCompiled();
    const undo = this.migrationRetry?.undo ?? this.undoStack;
    const redo = this.migrationRetry?.redo ?? this.redoStack;
    let state: FullCheckpoint | undefined;
    let baseline: FullCheckpoint | undefined;
    const materialize = (checkpoint: Checkpoint): FullCheckpoint => {
      if ('state' in checkpoint) {
        state = { state: copyStateRecords(materializedState(checkpoint)) };
        baseline = sameCompile ? checkpoint : undefined;
      } else if (state) applyDelta(state, checkpoint);
      if (!state) throw new Error('History delta is missing a baseline checkpoint');
      const snapshot = copyStateRecords(materializedState(state));
      return baseline?.runtimeSchema
        ? {
            state: snapshot,
            runtimeSchema: baseline.runtimeSchema,
            sourceRows: baseline.sourceRows,
          }
        : { state: snapshot };
    };
    let liveSchema: Readonly<WtSchema> | undefined;
    const migrate = (checkpoint: FullCheckpoint): FullCheckpoint => {
      const { state: original, runtimeSchema } = checkpoint;
      const transformed = structuredClone(policy.transform(structuredClone(original)));
      // Reject stale checkpoints before replacing either stack or consuming a retry.
      assertValidImportedStateStructure(transformed);
      if (acrossCompiles) this.assertVersion(transformed);
      if (!runtimeSchema || original.schemaVersion !== transformed.schemaVersion) {
        liveSchema ??= this.committedSchema();
        validateImportedRows(this.engine, transformed, liveSchema, false);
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
      validateImportedRows(this.engine, transformed, runtimeSchema, !sourceRows);
      return { state: transformed, runtimeSchema, sourceRows };
    };
    const nextUndo = undo.map((checkpoint) => migrate(materialize(checkpoint)));
    const nextRedo = [...redo].reverse().map(materialize).reverse().map(migrate);
    const latest = nextUndo.at(-1);
    if (latest && sameCompile) {
      const live = this.engine.exportState();
      if (!valuesEqual(latest.state, live)) {
        // While detached, edits preceding the transform still need reconciliation on mount.
        latest.liveAtMigration = this.unsub ? live : (this.lastRecordedState() ?? live);
      }
    } else if (latest && acrossCompiles) {
      const live = this.fullCheckpoint();
      if (this.restorableStatesEqual(latest.state, live.state)) {
        // The live export includes the keys that were inferred for an unkeyed migration.
        nextUndo[nextUndo.length - 1] = live;
      } else {
        nextUndo.push(live);
        if (nextUndo.length > this.maxDepth + 1) nextUndo.shift();
        nextRedo.length = 0;
      }
    }
    // Reconciliation and schema capture can throw. Publish only the finished stacks.
    this.baselineCompile = this.compileIdentity();
    this.undoStack = nextUndo;
    this.redoStack = nextRedo;
    this.migrationRetry = undefined;
    this.refresh();
  }

  clear(): void {
    assertNotPreview(this.host?.isInPreview?.());
    if (this.engine.isCompiled()) this.resetBaseline();
    else {
      this.migrationRetry = undefined;
      this.undoStack = [];
      this.redoStack = [];
    }
    this.refresh();
  }

  depth(): { undo: number; redo: number } {
    if (!this.isCurrentCompile()) return { undo: 0, redo: 0 };
    return {
      undo: Math.max(0, this.undoStack.length - 1),
      redo: this.redoStack.length,
    };
  }

  private pushCheckpoint(checkpoint: Checkpoint = this.fullCheckpoint()): void {
    this.migrationRetry = undefined;
    this.undoStack.push(checkpoint);
    if (this.undoStack.length > this.maxDepth + 1) {
      const baseline = this.undoStack.shift();
      const first = this.undoStack[0];
      if (baseline && 'state' in baseline && first && 'delta' in first) {
        applyDelta(baseline, first);
        this.undoStack[0] = baseline;
      }
    }
    this.redoStack = [];
  }

  private assertNotInTransaction(operation: 'undo' | 'redo'): void {
    if (this.engine.isInTransaction()) {
      throw new WtProtocolError(
        operation === 'undo' ? ErrorCode.UndoInsideBatch : ErrorCode.RedoInsideBatch,
        `Cannot ${operation}() while inside an active batch.`,
      );
    }
  }

  private assertNotEmitting(operation: 'undo' | 'redo'): void {
    if (this.engine.isEmitting()) {
      throw new WtProtocolError(
        ErrorCode.ReentrantTransaction,
        `Cannot ${operation}() while commit listeners are emitting.`,
      );
    }
  }

  private assertVersion(state: ExportedEngineState): void {
    const current = this.engine.getSchemaVersion();
    if (current !== state.schemaVersion) {
      throw new WtProtocolError(
        ErrorCode.HistorySchemaVersionMismatch,
        ErrorCode.HistorySchemaVersionMismatch,
      );
    }
  }

  private canReplayMove(step: Checkpoint): boolean {
    return Boolean(
      this.autoCheckpoint &&
      this.unsub &&
      'delta' in step &&
      step.moveDelta &&
      this.host?.replayHistoryCommands,
    );
  }

  private applyMoves(step: Checkpoint, undo: boolean): void {
    if (!('delta' in step) || !step.moveDelta || !this.host?.replayHistoryCommands)
      throw new Error('Missing history move delta');
    const { moves, before } = step.moveDelta;
    const ordered = undo ? [...moves].reverse() : moves;
    const commands: ActionCommand[] = ordered.map(({ collectionPath, rowKey, from, to }) => ({
      type: CommandType.MoveItem,
      path: collectionPath,
      rowKey,
      toPosition: undo ? from : to,
    }));
    for (const [path, node] of undo ? before : step.delta) {
      if (!before.has(path)) continue;
      commands.push(
        node?.kind === 'value'
          ? { type: CommandType.SetValue, path, payload: node.value }
          : { type: CommandType.Delete, path },
      );
    }
    this.replay = 'internal';
    try {
      this.host.replayHistoryCommands(commands);
    } finally {
      this.replay = undefined;
    }
  }

  private apply(state: ExportedEngineState): void {
    this.assertVersion(state);
    const options = { applyDefaults: false };
    const tip = this.undoStack.at(-1);
    try {
      if (this.host?.restoreHistoryCheckpoint) {
        this.replay = 'internal';
        const schema = checkpointSchema(this.undoStack);
        const sourceRows = tip && 'state' in tip ? tip.sourceRows : undefined;
        this.host.restoreHistoryCheckpoint(state, schema, options, sourceRows);
        // Detached history has no commit observer to finish the replay.
        if (this.replay && this.undoStack.at(-1) === tip) this.acceptReplayedCheckpoint();
      } else {
        // A public wrapper can drain queued edits before importState returns. Its return
        // value identifies the replay itself, which may have emitted no change at all.
        const pending: PublicReplay = { checkpoints: [] };
        this.replay = pending;
        const imported = this.engine.importState(state, options);
        if (this.undoStack.at(-1) !== tip) return;
        this.acceptReplayedCheckpoint();
        if (valuesEqual(pending.first, imported)) pending.checkpoints.shift();
        for (const checkpoint of pending.checkpoints) this.pushCheckpoint(checkpoint);
      }
    } finally {
      this.replay = undefined;
    }
  }
}
