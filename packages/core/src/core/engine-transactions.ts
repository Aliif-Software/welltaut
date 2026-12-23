import { ErrorCode } from '../constants';
import { EngineCompiler } from './engine-compiler';
import { type ActiveTransactionTrace, EngineEvaluation } from './engine-evaluation';
import { EngineEvents } from './engine-events';
import { type CommitDetails, type MoveDelta, type EngineLifecycleObserver, safeLogError } from './engine-internal';
import { EngineSchema } from './engine-schema';
import { assertNotPreview, WtProtocolError } from './errors';
import type {
  ActionCommand,
  ValueNode,
  BatchCallback,
  ChangeSet,
  EvaluationTraceEvent,
  PreviewCallback,
  PreviewView,
  ReadonlyEngineView,
} from './model';
import {
  withVisibilityChanges,
  type TransactionFrameSavepoint,
  observeThenable,
  cloneEvalError,
  cloneNode,
  nodeEquals,
} from './transaction';
import { TransactionSession } from './transaction-session';

function beginNestedObserver(frame: TransactionFrameSavepoint, observer: EngineLifecycleObserver): void {
  if (observer.beginNestedTransaction) {
    (frame.nestedHandles ??= []).push(observer.beginNestedTransaction());
  }
}

// The undo log already holds row declarations. Collect them only when a
// validation preview or a subscribed adapter needs the affected paths.
function declarationPaths(frame: TransactionFrameSavepoint): ReadonlySet<string> | undefined {
  let paths: Set<string> | undefined;
  const ensure = () => (paths ??= new Set(frame.patchedPaths));
  for (const op of frame.structuralUndoOps) {
    if (op.kind === 'append') {
      for (const path of op.addedPaths) ensure().add(path);
    } else if (op.kind === 'remove') {
      for (const entry of op.removedEntries) ensure().add(entry.path);
    }
  }
  return paths ?? frame.patchedPaths;
}

function assertSynchronous(result: unknown, operation: 'batch' | 'withPreview'): void {
  if (!observeThenable(result)) return;
  throw new WtProtocolError(
    ErrorCode.InvalidCommand,
    `${operation}() requires a synchronous callback.`,
    operation === 'withPreview' ? { reason: 'asyncProjection' } : undefined,
  );
}

export class EngineTransactions {
  constructor(
    private readonly model: Pick<
      EngineSchema,
      | 'assertCompiled'
      | 'compiledFields'
      | 'containers'
      | 'getPresentationRows'
      | 'finishRowChanges'
      | 'restoreRevision'
      | 'positions'
      | 'rowRegistry'
      | 'savePreview'
      | 'schema'
      | 'schemaRevision'
      | 'visibilityStore'
    >,
    private readonly tx: TransactionSession,
    private readonly events: Pick<
      EngineEvents,
      | 'adapters'
      | 'applyWithDerivations'
      | 'assertNotEmitting'
      | 'createView'
      | 'destroyGeneration'
      | 'emit'
      | 'lifecycleObservers'
      | 'logger'
      | 'prepareEmit'
      | 'publish'
      | 'resetDerivations'
      | 'rolledBack'
    >,
    private readonly evaluation: Pick<
      EngineEvaluation,
      'applyHiddenResets' | 'commitFailureCauses' | 'flushDirty' | 'precision' | 'resolveFieldVisibilityLive'
    >,
    private readonly compiler: Pick<EngineCompiler, 'applyStructuralUndoOp'>,
    private readonly apply: (command: ActionCommand) => ActionCommand,
  ) {}

  assertWritable(): void {
    assertNotPreview(this.tx.inPreview);
  }

  attachLifecycleObserver(observer: EngineLifecycleObserver): () => void {
    this.assertWritable();
    const observers = this.events.lifecycleObservers;
    if (!observers.has(observer) && observer.beginNestedTransaction) {
      // A validator created mid-batch needs a savepoint for every open inner frame.
      // The outermost frame uses the ordinary commit and rollback callbacks.
      for (const frame of this.tx.frameManager.activeFrames.slice(1)) {
        beginNestedObserver(frame, observer);
      }
    }
    observers.add(observer);
    return () => {
      this.assertWritable();
      observers.delete(observer);
    };
  }

  /** Called once by the composed validator after commands and hidden resets have settled. */
  beginValidationProjection(): ReadonlySet<string> {
    const frame = this.tx.frameManager.currentFrame();
    if (!this.tx.inPreview || !frame) {
      throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'Expected a preview frame.');
    }
    frame.projectingValidation = true;
    return new Set([
      ...(declarationPaths(frame) ?? []),
      ...this.tx.transactionCoordinator.getResetPaths(),
      ...this.tx.transactionCoordinator.getUnchangedWrites(),
    ]);
  }

  batch<Result>(fn: BatchCallback<Result>): ChangeSet {
    this.assertWritable();
    this.events.assertNotEmitting('batch');
    this.model.assertCompiled();
    return this.runTransaction((frame) => {
      const generation = this.events.destroyGeneration;
      let owner: TransactionFrameSavepoint | undefined = frame;
      let failure: { error: unknown } | undefined;
      const dispatch = (command: ActionCommand) => {
        // Teardown callbacks run before destroy() clears the frame stack.
        if (
          owner === undefined ||
          generation !== this.events.destroyGeneration ||
          owner !== this.tx.frameManager.currentFrame()
        ) {
          throw new WtProtocolError(
            ErrorCode.NoActiveTransaction,
            'The batch dispatcher requires its original active callback.',
          );
        }
        if (failure) throw failure.error;
        try {
          this.events.applyWithDerivations(command, this.apply);
        } catch (error) {
          // A command can fail after staging writes or changing structural indexes.
          // A separate marker also preserves thrown null and undefined values.
          failure ??= { error };
          throw failure.error;
        }
      };
      try {
        let result: unknown;
        try {
          result = fn(dispatch);
        } finally {
          owner = undefined;
        }
        assertSynchronous(result, 'batch');
      } catch (error) {
        throw failure ? failure.error : error;
      }
      if (failure) throw failure.error;
    });
  }

  execute(commands: ActionCommand[]): ChangeSet {
    this.assertWritable();
    this.events.assertNotEmitting('execute');
    this.model.assertCompiled();
    if (!Array.isArray(commands)) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Commands must be an array');
    }
    return this.runTransaction(() => {
      for (const command of commands) {
        this.events.applyWithDerivations(command, this.apply);
      }
    });
  }

  preview(commands: ActionCommand[]): ChangeSet;
  preview<Result>(commands: ActionCommand[], project: PreviewCallback<Result>): Result;
  preview<Result>(commands: ActionCommand[], project?: PreviewCallback<Result>): ChangeSet | Result {
    const operation = project ? 'withPreview' : 'preview';
    this.events.assertNotEmitting(operation);
    this.model.assertCompiled();
    if (!Array.isArray(commands)) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Commands must be an array');
    }
    if (this.tx.inPreview || this.tx.transactionCoordinator.isActive()) {
      throw new WtProtocolError(
        ErrorCode.TransactionAlreadyActive,
        `Cannot call ${operation}() while inside an active transaction.`,
      );
    }

    const genAtStart = this.events.destroyGeneration;
    const frame = this.tx.frameManager.pushFrame();
    this.model.rowRegistry.beginSnapshots();
    const restorePreview = this.model.savePreview();
    const restorePrecision = this.evaluation.precision.beginPreview();
    const cacheMark = this.tx.patterns.begin();
    this.events.resetDerivations();
    try {
      this.tx.inPreview = true;
      this.tx.transactionCoordinator.beginPreview();
      this.tx.frameManager.clearPending();
      this.model.visibilityStore.beginTransaction();
      for (const command of commands) {
        this.events.applyWithDerivations(command, this.apply);
        if (this.events.destroyGeneration !== genAtStart) {
          if (project) {
            throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'Preview was cancelled.');
          }
          return this.tx.emptyChangeSet();
        }
      }
      this.evaluation.flushDirty();
      this.evaluation.applyHiddenResets();
      const changeSet = this.tx.transactionCoordinator.buildPreviewChangeSet();
      const visibility = this.model.visibilityStore.prepareVisibilityCommit(
        frame.affectedVisibilityPaths,
        this.tx.transactionCoordinator.getDeletedPaths(),
        this.model.schema,
        this.model.compiledFields,
        (path) => this.evaluation.resolveFieldVisibilityLive(path),
      );
      const result = withVisibilityChanges(
        changeSet,
        visibility,
        this.model.rowRegistry.orderChanges(frame.collectionRowBaseline).paths,
        this.model.containers.changes(frame),
      );
      return project ? this.project<Result>(project, result) : result;
    } finally {
      if (this.events.destroyGeneration === genAtStart) {
        try {
          if (this.tx.transactionCoordinator.isActive()) this.tx.transactionCoordinator.rollback();
          this.tx.frameManager.popFrame();
          this.rollbackFrameSavepoint(frame, true);
          restorePreview();
          this.events.resetDerivations();
        } finally {
          restorePrecision();
          this.tx.patterns.end(cacheMark, false);
          this.tx.inPreview = false;
        }
      }
    }
  }

  private project<Result>(project: PreviewCallback<Result>, changeSet: ChangeSet): Result {
    let source:
      | {
          reader: ReadonlyEngineView;
          model: Pick<EngineSchema, 'rowRegistry' | 'getPresentationRows'>;
        }
      | undefined = {
      reader: this.events.createView(),
      model: this.model,
    };
    function active() {
      if (source === undefined) {
        throw new WtProtocolError(ErrorCode.NoActiveTransaction, 'The preview view has expired.');
      }
      return source;
    }
    const view = Object.freeze<PreviewView>({
      get isCompiled() {
        return active().reader.isCompiled;
      },
      getValue: (path) => active().reader.getValue(path),
      isFieldVisible: (path) => active().reader.isFieldVisible(path),
      explain: (path) => active().reader.explain(path),
      getCollectionRows: (path) => active().model.rowRegistry.getRows(path),
      getPresentationRows: (path) => active().model.getPresentationRows(path),
    });
    try {
      const result = project(view, changeSet);
      source = undefined;
      assertSynchronous(result, 'withPreview');
      return result;
    } finally {
      source = undefined;
    }
  }

  /** A history step already contains every accepted derivation, in order. */
  replay(commands: readonly ActionCommand[]): void {
    this.assertWritable();
    this.events.assertNotEmitting('history');
    this.model.assertCompiled();
    this.runTransaction(() => {
      for (const command of commands) this.apply(command);
    });
  }

  private captureMoves(frame: TransactionFrameSavepoint): MoveDelta | undefined {
    if (!Array.from(this.events.lifecycleObservers).some((observer) => observer.recordMoves)) return undefined;
    const moves = frame.structuralUndoOps.filter((op) => op.kind === 'move');
    if (!moves.length) return undefined;
    const before = new Map<string, ValueNode | undefined>();
    const structural = this.tx.transactionCoordinator.getStructuralPaths();
    const capture = (path: string, staged?: ValueNode) => {
      if (this.model.compiledFields.get(path)?.ruleAST) return;
      const node = this.tx.blackboard.get(path);
      if (staged !== undefined && !structural.has(path) && nodeEquals(node, staged)) return;
      if (staged === undefined && !structural.has(path) && node === undefined) return;
      before.set(path, node && cloneNode(node));
    };
    for (const [path, staged] of this.tx.transactionCoordinator.getPendingChanges()) capture(path, staged);
    for (const path of this.tx.transactionCoordinator.getDeletedPaths()) capture(path);
    return { moves, before };
  }

  private runTransaction(work: (frame: TransactionFrameSavepoint) => void): ChangeSet {
    const genAtStart = this.events.destroyGeneration;
    const schemaRevisionAtStart = this.model.schemaRevision;
    const isOutermost = !this.tx.transactionCoordinator.isActive();
    const frame = this.tx.frameManager.pushFrame();
    this.model.rowRegistry.beginSnapshots();

    const cacheMark = this.tx.patterns.begin();
    let committedChangeSet: ChangeSet;
    let completedTrace: ActiveTransactionTrace | null = null;
    let hasChanges = false;
    let valueOnly = false;
    let schemaChanged = false;
    let details: CommitDetails | undefined;
    let resetPaths: ReadonlySet<string> | undefined;
    let unchangedWrites: ReadonlySet<string> | undefined;
    try {
      if (isOutermost) {
        this.events.resetDerivations();
        this.tx.transactionCoordinator.begin();
        this.tx.frameManager.clearPending();
        this.model.visibilityStore.beginTransaction();
        if (this.tx.onTraceFn !== undefined) {
          this.tx.activeTrace = {
            startMs: performance.now(),
            triggeredPaths: new Set(),
            executionPlan: [],
            evaluatedPaths: [],
            skippedNoOpCount: 0,
            visibilityErrors: [],
          };
        }
      } else {
        this.tx.transactionCoordinator.beginNested();
        for (const observer of Array.from(this.events.lifecycleObservers)) {
          beginNestedObserver(frame, observer);
        }
      }
      work(frame);
      if (this.events.destroyGeneration !== genAtStart) {
        return this.tx.emptyChangeSet();
      }
      if (isOutermost) {
        this.model.finishRowChanges();
        this.evaluation.flushDirty();
        this.evaluation.applyHiddenResets();
      }
      const preparedVisibility = isOutermost
        ? this.model.visibilityStore.prepareVisibilityCommit(
            frame.affectedVisibilityPaths,
            this.tx.transactionCoordinator.getDeletedPaths(),
            this.model.schema,
            this.model.compiledFields,
            (path) => this.evaluation.resolveFieldVisibilityLive(path),
          )
        : null;
      if (isOutermost) {
        resetPaths = this.tx.transactionCoordinator.getResetPaths();
        unchangedWrites = this.tx.transactionCoordinator.getUnchangedWrites();
      }
      const order = this.model.rowRegistry.orderChanges(frame.collectionRowBaseline);
      const presence = isOutermost ? this.model.containers.changes(frame) : [];
      if (isOutermost) {
        schemaChanged = this.model.schemaRevision - schemaRevisionAtStart !== frame.unchangedMetadataWrites;
        valueOnly =
          !presence.length &&
          !frame.importedState &&
          !order.membership.size &&
          !schemaChanged &&
          frame.structuralUndoOps.every((op) => op.kind === 'move');
        if (order.paths.length) {
          details = {
            positionValidations: frame.validationRanks
              ? this.model.positions.validations(frame.validationRanks)
              : undefined,
            moveDelta: valueOnly ? this.captureMoves(frame) : undefined,
          };
        }
      }
      let changeSet = this.tx.transactionCoordinator.commit();
      this.model.rowRegistry.finishSnapshots(order);
      this.tx.frameManager.popFrame();

      if (!isOutermost) {
        this.tx.frameManager.mergeIntoCurrentParent(frame);
        const { nestedHandles } = frame;
        if (nestedHandles) {
          for (let i = nestedHandles.length - 1; i >= 0; i--) nestedHandles[i]?.commit();
        }
        this.tx.patterns.end(cacheMark, true);
        return changeSet;
      }

      this.evaluation.commitFailureCauses(frame);
      this.tx.frameManager.clearPending();
      this.events.resetDerivations();
      if (preparedVisibility !== null) {
        changeSet = withVisibilityChanges(changeSet, preparedVisibility, order.paths, presence);
        preparedVisibility.apply();
      }
      this.model.visibilityStore.endTransaction();
      completedTrace = this.tx.activeTrace;
      this.tx.activeTrace = null;
      hasChanges =
        Object.keys(changeSet.changes).length > 0 ||
        changeSet.deletedPaths.length > 0 ||
        Object.keys(changeSet.errors).length > 0 ||
        Object.keys(changeSet.visibilityChanges).length > 0 ||
        changeSet.visibilityErrorChanges !== undefined ||
        changeSet.presenceChangedPaths !== undefined ||
        changeSet.orderChangedPaths !== undefined;
      committedChangeSet = changeSet;
      this.tx.patterns.end(cacheMark, true);
    } catch (error) {
      if (this.events.destroyGeneration === genAtStart) {
        try {
          if (this.tx.transactionCoordinator.isActive()) this.tx.transactionCoordinator.rollback();
          this.tx.frameManager.popFrame();
          // onSchemaRestored reads ValidationBatch.getImpureUndo() while the rolling-back frame is still on top.
          try {
            this.rollbackFrameSavepoint(frame, isOutermost);
            this.model.restoreRevision(schemaRevisionAtStart);
          } finally {
            const { nestedHandles } = frame;
            if (nestedHandles) {
              for (let i = nestedHandles.length - 1; i >= 0; i--) nestedHandles[i]?.rollback();
            }
          }
        } finally {
          this.tx.patterns.end(cacheMark, false);
        }
        if (isOutermost) {
          this.events.resetDerivations();
          this.tx.activeTrace = null;
          if (!this.tx.inPreview && this.events.destroyGeneration === genAtStart) {
            this.events.rolledBack();
          }
        }
      }
      throw error;
    }

    this.events.publish(() => {
      const durationMs = completedTrace ? performance.now() - completedTrace.startMs : 0;
      this.events.adapters.commit(
        hasChanges ? committedChangeSet : undefined,
        schemaChanged,
        false,
        () => {
          if (frame.importedState) {
            for (const observer of Array.from(this.events.lifecycleObservers)) {
              if (this.events.destroyGeneration !== genAtStart) return;
              try {
                observer.onAfterImportCommit?.();
              } catch (error) {
                safeLogError(this.events.logger, 'Lifecycle observer onAfterImportCommit error:', error);
              }
            }
          }
          if (this.events.destroyGeneration !== genAtStart) return;
          if (hasChanges) {
            this.events.prepareEmit(committedChangeSet, resetPaths, unchangedWrites, valueOnly, details);
          } else {
            for (const observer of Array.from(this.events.lifecycleObservers)) {
              if (this.events.destroyGeneration !== genAtStart) return;
              try {
                observer.onAfterSilentCommit?.(committedChangeSet, resetPaths, unchangedWrites, schemaChanged);
              } catch (error) {
                safeLogError(this.events.logger, 'Lifecycle observer onAfterSilentCommit error:', error);
              }
            }
          }
        },
        schemaChanged || frame.importedState
          ? () => (frame.importedState ? 'all' : declarationPaths(frame))
          : undefined,
      );
      if (this.events.destroyGeneration !== genAtStart) return;
      if (completedTrace !== null && this.tx.onTraceFn !== undefined) {
        const traceEvent: EvaluationTraceEvent = {
          transactionId: committedChangeSet.transactionId,
          triggeredPaths: Array.from(completedTrace.triggeredPaths),
          executionPlan: completedTrace.executionPlan,
          evaluatedPaths: completedTrace.evaluatedPaths,
          skippedNoOpCount: completedTrace.skippedNoOpCount,
          durationMs,
          ...(completedTrace.visibilityErrors.length > 0
            ? { visibilityErrors: completedTrace.visibilityErrors.map(cloneEvalError) }
            : {}),
        };
        try {
          this.tx.onTraceFn(traceEvent);
        } catch (traceError) {
          safeLogError(this.events.logger, 'Evaluation trace listener error:', traceError);
        }
      }

      if (hasChanges && this.events.destroyGeneration === genAtStart) this.events.emit(committedChangeSet);
    });
    return committedChangeSet;
  }

  private rollbackFrameSavepoint(frame: TransactionFrameSavepoint, isOutermost: boolean): void {
    this.model.containers.rollback(frame);
    let hadStructuralUndo = false;
    let grouped = false;
    this.tx.frameManager.rollbackFrame(frame, isOutermost, (op) => {
      if (op.kind !== 'move') hadStructuralUndo = true;
      if (op.kind === 'remove' && op.grouped) grouped = true;
      this.compiler.applyStructuralUndoOp(op);
    });
    if (grouped) this.model.positions.rebuild();
    this.model.rowRegistry.finishSnapshots();
    if (hadStructuralUndo) {
      this.evaluation.precision.clear();
    }
    if (isOutermost) {
      this.model.finishRowChanges();
      this.model.visibilityStore.endTransaction();
    } else {
      this.model.visibilityStore.clearTxCache();
    }
  }
}
