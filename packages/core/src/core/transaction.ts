import {
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  ResetMode,
  ResetScope,
  TransactionConstant,
  type ResetMode as ResetModeType,
} from '../constants';
import type { NestedCollectionRowBackup } from './collection-runtime';
import type { NestedLifecycleHandle } from './engine-internal';
import type { EngineStateBackup } from './engine-state-io';
import { WtProtocolError } from './errors';
import {
  IBlackboard,
  ValueNode,
  ActionCommand,
  ChangeSet,
  WtField,
  EvalError,
  EngineValue,
  ReadonlyEngineValue,
  WtSchema,
} from './model';
import { isDescendantPath, type RowSegment } from './path';
import type { RowBaseline } from './row-order';
import type { CompiledField } from './visibility-runtime';

/** Observe a rejected continuation without awaiting or reading a foreign getter twice. */
export function observeThenable(result: unknown): boolean {
  if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return false;
  const then: unknown = Reflect.get(result, 'then');
  if (typeof then !== 'function') return false;
  void new Promise<unknown>((resolve, reject) => {
    Reflect.apply(then, result, [resolve, reject]);
  }).catch(() => {});
  return true;
}

export function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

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

const ABSENT_ENTRY = Symbol();
type CauseUndoEntry = readonly string[] | undefined | typeof ABSENT_ENTRY;
type BoolUndoEntry = boolean | typeof ABSENT_ENTRY;
type PendingNodeUndo = ValueNode | typeof ABSENT_ENTRY;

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
  validationRanks?: Map<RowSegment, number | undefined>;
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

function mergeUndoMap<K, V>(target: Map<K, V>, child: ReadonlyMap<K, V>): void {
  mergeBaseline(target, child);
}

function mergeUndoSet<T>(target: Set<T>, child: ReadonlySet<T>): void {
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
  if (child.validationRanks)
    mergeBaseline((parent.validationRanks ??= new Map()), child.validationRanks);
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
  const childBaseline = child.indexedPrecisionReset
    ? child.indexedPrecisionReset.previous
    : currentIndexedPrecision;
  const parentBaseline = parent.indexedPrecisionReset
    ? parent.indexedPrecisionReset.previous
    : childBaseline;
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
    mergeUndoMap(
      (parent.visibilityFailureCausesUndo ??= new Map()),
      child.visibilityFailureCausesUndo,
    );
  }
}

/**
 * Owns per-transaction pending overlays and lazy first-write savepoint undo journals for nested
 * `batch()` and `preview()` frames.
 */
export class TransactionFrameManager {
  private pendingContext: Record<string, ValueNode> = Object.create(null) as Record<
    string,
    ValueNode
  >;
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

  recordIndexedPrecisionWrite(
    target: Map<string, boolean>,
    path: string,
    previous: boolean | undefined,
  ): void {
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

  takeFailureCauseOverlay(
    isVisibility: boolean,
  ): Map<string, readonly string[] | undefined> | undefined {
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
        contextUndo.set(
          path,
          Object.hasOwn(this.pendingContext, path) ? this.pendingContext[path] : undefined,
        );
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
        contextUndo.set(
          path,
          Object.hasOwn(this.pendingContext, path) ? this.pendingContext[path] : undefined,
        );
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
      if (
        frame.indexedPrecisionUndo &&
        this.indexedPrecisionOverlay === frame.indexedPrecisionUndo.baseline
      ) {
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

export interface ITransactionCoordinator {
  begin(): void;
  beginPreview(): void;
  beginNested(): void;
  commit(): ChangeSet;
  buildPreviewChangeSet(): ChangeSet;
  rollback(): void;
  isActive(): boolean;
  getDepth(): number;
  applyCommand(command: ActionCommand): void;
  stageNode(path: string, node: ValueNode, structural?: boolean): void;
  stageDeletion(path: string): void;
  getPendingNode(path: string): ValueNode | undefined;
  getPendingChanges(): Map<string, ValueNode>;
  getDeletedPaths(): Set<string>;
  getTransactionId(): string;
  setSchemaProvider(provider: () => WtSchema): void;
}

interface FrameState {
  pendingChanges: Map<string, ValueNode>;
  deletedPaths: Set<string>;
  resetPaths: Set<string>;
  unchangedWrites: Set<string>;
  structuralPaths: Set<string>;
  transactionId: string;
  startTime: number;
}

export function cloneEvalError(error: EvalError): EvalError {
  return {
    // Scalar diagnostics, including patternProblem, travel with every detached copy.
    ...error,
    ...(error.dependencyChain !== undefined ? { dependencyChain: [...error.dependencyChain] } : {}),
  };
}

const EMPTY_RECORD = Object.freeze({});
const EMPTY_PATHS: readonly string[] = Object.freeze([]);

export function emptyChangeSet(transactionId: string, timestamp: number): ChangeSet {
  return Object.freeze({
    transactionId,
    timestamp,
    changes: EMPTY_RECORD,
    errors: EMPTY_RECORD,
    deletedPaths: EMPTY_PATHS,
    visibilityChanges: EMPTY_RECORD,
  });
}

function snapshotValue(value: EngineValue): ReadonlyEngineValue {
  return Array.isArray(value) ? Object.freeze(Array.from(value, snapshotValue)) : cloneValue(value);
}

function freezeDetachedError(error: EvalError): Readonly<EvalError> {
  if (error.dependencyChain) Object.freeze(error.dependencyChain);
  return Object.freeze(error);
}

/** Visibility preparation already detached these diagnostics from the committed cache. */
export function withVisibilityChanges(
  changeSet: ChangeSet,
  visibility: {
    readonly visibilityChanges: Record<string, boolean>;
    readonly visibilityErrorChanges: Record<string, EvalError | null>;
  },
  orderChangedPaths: readonly string[] = [],
  presenceChangedPaths: readonly string[] = [],
): ChangeSet {
  const { visibilityChanges, visibilityErrorChanges } = visibility;
  const hasErrors = Object.keys(visibilityErrorChanges).length > 0;
  if (
    !orderChangedPaths.length &&
    !presenceChangedPaths.length &&
    !hasErrors &&
    Object.keys(visibilityChanges).length === 0
  )
    return changeSet;
  if (hasErrors) {
    for (const error of Object.values(visibilityErrorChanges)) {
      if (error) freezeDetachedError(error);
    }
  }
  return Object.freeze({
    ...changeSet,
    visibilityChanges: Object.freeze(visibilityChanges),
    ...(orderChangedPaths.length ? { orderChangedPaths: Object.freeze(orderChangedPaths) } : {}),
    ...(presenceChangedPaths.length
      ? { presenceChangedPaths: Object.freeze(presenceChangedPaths) }
      : {}),
    ...(hasErrors ? { visibilityErrorChanges: Object.freeze(visibilityErrorChanges) } : {}),
  });
}

export function cloneNode(node: ValueNode): ValueNode {
  if (node.kind === 'value') {
    return {
      kind: 'value',
      value: cloneValue(node.value),
      ...(node.decimal ? { decimal: structuredClone(node.decimal) } : {}),
    };
  }
  return { kind: 'error', error: cloneEvalError(node.error) };
}

export function cloneValue(value: EngineValue): EngineValue {
  if (value === 0) return 0;
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  const runtimeValue: unknown = value;
  if (runtimeValue !== null && typeof runtimeValue === 'object') {
    if (runtimeValue instanceof Date) {
      return new Date(runtimeValue.getTime()) as unknown as EngineValue;
    }
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(runtimeValue)) {
      copy[key] = cloneValue(entry as EngineValue);
    }
    return copy as unknown as EngineValue;
  }
  return value;
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date || right instanceof Date) {
    return (
      left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime())
    );
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => valuesEqual(item, right[i]));
  }
  if (Array.isArray(left) || Array.isArray(right)) return false;
  if (left !== null && right !== null && typeof left === 'object' && typeof right === 'object') {
    if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) =>
          Object.hasOwn(right, key) &&
          valuesEqual(
            (left as Record<string, unknown>)[key],
            (right as Record<string, unknown>)[key],
          ),
      )
    );
  }
  return false;
}

export function evalErrorsEqual(
  left: EvalError | undefined,
  right: EvalError | undefined,
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.code === right.code &&
      left.message === right.message &&
      left.patternProblem === right.patternProblem &&
      left.path === right.path &&
      left.dependencyPath === right.dependencyPath &&
      left.phase === right.phase &&
      left.rowKey === right.rowKey &&
      valuesEqual(left.dependencyChain, right.dependencyChain))
  );
}

export function nodeEquals(left: ValueNode | undefined, right: ValueNode | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === 'value' && right.kind === 'value') {
    return (
      valuesEqual(left.value, right.value) &&
      JSON.stringify(left.decimal) === JSON.stringify(right.decimal)
    );
  }
  if (left.kind === 'error' && right.kind === 'error') {
    return evalErrorsEqual(left.error, right.error);
  }
  return false;
}

interface FrameUndo {
  pendingChanges?: Map<string, PendingNodeUndo>;
  deletedPaths?: Map<string, boolean>;
  resetPaths?: Set<string>;
  unchangedWrites?: Set<string>;
  structuralPaths?: Set<string>;
}

/**
 * Nested-batch transaction coordinator for the real WtEngine. Only the outermost frame writes to
 * the blackboard and produces a ChangeSet (I1). Inner failure restores its first-write undo journal
 * without copying inherited state or disturbing the outer frame (I3).
 */
export class TransactionCoordinator implements ITransactionCoordinator {
  private txDepth = 0;
  private frame: FrameState | null = null;
  private readonly undoStack: FrameUndo[] = [];
  private getSchema: (() => WtSchema) | null = null;

  constructor(
    private blackboard: IBlackboard,
    private generateId: () => string = () => Math.random().toString(36).substring(2, 15),
    private clock: () => number = () => Date.now(),
  ) {}

  setSchemaProvider(provider: () => WtSchema): void {
    this.getSchema = provider;
  }

  begin(): void {
    if (this.isActive()) {
      throw new WtProtocolError(ErrorCode.TransactionAlreadyActive, 'Transaction already active');
    }
    this.beginNested();
  }

  /** Starts an isolated dry-run frame without consuming the engine ID generator. */
  beginPreview(): void {
    if (this.isActive()) {
      throw new WtProtocolError(ErrorCode.TransactionAlreadyActive, 'Transaction already active');
    }
    this.openFrame(TransactionConstant.PreviewId);
  }

  private openFrame(transactionId: string): void {
    this.frame = {
      pendingChanges: new Map(),
      deletedPaths: new Set(),
      resetPaths: new Set(),
      unchangedWrites: new Set(),
      structuralPaths: new Set(),
      transactionId,
      startTime: this.clock(),
    };
    this.txDepth = 1;
    this.undoStack.length = 0;
  }

  /** Starts a nested frame; only the outermost caller should use begin(). */
  beginNested(): void {
    if (this.txDepth === 0) {
      this.openFrame(this.generateId());
      return;
    }
    this.undoStack.push({});
    this.txDepth += 1;
  }

  commit(): ChangeSet {
    if (this.txDepth === 0) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction to commit');
    }
    const frame = this.requireFrame();
    this.txDepth -= 1;
    if (this.txDepth > 0) {
      const childUndo = this.undoStack.pop();
      const parentUndo = this.undoStack[this.undoStack.length - 1];
      if (parentUndo && childUndo) {
        if (childUndo.pendingChanges?.size) {
          mergeUndoMap((parentUndo.pendingChanges ??= new Map()), childUndo.pendingChanges);
        }
        if (childUndo.deletedPaths?.size) {
          mergeUndoMap((parentUndo.deletedPaths ??= new Map()), childUndo.deletedPaths);
        }
        if (childUndo.resetPaths?.size) {
          mergeUndoSet((parentUndo.resetPaths ??= new Set()), childUndo.resetPaths);
        }
        if (childUndo.unchangedWrites?.size) {
          mergeUndoSet((parentUndo.unchangedWrites ??= new Set()), childUndo.unchangedWrites);
        }
        if (childUndo.structuralPaths?.size) {
          mergeUndoSet((parentUndo.structuralPaths ??= new Set()), childUndo.structuralPaths);
        }
      }
      return emptyChangeSet(frame.transactionId, frame.startTime);
    }

    const changeSet = this.buildChangeSetFromFrame(frame, true);
    this.resetFrame();
    return changeSet;
  }

  /** Computes the ChangeSet for the active frame without mutating the blackboard. */
  buildPreviewChangeSet(): ChangeSet {
    if (this.txDepth === 0) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction');
    }
    return this.buildChangeSetFromFrame(this.requireFrame(), false);
  }

  private buildChangeSetFromFrame(frame: FrameState, applyToBlackboard: boolean): ChangeSet {
    // An order-only edit can share the frozen empty field maps.
    if (!frame.pendingChanges.size && !frame.deletedPaths.size)
      return emptyChangeSet(frame.transactionId, frame.startTime);
    const changes: Record<string, ReadonlyEngineValue> = {};
    const errors: Record<string, Readonly<EvalError>> = {};
    for (const [path, node] of frame.pendingChanges) {
      const existing = this.blackboard.get(path);
      if (!frame.structuralPaths.has(path) && nodeEquals(existing, node)) {
        continue;
      }
      if (applyToBlackboard) {
        this.blackboard.set(path, node);
      }
      if (node.kind === 'value') setOwnProperty(changes, path, snapshotValue(node.value));
      else setOwnProperty(errors, path, freezeDetachedError(cloneEvalError(node.error)));
    }
    if (applyToBlackboard) {
      for (const path of frame.deletedPaths) this.blackboard.delete(path);
    }

    return Object.freeze({
      transactionId: frame.transactionId,
      timestamp: frame.startTime,
      changes: Object.freeze(changes),
      errors: Object.freeze(errors),
      deletedPaths: frame.deletedPaths.size
        ? Object.freeze(Array.from(frame.deletedPaths))
        : EMPTY_PATHS,
      visibilityChanges: EMPTY_RECORD,
    });
  }

  rollback(): void {
    if (this.txDepth === 0) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction to rollback');
    }
    this.txDepth -= 1;
    if (this.txDepth === 0) {
      this.resetFrame();
      return;
    }
    const frame = this.requireFrame();
    const undo = this.undoStack.pop();
    if (!undo) return;
    if (undo.pendingChanges) {
      for (const [path, prev] of undo.pendingChanges) {
        if (prev === ABSENT_ENTRY) frame.pendingChanges.delete(path);
        else frame.pendingChanges.set(path, prev);
      }
    }
    if (undo.deletedPaths) {
      for (const [path, wasDeleted] of undo.deletedPaths) {
        if (wasDeleted) frame.deletedPaths.add(path);
        else frame.deletedPaths.delete(path);
      }
    }
    if (undo.resetPaths) {
      for (const path of undo.resetPaths) frame.resetPaths.delete(path);
    }
    if (undo.unchangedWrites) {
      for (const path of undo.unchangedWrites) frame.unchangedWrites.delete(path);
    }
    if (undo.structuralPaths) {
      for (const path of undo.structuralPaths) frame.structuralPaths.delete(path);
    }
  }

  isActive(): boolean {
    return this.txDepth > 0;
  }

  getResetPaths(): ReadonlySet<string> {
    return this.requireFrame().resetPaths;
  }

  recordUnchangedWrite(path: string): void {
    this.addUnchangedWrite(path);
  }

  getUnchangedWrites(): ReadonlySet<string> {
    return this.requireFrame().unchangedWrites;
  }

  getDepth(): number {
    return this.txDepth;
  }

  getTransactionId(): string {
    return this.frame?.transactionId ?? '';
  }

  applyCommand(command: ActionCommand): void {
    if (!this.isActive()) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction');
    }
    if (command.type === CommandType.SetValue) {
      if (this.isNoOpSetValue(command)) return;
      this.setPendingChange(command.path, {
        kind: 'value',
        value: cloneValue(command.payload),
      });
      this.deleteDeletedPath(command.path);
      return;
    }
    switch (command.type) {
      case CommandType.Delete:
        this.addDeletedPath(command.path);
        this.deletePendingChange(command.path);
        break;
      case CommandType.Reset:
        this.handleReset(command);
        break;
      case CommandType.PatchMetadata:
        if (
          Object.hasOwn(command.payload, FieldMetadataKey.Value) &&
          command.payload.value !== undefined
        ) {
          const schema = this.getSchema?.();
          const schemaField =
            schema && Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
          if (schemaField?.rule === undefined) {
            this.setPendingChange(command.path, {
              kind: 'value',
              value: cloneValue(command.payload.value),
            });
            this.deleteDeletedPath(command.path);
          }
        }
        break;
      case CommandType.AppendItem:
      case CommandType.RemoveItem:
      case CommandType.MoveItem:
        break;
      default: {
        const unknownType = (command as { type?: unknown }).type;
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Unknown command type: ${String(unknownType)}`,
        );
      }
    }
  }

  stageNode(path: string, node: ValueNode, structural: boolean = false): void {
    if (!this.isActive()) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction');
    }
    this.setPendingChange(path, cloneNode(node));
    this.deleteDeletedPath(path);
    if (structural) this.addStructuralPath(path);
  }

  stageDeletion(path: string, structural = false): void {
    if (!this.isActive()) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction');
    }
    this.addDeletedPath(path);
    this.deletePendingChange(path);
    // A replacement row owns a new key even if it reuses the same input value.
    if (structural) this.addStructuralPath(path);
  }

  getPendingNode(path: string): ValueNode | undefined {
    return this.frame?.pendingChanges.get(path);
  }

  getPendingChanges(): Map<string, ValueNode> {
    return new Map(this.frame?.pendingChanges ?? []);
  }

  getDeletedPaths(): Set<string> {
    return new Set(this.frame?.deletedPaths ?? []);
  }

  private requireFrame(): FrameState {
    if (!this.frame) throw new Error('Internal invariant violation: missing transaction frame');
    return this.frame;
  }

  private pendingChanges(): ReadonlyMap<string, ValueNode> {
    return this.requireFrame().pendingChanges;
  }

  private currentUndo(): FrameUndo | undefined {
    return this.undoStack[this.undoStack.length - 1];
  }

  private setPendingChange(path: string, node: ValueNode): void {
    const frame = this.requireFrame();
    const undo = this.currentUndo();
    if (undo) {
      const log = (undo.pendingChanges ??= new Map());
      if (!log.has(path)) {
        log.set(path, frame.pendingChanges.get(path) ?? ABSENT_ENTRY);
      }
    }
    frame.pendingChanges.set(path, node);
  }

  private deletePendingChange(path: string): void {
    const frame = this.requireFrame();
    const existing = frame.pendingChanges.get(path);
    if (existing === undefined) return;
    const undo = this.currentUndo();
    if (undo) {
      const log = (undo.pendingChanges ??= new Map());
      if (!log.has(path)) log.set(path, existing);
    }
    frame.pendingChanges.delete(path);
  }

  private addDeletedPath(path: string): void {
    const frame = this.requireFrame();
    if (frame.deletedPaths.has(path)) return;
    const undo = this.currentUndo();
    if (undo) {
      const log = (undo.deletedPaths ??= new Map());
      if (!log.has(path)) log.set(path, false);
    }
    frame.deletedPaths.add(path);
  }

  private deleteDeletedPath(path: string): void {
    const frame = this.requireFrame();
    if (!frame.deletedPaths.has(path)) return;
    const undo = this.currentUndo();
    if (undo) {
      const log = (undo.deletedPaths ??= new Map());
      if (!log.has(path)) log.set(path, true);
    }
    frame.deletedPaths.delete(path);
  }

  private addResetPath(path: string): void {
    const frame = this.requireFrame();
    if (frame.resetPaths.has(path)) return;
    const undo = this.currentUndo();
    if (undo) (undo.resetPaths ??= new Set()).add(path);
    frame.resetPaths.add(path);
  }

  private addUnchangedWrite(path: string): void {
    const frame = this.requireFrame();
    if (frame.unchangedWrites.has(path)) return;
    const undo = this.currentUndo();
    if (undo) (undo.unchangedWrites ??= new Set()).add(path);
    frame.unchangedWrites.add(path);
  }

  private addStructuralPath(path: string): void {
    const frame = this.requireFrame();
    if (frame.structuralPaths.has(path)) return;
    const undo = this.currentUndo();
    if (undo) (undo.structuralPaths ??= new Set()).add(path);
    frame.structuralPaths.add(path);
  }

  private isNoOpSetValue(
    command: Extract<ActionCommand, { type: typeof CommandType.SetValue }>,
  ): boolean {
    const frame = this.requireFrame();
    if (frame.deletedPaths.has(command.path)) return false;
    const staged = frame.pendingChanges.get(command.path);
    if (staged && staged.kind !== 'value') return false;
    const current = staged ?? this.blackboard.get(command.path);
    return current?.kind === 'value' && valuesEqual(current.value, command.payload);
  }

  private handleReset(command: Extract<ActionCommand, { type: typeof CommandType.Reset }>): void {
    const scope = command.payload?.scope ?? ResetScope.Path;
    const mode = command.payload?.mode ?? ResetMode.ToSchemaDefault;

    if (scope === ResetScope.Path) {
      this.resetSinglePath(command.path, mode);
      return;
    }

    const matchesSubtree = (path: string): boolean => isDescendantPath(path, command.path);

    const snapshot = this.blackboard.snapshot();
    const pending = this.pendingChanges();
    const schema = this.getSchema?.();
    const rootField =
      schema && Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
    const rootInSchema =
      rootField !== undefined &&
      rootField.rule === undefined &&
      rootField.collection === undefined &&
      rootField.group !== true;
    const rootInState = Object.hasOwn(snapshot, command.path) || pending.has(command.path);

    const paths = new Set<string>();
    if (rootInSchema || rootInState) {
      paths.add(command.path);
    }
    for (const path of Object.keys(snapshot)) {
      if (matchesSubtree(path)) paths.add(path);
    }
    for (const path of pending.keys()) {
      if (matchesSubtree(path)) paths.add(path);
    }
    if (schema) {
      for (const path of Object.keys(schema)) {
        if (matchesSubtree(path)) paths.add(path);
      }
    }
    for (const path of paths) this.resetSinglePath(path, mode);
  }

  private resetSinglePath(path: string, mode: ResetModeType): void {
    const schema = this.getSchema?.();
    const field = schema && Object.hasOwn(schema, path) ? schema[path] : undefined;
    if (field?.rule !== undefined || field?.collection !== undefined || field?.group === true) {
      return;
    }
    const existsInState =
      this.blackboard.get(path) !== undefined || this.pendingChanges().has(path);
    if (mode === ResetMode.Delete) {
      if (existsInState) {
        this.addDeletedPath(path);
      }
      this.deletePendingChange(path);
      this.addResetPath(path);
      return;
    }
    if (field?.value !== undefined) {
      this.setPendingChange(path, { kind: 'value', value: cloneValue(field.value) });
      this.deleteDeletedPath(path);
      this.addResetPath(path);
    } else {
      if (existsInState) {
        this.addDeletedPath(path);
      }
      this.deletePendingChange(path);
      this.addResetPath(path);
    }
  }

  private resetFrame(): void {
    this.frame = null;
    this.undoStack.length = 0;
  }
}
