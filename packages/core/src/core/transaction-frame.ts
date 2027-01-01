import type { NestedCollectionRowBackup } from './collection-runtime';
import type { NestedLifecycleHandle } from './engine-internal';
import type { EngineStateBackup } from './engine-state-io';
import { ValueNode, WtField } from './model';
import { type RowSegment } from './path';
import type { RowBaseline } from './row-order';
import type { CompiledField } from './visibility-runtime';

export interface RemovedFieldSnapshot {
  readonly path: string;
  readonly field: WtField;
  readonly compiled: CompiledField | undefined;
  readonly positionOrder: number | undefined;
}

export interface RowMove {
  readonly kind: 'move';
  readonly collectionPath: string;
  readonly rowKey: string;
  readonly from: number;
  readonly to: number;
}

export type StructuralUndoOp =
  | RowMove
  | {
      readonly kind: 'fullBackup';
      readonly backup: EngineStateBackup;
    }
  | {
      readonly kind: 'append';
      readonly collectionPath: string;
      readonly concreteIndex: number;
      readonly addedPaths: string[];
      readonly prevRowKeySeq: number;
      didRegisterRow: boolean;
    }
  | {
      readonly kind: 'remove';
      readonly collectionPath: string;
      readonly concreteIndex: number;
      readonly removedPosition: number | undefined;
      readonly grouped: boolean;
      readonly removedEntries: RemovedFieldSnapshot[];
      readonly removedRowKey: string | undefined;
      readonly removedNestedRows: NestedCollectionRowBackup[];
    };

export const ABSENT_ENTRY = Symbol();
type CauseUndoEntry = readonly string[] | undefined | typeof ABSENT_ENTRY;
type BoolUndoEntry = boolean | typeof ABSENT_ENTRY;
export type PendingNodeUndo = ValueNode | typeof ABSENT_ENTRY;

interface IndexedPrecisionReset {
  readonly previous: Map<string, boolean> | undefined;
}

interface IndexedPrecisionUndo {
  readonly baseline: Map<string, boolean>;
  readonly entries: Map<string, BoolUndoEntry>;
}

export interface TransactionFrameSavepoint {
  nestedHandles?: NestedLifecycleHandle[];
  pendingContextUndo?: Map<string, ValueNode | undefined>;
  pendingDeletedUndo?: Map<string, boolean>;
  dirtyPathsUndo?: Map<string, boolean>;
  conditionalUndo?: Map<string, boolean>;
  masksUndo?: Map<string, BoolUndoEntry>;
  indexedPrecisionUndo?: IndexedPrecisionUndo;
  indexedPrecisionReset?: IndexedPrecisionReset;
  structuralUndoOps: StructuralUndoOp[];
  hasFullBackup: boolean;
  collectionRowBaseline: Map<string, RowBaseline>;
  containers?: Map<string, boolean>;
  validationRanks?: Map<string, { owner: RowSegment; before: number | undefined }>;
  patchedPaths?: Set<string>;
  projectingValidation?: boolean;
  failureCausesUndo?: Map<string, CauseUndoEntry>;
  visibilityFailureCausesUndo?: Map<string, CauseUndoEntry>;
  affectedVisibilityPaths: Set<string>;
  importedState: boolean;
  unchangedMetadataWrites: number;
}

export function createTransactionFrameSavepoint(): TransactionFrameSavepoint {
  return {
    structuralUndoOps: [],
    hasFullBackup: false,
    collectionRowBaseline: new Map(),
    affectedVisibilityPaths: new Set(),
    importedState: false,
    unchangedMetadataWrites: 0,
  };
}

// The first value seen by the parent is also the rollback baseline
// after any number of successful child transactions.
function mergeBaseline<K, V>(target: Map<K, V>, child: ReadonlyMap<K, V>): void {
  for (const [key, value] of child) if (!target.has(key)) target.set(key, value);
}

export function mergeUndoMap<K, V>(target: Map<K, V>, child: ReadonlyMap<K, V>): void {
  mergeBaseline(target, child);
}

export function mergeUndoSet<T>(target: Set<T>, child: ReadonlySet<T>): void {
  for (const value of child) target.add(value);
}

export function mergeChildFrameSavepoint(
  parent: TransactionFrameSavepoint,
  child: TransactionFrameSavepoint,
  includeUndoJournals = true,
  currentIndexedPrecision: Map<string, boolean> | undefined = undefined,
): void {
  parent.hasFullBackup ||= child.hasFullBackup;
  parent.unchangedMetadataWrites += child.unchangedMetadataWrites;
  if (child.patchedPaths) {
    if (!parent.patchedPaths) parent.patchedPaths = child.patchedPaths;
    else for (const path of child.patchedPaths) parent.patchedPaths.add(path);
  }
  for (const op of child.structuralUndoOps) {
    parent.structuralUndoOps.push(op);
  }
  for (const [collectionPath, keys] of child.collectionRowBaseline) {
    let parentCol = parent.collectionRowBaseline.get(collectionPath);
    if (!parentCol) {
      parentCol = new Map();
      parent.collectionRowBaseline.set(collectionPath, parentCol);
    }
    mergeBaseline(parentCol, keys);
  }
  for (const path of child.affectedVisibilityPaths) {
    parent.affectedVisibilityPaths.add(path);
  }
  if (child.containers) mergeBaseline((parent.containers ??= new Map()), child.containers);
  if (child.validationRanks) mergeBaseline((parent.validationRanks ??= new Map()), child.validationRanks);
  if (child.importedState) {
    parent.importedState = true;
  }
  if (!includeUndoJournals) return;
  if (child.pendingContextUndo?.size) {
    mergeUndoMap((parent.pendingContextUndo ??= new Map()), child.pendingContextUndo);
  }
  if (child.pendingDeletedUndo?.size) {
    mergeUndoMap((parent.pendingDeletedUndo ??= new Map()), child.pendingDeletedUndo);
  }
  if (child.dirtyPathsUndo?.size) {
    mergeUndoMap((parent.dirtyPathsUndo ??= new Map()), child.dirtyPathsUndo);
  }
  if (child.conditionalUndo?.size) {
    mergeUndoMap((parent.conditionalUndo ??= new Map()), child.conditionalUndo);
  }
  if (child.masksUndo?.size) {
    mergeUndoMap((parent.masksUndo ??= new Map()), child.masksUndo);
  }
  const childBaseline = child.indexedPrecisionReset ? child.indexedPrecisionReset.previous : currentIndexedPrecision;
  const parentBaseline = parent.indexedPrecisionReset ? parent.indexedPrecisionReset.previous : childBaseline;
  if (
    child.indexedPrecisionUndo?.entries.size &&
    parentBaseline !== undefined &&
    child.indexedPrecisionUndo.baseline === parentBaseline
  ) {
    if (!parent.indexedPrecisionUndo) {
      parent.indexedPrecisionUndo = child.indexedPrecisionUndo;
    } else if (parent.indexedPrecisionUndo.baseline === parentBaseline) {
      mergeUndoMap(parent.indexedPrecisionUndo.entries, child.indexedPrecisionUndo.entries);
    }
  }
  if (!parent.indexedPrecisionReset && child.indexedPrecisionReset) {
    parent.indexedPrecisionReset = child.indexedPrecisionReset;
  }
  if (child.failureCausesUndo?.size) {
    mergeUndoMap((parent.failureCausesUndo ??= new Map()), child.failureCausesUndo);
  }
  if (child.visibilityFailureCausesUndo?.size) {
    mergeUndoMap((parent.visibilityFailureCausesUndo ??= new Map()), child.visibilityFailureCausesUndo);
  }
}

/**
 * Owns per-transaction pending overlays and lazy first-write savepoint undo journals for nested `batch()` and
 * `preview()` frames.
 */
export class TransactionFrameManager {
  private pendingContext: Record<string, ValueNode> = Object.create(null) as Record<string, ValueNode>;
  private readonly pendingDeletedPaths = new Set<string>();
  private dirtyPathsOverlay: Set<string> | undefined;
  private conditionalOverlay: Set<string> | undefined;
  private masksOverlay: Map<string, boolean> | undefined;
  private indexedPrecisionOverlay: Map<string, boolean> | undefined;
  private failureCausesOverlay: Map<string, readonly string[] | undefined> | undefined;
  private visibilityFailureCausesOverlay: Map<string, readonly string[] | undefined> | undefined;
  private readonly frames: TransactionFrameSavepoint[] = [];

  clearAll(): void {
    this.clearPending();
    this.frames.length = 0;
  }

  clearPending(): void {
    this.pendingContext = Object.create(null) as Record<string, ValueNode>;
    this.pendingDeletedPaths.clear();
    this.dirtyPathsOverlay = undefined;
    this.conditionalOverlay = undefined;
    this.masksOverlay = undefined;
    this.indexedPrecisionOverlay = undefined;
    this.failureCausesOverlay = undefined;
    this.visibilityFailureCausesOverlay = undefined;
  }

  pushFrame(): TransactionFrameSavepoint {
    const frame = createTransactionFrameSavepoint();
    this.frames.push(frame);
    return frame;
  }

  popFrame(): TransactionFrameSavepoint | undefined {
    return this.frames.pop();
  }

  currentFrame(): TransactionFrameSavepoint | undefined {
    return this.frames[this.frames.length - 1];
  }

  get activeFrames(): readonly TransactionFrameSavepoint[] {
    return this.frames;
  }

  private nestedFrame(): TransactionFrameSavepoint | undefined {
    return this.frames.length > 1 ? this.frames[this.frames.length - 1] : undefined;
  }

  mergeIntoCurrentParent(child: TransactionFrameSavepoint): void {
    const parent = this.currentFrame();
    if (parent) {
      mergeChildFrameSavepoint(parent, child, this.frames.length > 1, this.indexedPrecisionOverlay);
    }
  }

  readPendingNode(path: string): ValueNode | undefined {
    return Object.hasOwn(this.pendingContext, path) ? this.pendingContext[path] : undefined;
  }

  hasPendingValue(path: string): boolean {
    return Object.hasOwn(this.pendingContext, path);
  }

  hasDeletions(): boolean {
    return this.pendingDeletedPaths.size > 0;
  }

  isPendingDeleted(path: string): boolean {
    return this.pendingDeletedPaths.has(path);
  }

  pendingValuePaths(): string[] {
    return Object.keys(this.pendingContext);
  }

  getDirtyPaths(): ReadonlySet<string> | undefined {
    return this.dirtyPathsOverlay;
  }

  hasDirtyPath(path: string): boolean {
    return this.dirtyPathsOverlay !== undefined && this.dirtyPathsOverlay.has(path);
  }

  addDirtyPath(path: string): void {
    if (this.dirtyPathsOverlay?.has(path)) return;
    const nested = this.nestedFrame();
    if (nested) {
      const undo = (nested.dirtyPathsUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, false);
    }
    (this.dirtyPathsOverlay ??= new Set()).add(path);
  }

  deleteDirtyPath(path: string): void {
    if (!this.dirtyPathsOverlay?.has(path)) return;
    const nested = this.nestedFrame();
    if (nested) {
      const undo = (nested.dirtyPathsUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, true);
    }
    this.dirtyPathsOverlay.delete(path);
  }

  hasAnyConditionalPath(): boolean {
    return this.conditionalOverlay !== undefined && this.conditionalOverlay.size > 0;
  }

  addConditionalPath(path: string): void {
    if (this.conditionalOverlay?.has(path)) return;
    const nested = this.nestedFrame();
    if (nested) {
      const undo = (nested.conditionalUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, false);
    }
    (this.conditionalOverlay ??= new Set()).add(path);
  }

  deleteConditionalPath(path: string): boolean {
    if (!this.conditionalOverlay?.has(path)) return false;
    const nested = this.nestedFrame();
    if (nested) {
      const undo = (nested.conditionalUndo ??= new Map());
      if (!undo.has(path)) undo.set(path, true);
    }
    this.conditionalOverlay.delete(path);
    return true;
  }

  readMask(path: string): boolean | undefined {
    return this.masksOverlay?.get(path);
  }

  setMask(path: string, visible: boolean): void {
    const inOverlay = this.masksOverlay !== undefined && this.masksOverlay.has(path);
    if (inOverlay && this.masksOverlay?.get(path) === visible) return;
    const nested = this.nestedFrame();
    if (nested) {
      const undo = (nested.masksUndo ??= new Map());
      if (!undo.has(path)) {
        undo.set(path, inOverlay ? (this.masksOverlay?.get(path) ?? ABSENT_ENTRY) : ABSENT_ENTRY);
      }
    }
    (this.masksOverlay ??= new Map()).set(path, visible);
  }

  getIndexedPrecision(): Map<string, boolean> | undefined {
    return this.indexedPrecisionOverlay;
  }

  setIndexedPrecision(next: Map<string, boolean> | undefined): void {
    if (this.indexedPrecisionOverlay === next) return;
    const nested = this.nestedFrame();
    if (nested && !nested.indexedPrecisionReset) {
      nested.indexedPrecisionReset = { previous: this.indexedPrecisionOverlay };
    }
    this.indexedPrecisionOverlay = next;
  }

  recordIndexedPrecisionWrite(target: Map<string, boolean>, path: string, previous: boolean | undefined): void {
    const nested = this.nestedFrame();
    if (!nested) return;
    const baseline = nested.indexedPrecisionReset
      ? nested.indexedPrecisionReset.previous
      : this.indexedPrecisionOverlay;
    if (baseline !== target) return;
    const undo = (nested.indexedPrecisionUndo ??= { baseline: target, entries: new Map() });
    if (!undo.entries.has(path)) {
      undo.entries.set(path, previous === undefined ? ABSENT_ENTRY : previous);
    }
  }

  hasFailureCause(path: string, isVisibility: boolean): boolean {
    const overlay = isVisibility ? this.visibilityFailureCausesOverlay : this.failureCausesOverlay;
    return overlay !== undefined && overlay.has(path);
  }

  readFailureCause(path: string, isVisibility: boolean): readonly string[] | undefined {
    const overlay = isVisibility ? this.visibilityFailureCausesOverlay : this.failureCausesOverlay;
    return overlay?.get(path);
  }

  stageFailureCause(
    path: string,
    causes: readonly string[] | undefined,
    isVisibility: boolean,
    hasCommitted: boolean,
  ): void {
    const overlay = isVisibility ? this.visibilityFailureCausesOverlay : this.failureCausesOverlay;
    const inOverlay = overlay !== undefined && overlay.has(path);
    if (causes === undefined) {
      if (!hasCommitted && !inOverlay) return;
      if (hasCommitted && inOverlay && overlay.get(path) === undefined) return;
    }
    const nested = this.nestedFrame();
    if (nested) {
      const undo = isVisibility
        ? (nested.visibilityFailureCausesUndo ??= new Map())
        : (nested.failureCausesUndo ??= new Map());
      if (!undo.has(path)) {
        undo.set(path, inOverlay ? overlay.get(path) : ABSENT_ENTRY);
      }
    }
    if (causes === undefined && !hasCommitted) {
      overlay?.delete(path);
      return;
    }
    if (isVisibility) {
      (this.visibilityFailureCausesOverlay ??= new Map()).set(path, causes);
    } else {
      (this.failureCausesOverlay ??= new Map()).set(path, causes);
    }
  }

  takeFailureCauseOverlay(isVisibility: boolean): Map<string, readonly string[] | undefined> | undefined {
    const overlay = isVisibility ? this.visibilityFailureCausesOverlay : this.failureCausesOverlay;
    if (isVisibility) this.visibilityFailureCausesOverlay = undefined;
    else this.failureCausesOverlay = undefined;
    return overlay;
  }

  stageValue(path: string, node: ValueNode): void {
    const nested = this.nestedFrame();
    if (nested) {
      const contextUndo = (nested.pendingContextUndo ??= new Map());
      if (!contextUndo.has(path)) {
        contextUndo.set(path, Object.hasOwn(this.pendingContext, path) ? this.pendingContext[path] : undefined);
      }
      const deletedUndo = (nested.pendingDeletedUndo ??= new Map());
      if (!deletedUndo.has(path)) {
        deletedUndo.set(path, this.pendingDeletedPaths.has(path));
      }
    }
    this.pendingContext[path] = node;
    this.pendingDeletedPaths.delete(path);
  }

  stageDeletion(path: string): void {
    const nested = this.nestedFrame();
    if (nested) {
      const contextUndo = (nested.pendingContextUndo ??= new Map());
      if (!contextUndo.has(path)) {
        contextUndo.set(path, Object.hasOwn(this.pendingContext, path) ? this.pendingContext[path] : undefined);
      }
      const deletedUndo = (nested.pendingDeletedUndo ??= new Map());
      if (!deletedUndo.has(path)) {
        deletedUndo.set(path, this.pendingDeletedPaths.has(path));
      }
    }
    delete this.pendingContext[path];
    this.pendingDeletedPaths.add(path);
  }

  markAffectedVisibility(path: string): void {
    this.currentFrame()?.affectedVisibilityPaths.add(path);
  }

  markPatched(path: string): void {
    const frame = this.currentFrame();
    if (frame) (frame.patchedPaths ??= new Set()).add(path);
  }

  markImportedState(): void {
    const frame = this.currentFrame();
    if (frame) {
      frame.importedState = true;
    }
  }

  pushStructuralUndoOp(op: StructuralUndoOp): void {
    this.currentFrame()?.structuralUndoOps.push(op);
  }

  ensureFullBackup(createBackup: () => EngineStateBackup): void {
    const top = this.currentFrame();
    if (!top || top.hasFullBackup) return;
    const backup = createBackup();
    top.hasFullBackup = true;
    top.structuralUndoOps.push({ kind: 'fullBackup', backup });
  }

  rowBaseline(path: string): RowBaseline | undefined {
    const frame = this.currentFrame();
    if (!frame) return;
    let links = frame.collectionRowBaseline.get(path);
    if (!links) frame.collectionRowBaseline.set(path, (links = new Map()));
    return links;
  }

  recordNewRow(path: string, key: string): void {
    const links = this.rowBaseline(path);
    if (links && !links.has(key)) links.set(key, undefined);
  }

  recordRows(path: string, rows: ReadonlyMap<string, number>): void {
    const links = this.rowBaseline(path);
    if (!links) return;
    let previous: string | undefined;
    for (const [key, index] of rows) {
      if (!links.has(key)) links.set(key, { index, previous });
      previous = key;
    }
  }

  rollbackFrame(
    frame: TransactionFrameSavepoint,
    isOutermost: boolean,
    applyStructuralUndoOp: (op: StructuralUndoOp) => void,
  ): void {
    if (!isOutermost) {
      if (frame.pendingContextUndo) {
        for (const [key, prev] of frame.pendingContextUndo) {
          if (prev === undefined) delete this.pendingContext[key];
          else this.pendingContext[key] = prev;
        }
      }
      if (frame.pendingDeletedUndo) {
        for (const [key, wasDeleted] of frame.pendingDeletedUndo) {
          if (wasDeleted) this.pendingDeletedPaths.add(key);
          else this.pendingDeletedPaths.delete(key);
        }
      }
      if (frame.dirtyPathsUndo) {
        for (const [key, wasPresent] of frame.dirtyPathsUndo) {
          if (wasPresent) (this.dirtyPathsOverlay ??= new Set()).add(key);
          else this.dirtyPathsOverlay?.delete(key);
        }
      }
      if (frame.conditionalUndo) {
        for (const [key, wasPresent] of frame.conditionalUndo) {
          if (wasPresent) (this.conditionalOverlay ??= new Set()).add(key);
          else this.conditionalOverlay?.delete(key);
        }
      }
      if (frame.masksUndo) {
        for (const [key, prev] of frame.masksUndo) {
          if (prev === ABSENT_ENTRY) this.masksOverlay?.delete(key);
          else (this.masksOverlay ??= new Map()).set(key, prev);
        }
      }
      if (frame.indexedPrecisionReset) {
        this.indexedPrecisionOverlay = frame.indexedPrecisionReset.previous;
      }
      if (frame.indexedPrecisionUndo && this.indexedPrecisionOverlay === frame.indexedPrecisionUndo.baseline) {
        for (const [key, prev] of frame.indexedPrecisionUndo.entries) {
          if (prev === ABSENT_ENTRY) this.indexedPrecisionOverlay.delete(key);
          else this.indexedPrecisionOverlay.set(key, prev);
        }
      }
      if (frame.failureCausesUndo) {
        for (const [key, prev] of frame.failureCausesUndo) {
          if (prev === ABSENT_ENTRY) this.failureCausesOverlay?.delete(key);
          else (this.failureCausesOverlay ??= new Map()).set(key, prev);
        }
      }
      if (frame.visibilityFailureCausesUndo) {
        for (const [key, prev] of frame.visibilityFailureCausesUndo) {
          if (prev === ABSENT_ENTRY) this.visibilityFailureCausesOverlay?.delete(key);
          else (this.visibilityFailureCausesOverlay ??= new Map()).set(key, prev);
        }
      }
    }
    for (let i = frame.structuralUndoOps.length - 1; i >= 0; i--) {
      const op = frame.structuralUndoOps[i];
      if (!op) continue;
      applyStructuralUndoOp(op);
    }
    if (isOutermost) {
      this.clearPending();
    }
  }
}
