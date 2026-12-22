import {
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  ResetMode,
  ResetScope,
  TransactionConstant,
  type ResetMode as ResetModeType,
} from '../constants';
import { WtProtocolError } from './errors';
import { IBlackboard, ValueNode, ActionCommand, ChangeSet, EvalError, ReadonlyEngineValue, WtSchema } from './model';
import { isDescendantPath } from './path';
import { ABSENT_ENTRY, type PendingNodeUndo, mergeUndoMap, mergeUndoSet } from './transaction-frame';
import {
  EMPTY_RECORD,
  EMPTY_PATHS,
  snapshotValue,
  freezeDetachedError,
  cloneEvalError,
  emptyChangeSet,
  cloneNode,
  cloneValue,
  nodeEquals,
  valuesEqual,
  setOwnProperty,
} from './transaction-values';
export {
  type RemovedFieldSnapshot,
  type RowMove,
  type StructuralUndoOp,
  type TransactionFrameSavepoint,
  createTransactionFrameSavepoint,
  mergeChildFrameSavepoint,
  TransactionFrameManager,
} from './transaction-frame';
export {
  observeThenable,
  setOwnProperty,
  cloneEvalError,
  emptyChangeSet,
  withVisibilityChanges,
  cloneNode,
  cloneValue,
  valuesEqual,
  evalErrorsEqual,
  nodeEquals,
} from './transaction-values';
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

interface FrameUndo {
  pendingChanges?: Map<string, PendingNodeUndo>;
  deletedPaths?: Map<string, boolean>;
  resetPaths?: Set<string>;
  unchangedWrites?: Set<string>;
  structuralPaths?: Set<string>;
}

const EMPTY_STRUCTURAL_PATHS: ReadonlySet<string> = new Set();

/**
 * Nested-batch transaction coordinator for the real WtEngine. Only the outermost frame writes to the blackboard and
 * produces a ChangeSet (I1). Inner failure restores its first-write undo journal without copying inherited state or
 * disturbing the outer frame (I3).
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
    if (this.txDepth > 1) {
      this.txDepth -= 1;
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
    this.txDepth = 0;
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
    const pendingWrites: [string, ValueNode, ValueNode | undefined][] = [];
    for (const [path, node] of frame.pendingChanges) {
      const existing = this.blackboard.get(path);
      if (!frame.structuralPaths.has(path) && nodeEquals(existing, node)) {
        continue;
      }
      if (applyToBlackboard) pendingWrites.push([path, node, existing]);
      if (node.kind === 'value') setOwnProperty(changes, path, snapshotValue(node.value));
      else setOwnProperty(errors, path, freezeDetachedError(cloneEvalError(node.error)));
    }
    const pendingDeletes: [string, ValueNode | undefined][] = [];
    if (applyToBlackboard) {
      for (const path of frame.deletedPaths) pendingDeletes.push([path, this.blackboard.get(path)]);
    }
    const changeSet = Object.freeze({
      transactionId: frame.transactionId,
      timestamp: frame.startTime,
      changes: Object.freeze(changes),
      errors: Object.freeze(errors),
      deletedPaths: frame.deletedPaths.size ? Object.freeze(Array.from(frame.deletedPaths)) : EMPTY_PATHS,
      visibilityChanges: EMPTY_RECORD,
    });
    if (applyToBlackboard) {
      const undo: [string, ValueNode | undefined][] = [];
      try {
        for (const [path, node, previous] of pendingWrites) {
          undo.push([path, previous]);
          this.blackboard.set(path, node);
        }
        for (const [path, previous] of pendingDeletes) {
          undo.push([path, previous]);
          this.blackboard.delete(path);
        }
      } catch (error) {
        for (let i = undo.length - 1; i >= 0; i -= 1) {
          const entry = undo[i];
          if (!entry) continue;
          try {
            if (entry[1] === undefined) this.blackboard.delete(entry[0]);
            else this.blackboard.set(entry[0], entry[1]);
          } catch {
            // Preserve the original commit error after best-effort blackboard rollback.
          }
        }
        throw error;
      }
    }
    return changeSet;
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
        if (Object.hasOwn(command.payload, FieldMetadataKey.Value) && command.payload.value !== undefined) {
          const schema = this.getSchema?.();
          const schemaField = schema && Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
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
        throw new WtProtocolError(ErrorCode.InvalidCommand, `Unknown command type: ${String(unknownType)}`);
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

  getStructuralPaths(): ReadonlySet<string> {
    return this.frame?.structuralPaths ?? EMPTY_STRUCTURAL_PATHS;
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

  private isNoOpSetValue(command: Extract<ActionCommand, { type: typeof CommandType.SetValue }>): boolean {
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
    const rootField = schema && Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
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
    const existsInState = this.blackboard.get(path) !== undefined || this.pendingChanges().has(path);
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
