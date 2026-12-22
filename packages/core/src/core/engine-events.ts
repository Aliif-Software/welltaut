import { ErrorCode } from '../constants';
import { AdapterPublisher } from './adapter-publication';
import { type CommitDetails, type EngineLifecycleObserver, safeLogError } from './engine-internal';
import { type EngineOptions } from './engine-options';
import { WtProtocolError } from './errors';
import { WtSchema, ActionCommand, ChangeSet, WtPlugin, WtPluginInput, ReadonlyEngineView, EngineLogger } from './model';

function snapshotCommand(command: ActionCommand): ActionCommand {
  if (!command || typeof command !== 'object') return command;
  const copies = new WeakMap<object, object>();
  const allocate = (source: object): object => {
    const cached = copies.get(source);
    if (cached) return cached;
    // structuredClone would turn invalid class instances into valid plain records.
    const result: object = Array.isArray(source) ? [] : Object.create(Object.getPrototypeOf(source));
    copies.set(source, result);
    return result;
  };
  const rootTarget = allocate(command);
  const stack: {
    readonly source: object;
    readonly target: object;
    readonly keys: (string | symbol)[];
    index: number;
  }[] = [{ source: command, target: rootTarget, keys: Reflect.ownKeys(command), index: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index >= frame.keys.length) {
      stack.pop();
      continue;
    }
    const key = frame.keys[frame.index++];
    if (key === undefined) continue;
    const entry = Object.getOwnPropertyDescriptor(frame.source, key);
    if (entry === undefined) continue;
    const raw: unknown = Reflect.get(frame.source, key);
    let copied: unknown = raw;
    if (raw && typeof raw === 'object') {
      if (
        ArrayBuffer.isView(raw) ||
        raw instanceof Date ||
        raw instanceof RegExp ||
        raw instanceof Map ||
        raw instanceof Set
      ) {
        copied = raw;
      } else {
        const existing = copies.get(raw);
        if (existing) {
          copied = existing;
        } else {
          const nextTarget = allocate(raw);
          copied = nextTarget;
          stack.push({ source: raw, target: nextTarget, keys: Reflect.ownKeys(raw), index: 0 });
        }
      }
    }
    Object.defineProperty(frame.target, key, {
      value: copied,
      enumerable: entry.enumerable === true,
      configurable: entry.configurable === true,
      writable: true,
    });
  }
  return rootTarget as ActionCommand;
}

export class EngineEvents {
  readonly adapters: AdapterPublisher;
  readonly listeners: Set<(cs: ChangeSet) => void> = new Set();
  private compileListeners: Set<() => void> = new Set();
  readonly lifecycleObservers: Set<EngineLifecycleObserver> = new Set();
  private plugins: WtPlugin[] = [];
  private readonlyView: ReadonlyEngineView | null = null;
  private duringCommit = false;
  private publicationDepth = 0;

  get emitting(): boolean {
    return this.duringCommit || this.adapters.guarded;
  }
  destroyGeneration = 0;
  private readonly queuedCommands: ActionCommand[] = [];
  private drainingQueue = false;
  private queuedDispatchCount = 0;
  onQueuedDispatchError: EngineOptions['onQueuedDispatchError'];
  private txDerivedCommandCount = 0;

  resetDerivations(): void {
    this.txDerivedCommandCount = 0;
  }

  constructor(
    public logger: EngineLogger,
    private readonly maxQueuedDispatchDepth: number,
    private readonly maxDerivationPasses: number,
    private readonly maxDerivedCommands: number,
    readonly createView: () => ReadonlyEngineView,
    private readonly getSchema: () => WtSchema,
    private readonly dispatch: (command: ActionCommand) => ChangeSet,
    inPreview: () => boolean,
  ) {
    this.adapters = new AdapterPublisher(
      inPreview,
      (notify) => this.publish(notify, false),
      (notify) => this.invoke(notify, 'Adapter listener error:'),
    );
  }

  get hasPlugins(): boolean {
    return this.plugins.length > 0;
  }

  enqueue(command: ActionCommand): void {
    if (this.queuedDispatchCount >= this.maxQueuedDispatchDepth) {
      throw new WtProtocolError(ErrorCode.ReentrantTransaction, ErrorCode.ReentrantTransaction);
    }
    // Reserve a slot while copying because a getter can dispatch another command.
    const generation = this.destroyGeneration;
    this.queuedDispatchCount += 1;
    try {
      const snapshot = snapshotCommand(command);
      if (generation === this.destroyGeneration) this.queuedCommands.push(snapshot);
    } catch (error) {
      if (generation === this.destroyGeneration) this.queuedDispatchCount -= 1;
      throw error;
    }
  }

  // Compile and standalone validation listeners retain their existing write permissions.
  // Commands queued by adapter listeners drain after the outermost notification finishes.
  publish(notify: () => void, commit = true): void {
    const previous = this.duringCommit;
    this.duringCommit ||= commit;
    this.publicationDepth++;
    try {
      notify();
    } finally {
      this.duringCommit = previous;
      if (--this.publicationDepth === 0) this.drainQueuedDispatches();
    }
  }

  rolledBack(): void {
    if (!this.lifecycleObservers.size) return;
    const generation = this.destroyGeneration;
    // Synchronous validator registrations survive rollback. Discard every owner's
    // staged work before publishing their results or draining queued edits.
    this.publish(() => {
      this.adapters.commit(undefined, false, false, () => {
        for (const observer of Array.from(this.lifecycleObservers)) {
          if (this.destroyGeneration !== generation) return;
          try {
            observer.onRollback?.();
          } catch (error) {
            safeLogError(this.logger, 'Lifecycle observer onRollback error:', error);
          }
        }
      });
    });
  }

  compiled(schema: WtSchema): void {
    const genAtStart = this.destroyGeneration;
    this.publish(() => {
      this.adapters.commit(undefined, true, true, () => {
        for (const observer of Array.from(this.lifecycleObservers)) {
          if (this.destroyGeneration !== genAtStart) return;
          try {
            observer.onCompile?.(schema);
          } catch (error) {
            safeLogError(this.logger, 'Lifecycle observer onCompile error:', error);
          }
        }
      });
      if (this.destroyGeneration !== genAtStart) return;
      this.notifyCompiledPlugins(0, genAtStart);
      for (const listener of Array.from(this.compileListeners)) {
        if (this.destroyGeneration !== genAtStart) return;
        try {
          listener();
        } catch (error) {
          safeLogError(this.logger, 'Compile listener error:', error);
        }
      }
    }, false);
  }

  notifyCompiledPlugins(first: number, genAtStart: number): void {
    for (const plugin of this.plugins.slice(first)) {
      if (this.destroyGeneration !== genAtStart) return;
      if (this.readonlyView && plugin.onCompile) {
        try {
          plugin.onCompile(this.getSchema(), this.readonlyView);
        } catch (error) {
          safeLogError(this.logger, 'Plugin onCompile error:', error);
        }
      }
    }
  }

  withPlugins(plugins: readonly WtPluginInput[], run: (first: number) => void): void {
    const pluginCount = this.plugins.length;
    try {
      for (const entry of plugins) {
        this.initializePlugin(typeof entry === 'function' ? entry() : entry);
      }
      run(pluginCount);
    } catch (error) {
      this.destroyPlugins(this.plugins.splice(pluginCount));
      throw error;
    }
  }

  assertNotEmitting(operation: string): void {
    if (this.emitting) {
      throw new WtProtocolError(
        ErrorCode.ReentrantTransaction,
        `Cannot call ${operation}() while commit listeners are emitting.`,
      );
    }
  }

  applyWithDerivations(command: ActionCommand, apply: (command: ActionCommand) => ActionCommand, depth = 0): void {
    command = apply(command);
    if (this.plugins.length === 0 || !this.readonlyView) return;
    const derivedCommands: ActionCommand[] = [];
    for (const plugin of this.plugins) {
      const derived = plugin.deriveCommands?.(command, this.readonlyView);
      for (const next of derived ?? []) {
        this.txDerivedCommandCount += 1;
        if (this.txDerivedCommandCount > this.maxDerivedCommands) {
          throw new WtProtocolError(
            ErrorCode.MaxDerivedCommandsExceeded,
            `Derived command limit (${this.maxDerivedCommands}) exceeded in transaction`,
          );
        }
        derivedCommands.push(next);
      }
    }
    if (derivedCommands.length === 0) return;
    if (depth >= this.maxDerivationPasses) {
      throw new WtProtocolError(ErrorCode.MaxDerivationPassesExceeded, ErrorCode.MaxDerivationPassesExceeded);
    }
    for (const next of derivedCommands) {
      this.applyWithDerivations(next, apply, depth + 1);
    }
  }

  subscribeToCompiles(listener: () => void): () => void {
    this.compileListeners.add(listener);
    return () => this.compileListeners.delete(listener);
  }

  initializePlugin(plugin: WtPlugin): void {
    const gen = this.destroyGeneration;
    this.readonlyView ??= this.createView();
    plugin.init(this.readonlyView);
    if (this.destroyGeneration !== gen) {
      this.destroyPlugins([plugin]);
      return;
    }
    this.plugins.push(plugin);
  }

  destroy(): void {
    this.destroyGeneration += 1;
    this.adapters.destroy();
    this.txDerivedCommandCount = 0;
    const observers = Array.from(this.lifecycleObservers);
    this.lifecycleObservers.clear();
    for (const observer of observers) {
      try {
        observer.onDestroy?.();
      } catch (error) {
        safeLogError(this.logger, 'Lifecycle observer onDestroy error:', error);
      }
    }
    const plugins = this.plugins;
    this.plugins = [];
    this.readonlyView = null;
    this.destroyPlugins(plugins);
    this.listeners.clear();
    this.compileListeners.clear();
    this.queuedCommands.length = 0;
    this.queuedDispatchCount = 0;
    this.drainingQueue = false;
  }

  private destroyPlugins(plugins: readonly WtPlugin[]): void {
    for (const plugin of plugins) {
      try {
        plugin.onDestroy();
      } catch (error) {
        safeLogError(this.logger, 'Plugin onDestroy error:', error);
      }
    }
  }

  prepareEmit(
    changeSet: ChangeSet,
    resetPaths?: ReadonlySet<string>,
    unchangedWrites?: ReadonlySet<string>,
    valueOnly?: boolean,
    details?: CommitDetails,
  ): void {
    const genAtStart = this.destroyGeneration;
    for (const observer of Array.from(this.lifecycleObservers)) {
      if (this.destroyGeneration !== genAtStart) return;
      try {
        observer.onBeforeEmit?.(changeSet, resetPaths, unchangedWrites, valueOnly, details);
      } catch (error) {
        safeLogError(this.logger, 'Lifecycle observer onBeforeEmit error:', error);
      }
    }
  }

  emit(changeSet: ChangeSet): void {
    const genAtStart = this.destroyGeneration;
    for (const plugin of Array.from(this.plugins)) {
      if (this.destroyGeneration !== genAtStart) return;
      const view = this.readonlyView;
      if (plugin.afterTransaction && view)
        this.invoke(() => plugin.afterTransaction?.(changeSet, view), 'Plugin afterTransaction error:');
    }
    for (const listener of Array.from(this.listeners)) {
      if (this.destroyGeneration !== genAtStart) return;
      this.invoke(() => listener(changeSet), 'ChangeSet listener error:');
    }
  }

  private invoke(notify: () => void, message: string): void {
    const generation = this.destroyGeneration;
    const queueLength = this.queuedCommands.length;
    const count = this.queuedDispatchCount;
    try {
      notify();
    } catch (error) {
      if (generation !== this.destroyGeneration) return;
      this.queuedCommands.length = queueLength;
      this.queuedDispatchCount = count;
      safeLogError(this.logger, message, error);
    }
  }

  private drainQueuedDispatches(): void {
    if (this.drainingQueue) return;
    const genAtStart = this.destroyGeneration;
    this.drainingQueue = true;
    try {
      while (this.destroyGeneration === genAtStart && this.queuedCommands.length > 0) {
        const command = this.queuedCommands.shift() as ActionCommand;
        try {
          this.dispatch(command);
        } catch (error) {
          if (!this.onQueuedDispatchError) {
            safeLogError(this.logger, 'Queued reentrant dispatch error:', error);
            continue;
          }
          try {
            this.onQueuedDispatchError(command, error);
          } catch (callbackError) {
            safeLogError(this.logger, 'Queued dispatch error callback failed:', callbackError);
          }
        }
      }
    } finally {
      this.drainingQueue = false;
      this.queuedDispatchCount = 0;
    }
  }
}
