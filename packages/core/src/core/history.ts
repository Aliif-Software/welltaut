import { EngineLimit, ErrorCode, MigrationPolicyKind } from '../constants';
import { ENGINE_INTERNAL_HOST, type EngineWithInternalHost, safeLogError } from './engine-internal';
import { WtProtocolError } from './errors';
import type { ChangeSet, CollectionRowEntry, ExportedEngineState, IWtEngine } from './model';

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
   * When true (default), snapshot after every subscribe emission. Disable and call `checkpoint()`
   * manually for coarser history.
   */
  autoCheckpoint?: boolean;
}

/**
 * Snapshot-based undo/redo stack over `exportState()` and `importState()`. Attach after calling
 * `compile()`, and call `detach()` when disposing the form.
 */
export class EngineHistory {
  private undoStack: ExportedEngineState[] = [];
  private redoStack: ExportedEngineState[] = [];
  private unsub: (() => void) | null = null;
  private unsubCompile: (() => void) | null = null;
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
      const latest = this.undoStack[this.undoStack.length - 1];
      const current = this.engine.exportState();
      if (latest && latest.schemaVersion !== current.schemaVersion) {
        this.resetBaseline();
      } else if (latest && JSON.stringify(latest) !== JSON.stringify(current)) {
        this.pushCheckpoint(current);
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
    this.undoStack = [this.engine.exportState()];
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
    this.unsub = this.engine.subscribe((cs: ChangeSet) => {
      if (this.suppressNextEmit) {
        this.suppressNextEmit = false;
        return;
      }
      const hasPayloadChanges =
        Object.keys(cs.changes).length > 0 ||
        cs.deletedPaths.length > 0 ||
        Object.keys(cs.errors).length > 0;

      if (!hasPayloadChanges) {
        if (this.undoStack.length === 0 && this.engine.isCompiled()) {
          this.resetBaseline();
          this.refresh();
          return;
        }
        const prev = this.undoStack[this.undoStack.length - 1];
        if (!prev) return;

        if (this.engine.exportCollectionRows) {
          if (areRowKeysEqual(this.engine.exportCollectionRows(), prev.rowKeys)) {
            return;
          }
          this.pushCheckpoint();
          this.refresh();
          return;
        }

        const nextState = this.engine.exportState();
        if (areRowKeysEqual(nextState.rowKeys, prev.rowKeys)) {
          return;
        }
        this.pushCheckpoint(nextState);
        this.refresh();
        return;
      }

      if (this.undoStack.length === 0 && this.engine.isCompiled()) {
        this.resetBaseline();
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
    const previous = this.undoStack[this.undoStack.length - 2];
    if (!current || !previous) return false;
    this.assertVersion(previous);

    const priorUndo = this.undoStack;
    const priorRedo = this.redoStack;
    this.undoStack = this.undoStack.slice(0, -1);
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
    this.assertVersion(next);

    const priorUndo = this.undoStack;
    const priorRedo = this.redoStack;
    this.redoStack = this.redoStack.slice(0, -1);
    this.undoStack = [...this.undoStack, next];
    try {
      this.apply(next);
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
    const nextUndo = this.undoStack.map(transform);
    const nextRedo = this.redoStack.map(transform);
    this.undoStack = nextUndo;
    this.redoStack = nextRedo;
    this.refresh();
  }

  clear(): void {
    this.undoStack = this.engine.isCompiled() ? [this.engine.exportState()] : [];
    this.redoStack = [];
    this.refresh();
  }

  depth(): { undo: number; redo: number } {
    return {
      undo: Math.max(0, this.undoStack.length - 1),
      redo: this.redoStack.length,
    };
  }

  private pushCheckpoint(snap: ExportedEngineState = this.engine.exportState()): void {
    this.undoStack.push(snap);
    if (this.undoStack.length > this.maxDepth + 1) {
      this.undoStack.shift();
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
