import { DispatchQueue } from './delivery.mts';
import type { Action, ChangeSet, Commit, EngineOptions, Observer, TransactionIdentity } from './engine-options.mjs';
import { previewView } from './engine-view.mts';
import type { Engine } from './engine.mjs';
import { immutable } from './immutable.mts';
import { Lifecycle, type PublisherFactory } from './lifecycle.mts';
import { Plugins } from './plugins.mts';
import type { Diagnostic, Schema, Updates } from './protocol.mjs';
import { Frame } from './stage.mts';

export interface Publication {
  change: ChangeSet;
  result: Updates;
  actions: readonly Action[];
  imported: boolean;
  schemaChanged: boolean;
  silent: boolean;
  frame?: Frame;
}

// Match the reference transaction's shared immutable empty paths and
// visibility map. Each commit still owns its values and diagnostics.
const emptyPaths = immutable<string[]>([]);
const noVisibility = immutable<Record<string, boolean>>({});
const emptyErrors = immutable<Record<string, Diagnostic>>({});

function changed(cs: ChangeSet) {
  return (
    Object.keys(cs.changes).length ||
    Object.keys(cs.errors).length ||
    cs.deletedPaths.length ||
    Object.keys(cs.visibilityChanges).length ||
    Object.keys(cs.visibilityErrorChanges ?? {}).length ||
    cs.orderChangedPaths?.length ||
    cs.presenceChangedPaths?.length
  );
}

/** Own subscriptions, adapter notifications and the reentrant queue for one session. */
export class EngineEvents {
  readonly #owner: Pick<Engine, 'dispatch' | 'isCompiled' | 'assertWritable'>;
  readonly lifecycle: Lifecycle;
  readonly plugins: Plugins;
  readonly #queue: DispatchQueue;
  clock: () => number;
  logger: EngineOptions['logger'];
  #id?: () => string;
  #seq = 0;
  trace?: EngineOptions['onTrace'];
  #onQueuedError?: EngineOptions['onQueuedDispatchError'];
  #duringCommit = false;
  #publicationDepth = 0;
  readonly #observers = new Set<Observer>();
  readonly #updates = new Set<(commit: Commit) => void>();
  readonly #compiles = new Set<() => void>();
  readonly #rollback = new Set<() => void>();

  constructor(owner: Engine, options: EngineOptions, queueLimit: number, makePublisher?: PublisherFactory) {
    this.#owner = owner;
    this.#id = options.idGenerator;
    this.trace = options.onTrace;
    this.#onQueuedError = options.onQueuedDispatchError;
    this.#queue = new DispatchQueue(queueLimit);
    this.plugins = new Plugins(
      previewView(owner, () => {}),
      (fn, label) => this.deliver(fn, label),
    );
    this.clock = options.clock ?? Date.now;
    this.logger = options.logger ?? console;
    const invoke = (fn: () => void) => this.deliver(fn);
    const adapters = makePublisher?.(
      () => owner.inPreview(),
      (fn) => this.emit(fn, false),
      invoke,
    );
    this.lifecycle = new Lifecycle(invoke, adapters);
  }
  get emitting() {
    return this.#duringCommit || !!this.lifecycle.adapters?.guarded;
  }
  enqueue(action: Action) {
    this.#queue.add(action);
  }
  updateRuntimeCallbacks(
    options: Pick<EngineOptions, 'clock' | 'idGenerator' | 'logger' | 'onTrace' | 'onQueuedDispatchError'> = {},
  ) {
    this.trace = options.onTrace;
    this.#id = options.idGenerator;
    this.clock = options.clock ?? Date.now;
    this.#onQueuedError = options.onQueuedDispatchError;
    if (options.logger !== undefined) this.logger = options.logger;
  }
  observeRollback(listener: () => void) {
    this.#rollback.add(listener);
    return () => this.#rollback.delete(listener);
  }
  observeUpdates(listener: (commit: Commit) => void) {
    this.#updates.add(listener);
    return () => {
      this.#updates.delete(listener);
    };
  }
  subscribe(listener: Observer) {
    this.#owner.assertWritable();
    this.#observers.add(listener);
    return () => {
      this.#owner.assertWritable();
      this.#observers.delete(listener);
    };
  }
  subscribeToCompiles(listener: () => void) {
    this.#owner.assertWritable();
    this.#compiles.add(listener);
    return () => {
      this.#owner.assertWritable();
      this.#compiles.delete(listener);
    };
  }
  logError(message: string, error: unknown) {
    try {
      this.logger?.error?.(message, error);
    } catch {
      // Logging must never interfere with delivery or cleanup.
    }
  }
  deliver(listener: () => void, label = 'Listener failed') {
    try {
      this.#queue.invoke(listener);
    } catch (error) {
      this.logError(label, error);
    }
  }

  compiled(schema: Schema) {
    this.emit(() => {
      this.lifecycle.prepare(undefined, true, true, () => {
        this.lifecycle.notify((o) => o.onCompile?.(schema));
        const updateListeners = [...this.#updates];
        for (const listener of updateListeners) this.deliver(() => listener({ fields: null }));
      });
      this.plugins.compiled(schema);
      const compileListeners = [...this.#compiles];
      for (const listener of compileListeners)
        if (this.#owner.isCompiled()) this.deliver(listener, 'Compile listener error:');
    }, false);
  }

  rollback() {
    this.lifecycle.notify((o) => o.onRollback?.());
    const rollbackListeners = [...this.#rollback];
    for (const listener of rollbackListeners) this.deliver(listener);
  }
  // These callbacks belong to the start of the outer transaction. Either
  // can throw, so run them before the session accepts a write.
  start(preview = false): TransactionIdentity {
    const now = this.clock();
    const transactionId = preview ? 'preview' : (this.#id?.() ?? `txn-${now}-${++this.#seq}`);
    return { transactionId, timestamp: now };
  }
  // Compact records contain only primitives and optional visibility flags.
  // The decoder has already established whether the reply has any records.
  scalarChange(identity: TransactionIdentity, result: Updates): ChangeSet {
    return Object.freeze({
      transactionId: identity.transactionId,
      timestamp: identity.timestamp,
      changes: Object.freeze(result.values),
      errors: emptyErrors,
      deletedPaths: emptyPaths,
      visibilityChanges: result.visibilityChanges ? Object.freeze(result.visibilityChanges) : noVisibility,
    });
  }
  change(identity: TransactionIdentity, result: Updates): ChangeSet {
    const change: ChangeSet = {
      transactionId: identity.transactionId,
      timestamp: identity.timestamp,
      changes: result.values,
      errors: result.diagnostics ?? {},
      deletedPaths: result.deletedPaths ?? emptyPaths,
      visibilityChanges: result.visibilityChanges ?? noVisibility,
    };
    if (result.visibilityErrorChanges) change.visibilityErrorChanges = result.visibilityErrorChanges;
    if (result.orderChangedPaths) change.orderChangedPaths = result.orderChangedPaths;
    if (result.presenceChangedPaths) change.presenceChangedPaths = result.presenceChangedPaths;

    // Only values and diagnostics can contain nested data. Freeze the
    // fixed-shape envelope directly, retaining deep isolation for both.
    // Enumerate before freezing. A different set of paths on every edit
    // makes copying all values from the frozen object especially costly.
    for (const path of Object.keys(change.changes)) {
      const value = change.changes[path];
      if (Array.isArray(value)) immutable(value);
    }
    Object.freeze(change.changes);
    if (result.diagnostics) immutable(change.errors);
    else Object.freeze(change.errors);
    if (result.deletedPaths) Object.freeze(change.deletedPaths);
    if (result.visibilityChanges) Object.freeze(change.visibilityChanges);
    if (change.visibilityErrorChanges) immutable(change.visibilityErrorChanges);
    if (change.orderChangedPaths) Object.freeze(change.orderChangedPaths);
    if (change.presenceChangedPaths) Object.freeze(change.presenceChangedPaths);
    return Object.freeze(change);
  }
  // Preserve adapter preparation, history, update listeners and reentrant
  // dispatch order. A compact commit never removes fields or changes schema.
  publishScalar(change: ChangeSet, result: Updates, actions: readonly Action[], effective: boolean) {
    this.emit(() => {
      this.lifecycle.prepare(
        effective ? change : undefined,
        false,
        false,
        () => {
          if (effective)
            this.lifecycle.notify(
              (o) => o.onBeforeEmit?.(change, undefined, undefined, true, { moveDelta: undefined }),
              result,
            );
          if (this.#updates.size)
            this.#update({ fields: result, imported: false, schemaChanged: false, effective, actions });
        },
        emptyPaths,
      );
      if (effective) this.#committed(change);
    });
  }
  #update(event: Commit) {
    const updateListeners = [...this.#updates];
    for (const listener of updateListeners) this.deliver(() => listener(event));
  }
  #committed(change: ChangeSet) {
    this.plugins.committed(change);
    if (!this.#observers.size) return;
    const currentObservers = [...this.#observers];
    for (const observer of currentObservers)
      if (this.#owner.isCompiled()) this.deliver(() => observer(change), 'ChangeSet listener error:');
  }
  publish({ change, result, frame, actions, imported, schemaChanged, silent }: Publication) {
    const effective = !!changed(change);
    const declarations: string[] = [];
    for (const cmd of actions) if (cmd.type === 'PATCH_METADATA') declarations.push(cmd.path);
    for (const path of result.metadataChangedPaths ?? []) declarations.push(path);
    this.emit(() => {
      this.lifecycle.prepare(
        effective && !silent ? change : undefined,
        schemaChanged,
        false,
        () => {
          if (effective || schemaChanged || imported) {
            for (const path of result.removedFields ?? []) this.lifecycle.notify((o) => o.onFieldRemoved?.(path));
            if (imported) this.lifecycle.notify((o) => o.onAfterImportCommit?.());
            if (effective && !silent)
              this.lifecycle.notify(
                (o) =>
                  o.onBeforeEmit?.(
                    change,
                    undefined,
                    undefined,
                    !schemaChanged &&
                      !result.presenceChangedPaths?.length &&
                      !imported &&
                      (!result.orderChangedPaths?.length || !!frame?.moveDelta),
                    { moveDelta: frame?.moveDelta },
                  ),
                result,
              );
            else this.lifecycle.notify((o) => o.onAfterSilentCommit?.(change, undefined, undefined, schemaChanged));
          }
          if (
            this.#updates.size &&
            (effective || schemaChanged || imported || actions.length || result.writtenPaths?.length)
          ) {
            this.#update({
              fields: result,
              imported,
              schemaChanged,
              effective: !!effective && !silent,
              actions,
              pendingEffects: !!frame?.effects.length,
            });
          }
          if (frame) for (const effect of frame.effects) this.deliver(effect.commit);
          this.lifecycle.notify((o) => o.onAfterCommitEffects?.());
        },
        imported ? 'all' : declarations,
      );
      if (this.trace && (frame || imported)) this.#emitTrace(change, result, frame ?? new Frame(change));
      if (effective && !silent) this.#committed(change);
    });
  }
  emit(run: () => void, commit = true) {
    const previous = this.#duringCommit;
    this.#duringCommit ||= commit;
    this.#publicationDepth++;
    try {
      run();
    } finally {
      this.#duringCommit = previous;
      if (--this.#publicationDepth === 0) this.#drainQueue();
    }
  }

  #drainQueue() {
    this.#queue.drain(
      (action) => this.#owner.dispatch(action),
      (action, error) => {
        if (this.#onQueuedError) this.deliver(() => this.#onQueuedError!(action, error));
        else this.logError('Queued dispatch failed', error);
      },
    );
  }

  #emitTrace(change: ChangeSet, result: Updates, frame: Frame) {
    const evaluatedPaths = result.evaluatedPaths ?? [];
    const triggered = new Set(frame.commands.map((command) => command.path));
    const evaluated = new Set(evaluatedPaths);
    const appended = frame.commands
      .filter((command) => command.type === 'APPEND_ITEM')
      .map((command) => command.path + '[');
    for (const path of Object.keys(result.values)) {
      if (!evaluated.has(path) && appended.some((prefix) => path.startsWith(prefix))) triggered.add(path);
    }
    const triggeredPaths = [...triggered];
    const visibilityErrors =
      result.traceVisibilityErrors ??
      Object.values(result.visibilityErrorChanges ?? {}).filter((e): e is Diagnostic => !!e);
    const event = immutable({
      transactionId: change.transactionId,
      triggeredPaths,
      evaluatedPaths,
      executionPlan: evaluatedPaths,
      skippedNoOpCount: result.skippedNoOpCount ?? 0,
      durationMs: Math.max(0, performance.now() - frame.started),
      ...(visibilityErrors.length ? { visibilityErrors } : {}),
    });
    this.deliver(() => this.trace!(event), 'Evaluation trace listener error:');
  }

  clear() {
    this.#queue.clear();
    this.plugins.destroy();
    this.#observers.clear();
    this.#updates.clear();
    this.#compiles.clear();
    this.#rollback.clear();
  }
}
