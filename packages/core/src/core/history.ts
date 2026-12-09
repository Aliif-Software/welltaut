import { EngineLimit, ErrorCode, MigrationPolicyKind } from '../constants';
import { ENGINE_INTERNAL_HOST, type EngineWithInternalHost, safeLogError } from './engine-internal';
import { WtProtocolError } from './errors';
import type { CollectionRowEntry, ExportedEngineState, IWtEngine, ValueNode } from './model';
import { cloneNode, evalErrorsEqual, setOwnProperty, valuesEqual } from './transaction';

type ValueDelta = readonly (readonly [path: string, node: ValueNode | undefined])[];
type Checkpoint = { readonly state: ExportedEngineState } | { readonly delta: ValueDelta };

function applyDelta(state: ExportedEngineState, delta: ValueDelta): void {
  for (const [path, node] of delta) {
    if (node?.kind === 'value') setOwnProperty(state.values, path, node.value);
    else delete state.values[path];
    if (node?.kind === 'error') setOwnProperty(state.errors, path, node.error);
    else delete state.errors[path];
  }
}

function copyStateRecords(state: ExportedEngineState): ExportedEngineState {
  return { ...state, values: { ...state.values }, errors: { ...state.errors } };
}

function lastFullCheckpointIndex(stack: readonly Checkpoint[]): number {
  for (let index = stack.length - 1; index >= 0; index -= 1) {
    const checkpoint = stack[index];
    if (checkpoint && 'state' in checkpoint) return index;
  }
  return -1;
}

function readCheckpoint(stack: readonly Checkpoint[]): ExportedEngineState | undefined {
  const index = lastFullCheckpointIndex(stack);
  const baseline = stack[index];
  if (!baseline || !('state' in baseline)) return undefined;
  if (index === stack.length - 1) return baseline.state;
  const state = copyStateRecords(baseline.state);
  for (const checkpoint of stack.slice(index + 1)) {
    if ('delta' in checkpoint) applyDelta(state, checkpoint.delta);
  }
  return state;
}

function statesEqual(left: ExportedEngineState, right: ExportedEngineState): boolean {
  return (
    left.version === right.version &&
    areRowKeysEqual(left.rowKeys, right.rowKeys) &&
    Object.keys(left.values).length === Object.keys(right.values).length &&
    Object.keys(left.errors).length === Object.keys(right.errors).length &&
    Object.entries(left.values).every(
      ([path, value]) =>
        Object.hasOwn(right.values, path) && valuesEqual(value, right.values[path]),
    ) &&
    Object.entries(left.errors).every(
      ([path, error]) =>
        Object.hasOwn(right.errors, path) && evalErrorsEqual(error, right.errors[path]),
    )
  );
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
    for (let i = 0; i < entriesA.length; i++) {
      if (entriesA[i]?.key !== entriesB[i]?.key || entriesA[i]?.index !== entriesB[i]?.index) {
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
 * Undo/redo stack with compact value deltas between full checkpoints. Restores through
 * `importState()`. Attach after `compile()` and detach when disposing the form.
 */
export class EngineHistory {
  private undoStack: Checkpoint[] = [];
  private redoStack: Checkpoint[] = [];
  private unsub: (() => void) | null = null;
  private unsubCompile: (() => void) | null = null;
  private unsubLifecycle: (() => void) | null = null;
  private pendingDelta: ValueDelta | undefined;
  private readonly listeners = new Set<() => void>();
  private snapshotVersion = 0;
  private snapshot: HistorySnapshot = Object.freeze({
    version: 0,
    canUndo: false,
    canRedo: false,
    depth: Object.freeze({ undo: 0, redo: 0 }),
  });
  private suppressNextEmit = false;
  private manuallyAttached = false;
  private readonly maxDepth: number;
  private readonly autoCheckpoint: boolean;

  constructor(
    private readonly engine: IWtEngine,
    options: EngineHistoryOptions = {},
  ) {
    this.maxDepth = options.maxDepth ?? EngineLimit.MaxEngineHistoryDepth;
    this.autoCheckpoint = options.autoCheckpoint !== false;
  }

  /** Start recording. Captures initial baseline snapshot. */
  attach(): void {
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
    this.unsub?.();
    this.unsub = null;
    this.unsubCompile?.();
    this.unsubCompile = null;
    this.unsubLifecycle?.();
    this.unsubLifecycle = null;
    this.pendingDelta = undefined;
    this.manuallyAttached = false;
  }

  /** Subscribe to history state changes. The engine subscription is managed automatically. */
  subscribe(listener: () => void): () => void {
    const wasDetached = this.unsub === null && this.unsubCompile === null;
    if (this.engine.isCompiled() && this.undoStack.length === 0) {
      this.resetBaseline();
      this.ensureEngineSubscription();
      this.refresh();
    } else if (wasDetached && this.engine.isCompiled() && this.undoStack.length > 0) {
      const latest = readCheckpoint(this.undoStack);
      const current = this.engine.exportState();
      if (latest && latest.schemaVersion !== current.schemaVersion) {
        this.resetBaseline();
      } else if (latest && !statesEqual(latest, current)) {
        this.pushCheckpoint({ state: current });
      }
      this.ensureEngineSubscription();
      this.refresh();
    } else {
      this.ensureEngineSubscription();
    }
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && !this.manuallyAttached) this.detach();
    };
  }

  getSnapshot(): HistorySnapshot {
    return this.snapshot;
  }

  private resetBaseline(): void {
    this.undoStack = [{ state: this.engine.exportState() }];
    this.redoStack = [];
  }

  private ensureEngineSubscription(): void {
    if (!this.unsubCompile) {
      this.unsubCompile = this.engine.subscribeToCompiles(() => {
        if (!this.engine.isCompiled()) return;
        // beta.4: a new schema invalidates every stored snapshot, so clear both stacks atomically.
        this.clear();
      });
    }
    if (!this.autoCheckpoint || this.unsub) return;
    const host =
      ENGINE_INTERNAL_HOST in this.engine
        ? (this.engine as IWtEngine & EngineWithInternalHost)[ENGINE_INTERNAL_HOST]
        : undefined;
    this.unsubLifecycle =
      host?.attachLifecycleObserver({
        onBeforeEmit: (changeSet, _resetPaths, _unchangedWrites, valueOnly) => {
          // Capture from the committed blackboard before plugin and user observers receive ChangeSet.
          this.pendingDelta = valueOnly
            ? [
                ...Object.keys(changeSet.changes),
                ...Object.keys(changeSet.errors),
                ...changeSet.deletedPaths,
              ].map((path) => {
                const node = host.getRawBlackboardNode(path);
                return [path, node && cloneNode(node)] as const;
              })
            : undefined;
        },
      }) ?? null;
    this.unsub = this.engine.subscribe((cs) => {
      const delta = this.pendingDelta;
      this.pendingDelta = undefined;
      if (this.suppressNextEmit) {
        this.suppressNextEmit = false;
        return;
      }
      if (this.undoStack.length === 0 && this.engine.isCompiled()) {
        this.resetBaseline();
        this.refresh();
        return;
      }
      if (delta) {
        if (delta.length > 0) {
          this.pushCheckpoint({ delta });
          this.refresh();
        }
        return;
      }
      const hasPayloadChanges =
        Object.keys(cs.changes).length > 0 ||
        cs.deletedPaths.length > 0 ||
        Object.keys(cs.errors).length > 0;

      if (!hasPayloadChanges) {
        const previous = this.undoStack[lastFullCheckpointIndex(this.undoStack)];
        const rowKeys = previous && 'state' in previous ? previous.state.rowKeys : undefined;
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
        this.pushCheckpoint({ state: nextState });
        this.refresh();
        return;
      }

      this.pushCheckpoint();
      this.refresh();
    });
  }

  private refresh(): void {
    this.snapshotVersion++;
    this.snapshot = Object.freeze({
      version: this.snapshotVersion,
      canUndo: this.canUndo(),
      canRedo: this.canRedo(),
      depth: Object.freeze(this.depth()),
    });
    const host =
      ENGINE_INTERNAL_HOST in this.engine
        ? (this.engine as IWtEngine & EngineWithInternalHost)[ENGINE_INTERNAL_HOST]
        : undefined;
    const logger = host?.getLogger() ?? console;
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
    if (!this.engine.isCompiled()) return;
    this.pushCheckpoint();
    this.refresh();
  }

  canUndo(): boolean {
    return this.undoStack.length > 1;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    this.assertNotInTransaction('undo');
    this.assertNotEmitting('undo');
    if (!this.canUndo()) return false;
    const current = this.undoStack[this.undoStack.length - 1];
    const nextUndo = this.undoStack.slice(0, -1);
    const previous = readCheckpoint(nextUndo);
    if (!current || !previous) return false;
    this.assertVersion(previous);

    const priorUndo = this.undoStack;
    const priorRedo = this.redoStack;
    this.undoStack = nextUndo;
    this.redoStack = [...this.redoStack, current];
    try {
      this.apply(previous);
    } catch (error) {
      this.undoStack = priorUndo;
      this.redoStack = priorRedo;
      throw error;
    }
    this.refresh();
    return true;
  }

  redo(): boolean {
    this.assertNotInTransaction('redo');
    this.assertNotEmitting('redo');
    if (!this.canRedo()) return false;
    const next = this.redoStack[this.redoStack.length - 1];
    if (!next) return false;
    const nextUndo = [...this.undoStack, next];
    const state = readCheckpoint(nextUndo);
    if (!state) return false;
    this.assertVersion(state);

    const priorUndo = this.undoStack;
    const priorRedo = this.redoStack;
    this.redoStack = this.redoStack.slice(0, -1);
    this.undoStack = nextUndo;
    try {
      this.apply(state);
    } catch (error) {
      this.undoStack = priorUndo;
      this.redoStack = priorRedo;
      throw error;
    }
    this.refresh();
    return true;
  }

  migrate(policy: MigrationPolicy): void {
    if (policy.kind === MigrationPolicyKind.Clear) {
      this.clear();
      return;
    }
    const transform = policy.transform;
    let state: ExportedEngineState | undefined;
    const materialize = (checkpoint: Checkpoint): ExportedEngineState => {
      if ('state' in checkpoint) state = copyStateRecords(checkpoint.state);
      else if (state) applyDelta(state, checkpoint.delta);
      if (!state) throw new Error('History delta is missing a baseline checkpoint');
      return structuredClone(state);
    };
    const nextUndo = this.undoStack.map((checkpoint) => ({
      state: copyStateRecords(transform(materialize(checkpoint))),
    }));
    const nextRedo = [...this.redoStack]
      .reverse()
      .map(materialize)
      .reverse()
      .map((checkpoint) => ({ state: copyStateRecords(transform(checkpoint)) }));
    this.undoStack = nextUndo;
    this.redoStack = nextRedo;
    this.refresh();
  }

  clear(): void {
    this.undoStack = this.engine.isCompiled() ? [{ state: this.engine.exportState() }] : [];
    this.redoStack = [];
    this.refresh();
  }

  depth(): { undo: number; redo: number } {
    return {
      undo: Math.max(0, this.undoStack.length - 1),
      redo: this.redoStack.length,
    };
  }

  private pushCheckpoint(checkpoint: Checkpoint = { state: this.engine.exportState() }): void {
    this.undoStack.push(checkpoint);
    if (this.undoStack.length > this.maxDepth + 1) {
      const baseline = this.undoStack.shift();
      const first = this.undoStack[0];
      if (baseline && 'state' in baseline && first && 'delta' in first) {
        applyDelta(baseline.state, first.delta);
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

  private apply(state: ExportedEngineState): void {
    this.assertVersion(state);
    this.suppressNextEmit = true;
    try {
      this.engine.importState(state);
    } finally {
      this.suppressNextEmit = false;
    }
  }
}
