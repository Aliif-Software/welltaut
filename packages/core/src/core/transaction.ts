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
import { isDescendantPath } from './path';
import type { CompiledField } from './visibility-runtime';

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
}

export type StructuralUndoOp =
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
      readonly removedEntries: RemovedFieldSnapshot[];
      readonly removedRowKey: string | undefined;
      readonly removedNestedRows: NestedCollectionRowBackup[];
    };

export interface TransactionFrameSavepoint {
  pendingContextUndo: Map<string, ValueNode | undefined>;
  pendingDeletedUndo: Map<string, boolean>;
  structuralUndoOps: StructuralUndoOp[];
  hasFullBackup: boolean;
  collectionRowBaseline: Map<string, Map<string, number | undefined>>;
  initialCollectionRowsBackup: Map<string, Map<string, number>> | null;
  dirtyPaths: Set<string>;
  indexedPrecision: Map<string, boolean> | undefined;
  affectedVisibilityPaths: Set<string>;
  importedState: boolean;
}

export function createTransactionFrameSavepoint(): TransactionFrameSavepoint {
  return {
    pendingContextUndo: new Map(),
    pendingDeletedUndo: new Map(),
    structuralUndoOps: [],
    hasFullBackup: false,
    collectionRowBaseline: new Map(),
    initialCollectionRowsBackup: null,
    dirtyPaths: new Set(),
    indexedPrecision: undefined,
    affectedVisibilityPaths: new Set(),
    importedState: false,
  };
}

export function mergeChildFrameSavepoint(
  parent: TransactionFrameSavepoint,
  child: TransactionFrameSavepoint,
): void {
  parent.hasFullBackup ||= child.hasFullBackup;
  parent.dirtyPaths = child.dirtyPaths;
  parent.indexedPrecision = child.indexedPrecision;
  for (const [key, prev] of child.pendingContextUndo) {
    if (!parent.pendingContextUndo.has(key)) {
      parent.pendingContextUndo.set(key, prev);
    }
  }
  for (const [key, wasDeleted] of child.pendingDeletedUndo) {
    if (!parent.pendingDeletedUndo.has(key)) {
      parent.pendingDeletedUndo.set(key, wasDeleted);
    }
  }
  for (const op of child.structuralUndoOps) {
    parent.structuralUndoOps.push(op);
  }
  for (const [collectionPath, keys] of child.collectionRowBaseline) {
    let parentCol = parent.collectionRowBaseline.get(collectionPath);
    if (!parentCol) {
      parentCol = new Map<string, number | undefined>();
      parent.collectionRowBaseline.set(collectionPath, parentCol);
    }
    for (const [rowKey, prevIndex] of keys) {
      if (!parentCol.has(rowKey)) {
        parentCol.set(rowKey, prevIndex);
      }
    }
  }
  if (parent.initialCollectionRowsBackup === null && child.initialCollectionRowsBackup !== null) {
    parent.initialCollectionRowsBackup = child.initialCollectionRowsBackup;
  }
  for (const path of child.affectedVisibilityPaths) {
    parent.affectedVisibilityPaths.add(path);
  }
  if (child.importedState) {
    parent.importedState = true;
  }
}

export function recordFrameRowBaseline(
  frame: TransactionFrameSavepoint | undefined,
  collectionPath: string,
  rowKey: string,
  previousIndex: number | undefined,
): void {
  if (!frame) return;
  let baseline = frame.collectionRowBaseline.get(collectionPath);
  if (!baseline) {
    baseline = new Map<string, number | undefined>();
    frame.collectionRowBaseline.set(collectionPath, baseline);
  }
  if (!baseline.has(rowKey)) {
    baseline.set(rowKey, previousIndex);
  }
}

/**
 * Owns per-transaction pending value/deletion overlays and the two-tier savepoint stack for nested
 * `batch()` and `preview()` frames.
 */
export class TransactionFrameManager {
  private pendingContext: Record<string, ValueNode> = Object.create(null) as Record<
    string,
    ValueNode
  >;
  private readonly pendingDeletedPaths = new Set<string>();
  private readonly frames: TransactionFrameSavepoint[] = [];

  clearAll(): void {
    this.pendingContext = Object.create(null) as Record<string, ValueNode>;
    this.pendingDeletedPaths.clear();
    this.frames.length = 0;
  }

  clearPending(): void {
    this.pendingContext = Object.create(null) as Record<string, ValueNode>;
    this.pendingDeletedPaths.clear();
  }

  pushFrame(): TransactionFrameSavepoint {
    const frame = createTransactionFrameSavepoint();
    const parent = this.currentFrame();
    if (parent) frame.dirtyPaths = new Set(parent.dirtyPaths);
    if (parent?.indexedPrecision) frame.indexedPrecision = new Map(parent.indexedPrecision);
    this.frames.push(frame);
    return frame;
  }

  popFrame(): TransactionFrameSavepoint | undefined {
    return this.frames.pop();
  }

  currentFrame(): TransactionFrameSavepoint | undefined {
    return this.frames[this.frames.length - 1];
  }

  mergeIntoCurrentParent(child: TransactionFrameSavepoint): void {
    const parent = this.currentFrame();
    if (parent) {
      mergeChildFrameSavepoint(parent, child);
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

  stageValue(path: string, node: ValueNode): void {
    const frame = this.currentFrame();
    if (frame) {
      if (!frame.pendingContextUndo.has(path)) {
        const prev = Object.hasOwn(this.pendingContext, path)
          ? this.pendingContext[path]
          : undefined;
        frame.pendingContextUndo.set(path, prev ? cloneNode(prev) : undefined);
      }
      if (!frame.pendingDeletedUndo.has(path)) {
        frame.pendingDeletedUndo.set(path, this.pendingDeletedPaths.has(path));
      }
    }
    this.pendingContext[path] = node;
    this.pendingDeletedPaths.delete(path);
  }

  stageDeletion(path: string): void {
    const frame = this.currentFrame();
    if (frame) {
      if (!frame.pendingContextUndo.has(path)) {
        const prev = Object.hasOwn(this.pendingContext, path)
          ? this.pendingContext[path]
          : undefined;
        frame.pendingContextUndo.set(path, prev ? cloneNode(prev) : undefined);
      }
      if (!frame.pendingDeletedUndo.has(path)) {
        frame.pendingDeletedUndo.set(path, this.pendingDeletedPaths.has(path));
      }
    }
    delete this.pendingContext[path];
    this.pendingDeletedPaths.add(path);
  }

  markAffectedVisibility(path: string): void {
    this.currentFrame()?.affectedVisibilityPaths.add(path);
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

  ensureFullBackup(
    createBackup: () => EngineStateBackup,
    captureRowSnapshot: boolean = false,
  ): void {
    const top = this.currentFrame();
    if (!top) return;
    if (top.hasFullBackup) return;
    const snapshot = createBackup();
    top.hasFullBackup = true;
    top.structuralUndoOps.push({ kind: 'fullBackup', backup: snapshot });
    if (captureRowSnapshot && top.initialCollectionRowsBackup === null) {
      top.initialCollectionRowsBackup = snapshot.collectionRows;
    }
  }

  recordRowBaseline(
    collectionPath: string,
    rowKey: string,
    previousIndex: number | undefined,
  ): void {
    recordFrameRowBaseline(this.currentFrame(), collectionPath, rowKey, previousIndex);
  }

  rollbackFrame(
    frame: TransactionFrameSavepoint,
    isOutermost: boolean,
    applyStructuralUndoOp: (op: StructuralUndoOp) => void,
  ): void {
    for (const [key, prev] of frame.pendingContextUndo) {
      if (prev === undefined) {
        delete this.pendingContext[key];
      } else {
        this.pendingContext[key] = prev;
      }
    }
    for (const [key, wasDeleted] of frame.pendingDeletedUndo) {
      if (wasDeleted) {
        this.pendingDeletedPaths.add(key);
      } else {
        this.pendingDeletedPaths.delete(key);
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
): ChangeSet {
  const { visibilityChanges, visibilityErrorChanges } = visibility;
  const hasErrors = Object.keys(visibilityErrorChanges).length > 0;
  if (!hasErrors && Object.keys(visibilityChanges).length === 0) return changeSet;
  if (hasErrors) {
    for (const error of Object.values(visibilityErrorChanges)) {
      if (error) freezeDetachedError(error);
    }
  }
  return Object.freeze({
    ...changeSet,
    visibilityChanges: Object.freeze(visibilityChanges),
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

function snapshotFrame(frame: FrameState): FrameState {
  return {
    pendingChanges: new Map(
      Array.from(frame.pendingChanges, ([path, node]) => [path, cloneNode(node)]),
    ),
    deletedPaths: new Set(frame.deletedPaths),
    resetPaths: new Set(frame.resetPaths),
    unchangedWrites: new Set(frame.unchangedWrites),
    structuralPaths: new Set(frame.structuralPaths),
    transactionId: frame.transactionId,
    startTime: frame.startTime,
  };
}

/**
 * Nested-batch transaction coordinator for the real WtEngine. Only the outermost frame writes to
 * the blackboard and produces a ChangeSet (I1). Inner failure restores its savepoint without
 * disturbing the outer frame (I3).
 */
export class TransactionCoordinator implements ITransactionCoordinator {
  private txDepth = 0;
  private frame: FrameState | null = null;
  private readonly savepoints: FrameState[] = [];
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
    this.frame = {
      pendingChanges: new Map(),
      deletedPaths: new Set(),
      resetPaths: new Set(),
      unchangedWrites: new Set(),
      structuralPaths: new Set(),
      transactionId: TransactionConstant.PreviewId,
      startTime: this.clock(),
    };
    this.savepoints.push(snapshotFrame(this.frame));
    this.txDepth = 1;
  }

  /** Starts a nested frame; only the outermost caller should use begin(). */
  beginNested(): void {
    if (this.txDepth === 0) {
      this.frame = {
        pendingChanges: new Map(),
        deletedPaths: new Set(),
        resetPaths: new Set(),
        unchangedWrites: new Set(),
        structuralPaths: new Set(),
        transactionId: this.generateId(),
        startTime: this.clock(),
      };
    }
    const frame = this.requireFrame();
    this.savepoints.push(snapshotFrame(frame));
    this.txDepth += 1;
  }

  commit(): ChangeSet {
    if (this.txDepth === 0) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction to commit');
    }
    const frame = this.requireFrame();
    this.savepoints.pop();
    this.txDepth -= 1;
    if (this.txDepth > 0) return emptyChangeSet(frame.transactionId, frame.startTime);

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
    const savepoint = this.savepoints.pop();
    this.txDepth -= 1;
    if (savepoint && this.txDepth > 0) this.frame = savepoint;
    if (this.txDepth === 0) this.resetFrame();
  }

  isActive(): boolean {
    return this.txDepth > 0;
  }

  getResetPaths(): ReadonlySet<string> {
    return this.requireFrame().resetPaths;
  }

  recordUnchangedWrite(path: string): void {
    this.requireFrame().unchangedWrites.add(path);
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
      this.pendingChanges().set(command.path, {
        kind: 'value',
        value: cloneValue(command.payload),
      });
      this.deletedPaths().delete(command.path);
      return;
    }
    switch (command.type) {
      case CommandType.Delete:
        this.deletedPaths().add(command.path);
        this.pendingChanges().delete(command.path);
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
            this.pendingChanges().set(command.path, {
              kind: 'value',
              value: cloneValue(command.payload.value),
            });
            this.deletedPaths().delete(command.path);
          }
        }
        break;
      case CommandType.AppendItem:
      case CommandType.RemoveItem:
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
    const frame = this.requireFrame();
    frame.pendingChanges.set(path, cloneNode(node));
    frame.deletedPaths.delete(path);
    if (structural) frame.structuralPaths.add(path);
  }

  stageDeletion(path: string, structural = false): void {
    if (!this.isActive()) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'No active transaction');
    }
    const frame = this.requireFrame();
    frame.deletedPaths.add(path);
    frame.pendingChanges.delete(path);
    // A replacement row owns a new key even if it reuses the same input value.
    if (structural) frame.structuralPaths.add(path);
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

  private pendingChanges(): Map<string, ValueNode> {
    return this.requireFrame().pendingChanges;
  }

  private deletedPaths(): Set<string> {
    return this.requireFrame().deletedPaths;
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
        this.deletedPaths().add(path);
      }
      this.pendingChanges().delete(path);
      this.requireFrame().resetPaths.add(path);
      return;
    }
    if (field?.value !== undefined) {
      this.pendingChanges().set(path, { kind: 'value', value: cloneValue(field.value) });
      this.deletedPaths().delete(path);
      this.requireFrame().resetPaths.add(path);
    } else {
      if (existsInState) {
        this.deletedPaths().add(path);
      }
      this.pendingChanges().delete(path);
      this.requireFrame().resetPaths.add(path);
    }
  }

  private resetFrame(): void {
    this.frame = null;
    this.savepoints.length = 0;
  }
}
