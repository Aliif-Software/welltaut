import { ErrorCode } from '../constants';
import { EngineCompiler } from './engine-compiler';
import { type ActiveTransactionTrace, EngineEvaluation } from './engine-evaluation';
import { EngineEvents } from './engine-events';
import { safeLogError } from './engine-internal';
import { EngineSchema } from './engine-schema';
import { WtProtocolError } from './errors';
import type {
  ActionCommand,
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
  cloneEvalError,
} from './transaction';
import { TransactionSession } from './transaction-session';

function assertSynchronous(result: unknown, operation: 'batch' | 'withPreview'): void {
  if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return;
  // Read once, including for foreign thenables with an accessor.
  const then: unknown = Reflect.get(result, 'then');
  if (typeof then !== 'function') return;
  // Observe a rejected continuation even though the transaction itself fails synchronously.
  void new Promise<unknown>((resolve, reject) => {
    Reflect.apply(then, result, [resolve, reject]);
  }).catch(() => {});
  throw new WtProtocolError(
    ErrorCode.InvalidCommand,
    `${operation}() requires a synchronous callback.`,
  );
}

export class EngineTransactions {
  private projecting = false;

  constructor(
    private readonly model: Pick<
      EngineSchema,
      | 'assertCompiled'
      | 'compiledFields'
      | 'finishRowChanges'
      | 'restoreRevision'
      | 'rowRegistry'
      | 'savePreview'
      | 'schema'
      | 'schemaRevision'
      | 'visibilityStore'
    >,
    private readonly tx: TransactionSession,
    private readonly events: Pick<
      EngineEvents,
      | 'applyWithDerivations'
      | 'assertNotEmitting'
      | 'createView'
      | 'destroyGeneration'
      | 'emit'
      | 'lifecycleObservers'
      | 'logger'
      | 'publish'
      | 'resetDerivations'
    >,
    private readonly evaluation: Pick<
      EngineEvaluation,
      'applyHiddenResets' | 'flushDirty' | 'precision' | 'resolveFieldVisibilityLive'
    >,
    private readonly compiler: Pick<EngineCompiler, 'applyStructuralUndoOp'>,
    private readonly apply: (command: ActionCommand) => ActionCommand,
  ) {}

  assertWritable(): void {
    if (this.projecting) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'A preview projection is read-only.');
    }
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
  preview<Result>(
    commands: ActionCommand[],
    project?: PreviewCallback<Result>,
  ): ChangeSet | Result {
    const operation = project ? 'withPreview' : 'preview';
    this.events.assertNotEmitting(operation);
    this.model.assertCompiled();
    if (!Array.isArray(commands)) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Commands must be an array');
    }
    if (this.tx.transactionCoordinator.isActive()) {
      throw new WtProtocolError(
        ErrorCode.TransactionAlreadyActive,
        `Cannot call ${operation}() while inside an active transaction.`,
      );
    }

    const genAtStart = this.events.destroyGeneration;
    const frame = this.tx.frameManager.pushFrame();
    const restorePreview = this.model.savePreview();
    this.events.resetDerivations();
    try {
      this.tx.transactionCoordinator.beginPreview();
      this.tx.frameManager.clearPending();
      this.model.visibilityStore.beginTransaction();
      this.tx.inPreview = true;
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
      const result = withVisibilityChanges(changeSet, visibility);
      return project ? this.project<Result>(project, result) : result;
    } finally {
      if (this.events.destroyGeneration === genAtStart) {
        if (this.tx.transactionCoordinator.isActive()) {
          this.tx.transactionCoordinator.rollback();
        }
        this.tx.frameManager.popFrame();
        this.rollbackFrameSavepoint(frame, true);
        restorePreview();
        this.events.resetDerivations();
        this.tx.inPreview = false;
        for (const observer of Array.from(this.events.lifecycleObservers)) {
          if (this.events.destroyGeneration !== genAtStart) break;
          try {
            observer.onAfterPreview?.();
          } catch (error) {
            safeLogError(this.events.logger, 'Lifecycle observer onAfterPreview error:', error);
          }
        }
      }
    }
  }

  private project<Result>(project: PreviewCallback<Result>, changeSet: ChangeSet): Result {
    let source: { reader: ReadonlyEngineView; rows: EngineSchema['rowRegistry'] } | undefined = {
      reader: this.events.createView(),
      rows: this.model.rowRegistry,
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
      getCollectionRows: (path) => active().rows.getRows(path),
    });
    this.projecting = true;
    try {
      const result = project(view, changeSet);
      source = undefined;
      assertSynchronous(result, 'withPreview');
      return result;
    } finally {
      source = undefined;
      this.projecting = false;
    }
  }

  private runTransaction(work: (frame: TransactionFrameSavepoint) => void): ChangeSet {
    const genAtStart = this.events.destroyGeneration;
    const schemaRevisionAtStart = this.model.schemaRevision;
    const isOutermost = !this.tx.transactionCoordinator.isActive();
    const frame = this.tx.frameManager.pushFrame();

    let restoreObservers: Array<() => void> | undefined;
    let committedChangeSet: ChangeSet;
    let completedTrace: ActiveTransactionTrace | null = null;
    let hasChanges = false;
    let valueOnly = false;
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
          if (observer.captureNestedRollback) {
            restoreObservers ??= [];
            restoreObservers.push(observer.captureNestedRollback());
          }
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
      let changeSet = this.tx.transactionCoordinator.commit();
      this.tx.frameManager.popFrame();

      if (!isOutermost) {
        this.tx.frameManager.mergeIntoCurrentParent(frame);
        return changeSet;
      }

      this.tx.frameManager.clearPending();
      this.events.resetDerivations();
      if (preparedVisibility !== null) {
        changeSet = withVisibilityChanges(changeSet, preparedVisibility);
        preparedVisibility.apply();
      }
      this.model.visibilityStore.endTransaction();
      completedTrace = this.tx.activeTrace;
      this.tx.activeTrace = null;
      const collectionRowsChanged =
        this.model.rowRegistry.hasDeltasChanged(frame.collectionRowBaseline) ||
        (frame.initialCollectionRowsBackup !== null &&
          this.model.rowRegistry.hasSnapshotChanged(frame.initialCollectionRowsBackup));
      valueOnly =
        !frame.importedState &&
        !collectionRowsChanged &&
        schemaRevisionAtStart === this.model.schemaRevision;
      hasChanges =
        Object.keys(changeSet.changes).length > 0 ||
        changeSet.deletedPaths.length > 0 ||
        Object.keys(changeSet.errors).length > 0 ||
        Object.keys(changeSet.visibilityChanges).length > 0 ||
        changeSet.visibilityErrorChanges !== undefined ||
        collectionRowsChanged;
      committedChangeSet = changeSet;
    } catch (error) {
      if (this.events.destroyGeneration === genAtStart) {
        if (this.tx.transactionCoordinator.isActive()) {
          this.tx.transactionCoordinator.rollback();
        }
        this.tx.frameManager.popFrame();
        this.rollbackFrameSavepoint(frame, isOutermost);
        this.model.restoreRevision(schemaRevisionAtStart);
        for (const restore of restoreObservers ?? []) restore();
        if (isOutermost) {
          this.events.resetDerivations();
          this.tx.activeTrace = null;
        }
      }
      throw error;
    }

    this.events.publish(() => {
      if (completedTrace !== null && this.tx.onTraceFn !== undefined) {
        const traceEvent: EvaluationTraceEvent = {
          transactionId: committedChangeSet.transactionId,
          triggeredPaths: Array.from(completedTrace.triggeredPaths),
          executionPlan: completedTrace.executionPlan,
          evaluatedPaths: completedTrace.evaluatedPaths,
          skippedNoOpCount: completedTrace.skippedNoOpCount,
          durationMs: performance.now() - completedTrace.startMs,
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
      if (frame.importedState) {
        for (const observer of Array.from(this.events.lifecycleObservers)) {
          if (this.events.destroyGeneration !== genAtStart) return;
          try {
            observer.onAfterImportCommit?.();
          } catch (error) {
            safeLogError(
              this.events.logger,
              'Lifecycle observer onAfterImportCommit error:',
              error,
            );
          }
        }
      }
      if (this.events.destroyGeneration !== genAtStart) return;
      if (hasChanges) {
        this.events.emit(committedChangeSet, resetPaths, unchangedWrites, valueOnly);
      } else {
        for (const observer of Array.from(this.events.lifecycleObservers)) {
          if (this.events.destroyGeneration !== genAtStart) return;
          try {
            observer.onAfterSilentCommit?.(
              committedChangeSet,
              resetPaths,
              unchangedWrites,
              schemaRevisionAtStart !== this.model.schemaRevision,
            );
          } catch (error) {
            safeLogError(
              this.events.logger,
              'Lifecycle observer onAfterSilentCommit error:',
              error,
            );
          }
        }
      }
    });
    return committedChangeSet;
  }

  private rollbackFrameSavepoint(frame: TransactionFrameSavepoint, isOutermost: boolean): void {
    let hadStructuralUndo = false;
    this.tx.frameManager.rollbackFrame(frame, isOutermost, (op) => {
      hadStructuralUndo = true;
      this.compiler.applyStructuralUndoOp(op);
    });
    if (hadStructuralUndo) {
      this.evaluation.precision.clear();
    }
    if (isOutermost) {
      this.model.finishRowChanges();
      this.model.visibilityStore.endTransaction();
      if (!this.tx.inPreview) {
        for (const observer of Array.from(this.events.lifecycleObservers)) {
          observer.onRollback?.();
        }
      }
    } else {
      this.model.visibilityStore.clearTxCache();
    }
  }
}
