import { ErrorCode } from '../constants';
import { type CommitDetails, type EngineLifecycleObserver, safeLogError } from './engine-internal';
import { type EngineOptions } from './engine-options';
import { WtProtocolError } from './errors';
import {
  WtSchema,
  ActionCommand,
  ChangeSet,
  WtPlugin,
  WtPluginInput,
  ReadonlyEngineView,
  EngineLogger,
} from './model';

function snapshotCommand(command: ActionCommand): ActionCommand {
  const copies = new WeakMap<object, object>();
  function copy(value: unknown): unknown {
    if (value && typeof value === 'object') {
      const cached = copies.get(value);
      if (cached) return cached;
      // structuredClone would turn invalid class instances into valid plain records.
      const result: object = Array.isArray(value)
        ? []
        : Object.create(Object.getPrototypeOf(value));
      copies.set(value, result);
      for (const key of Reflect.ownKeys(value)) {
        const entry = Object.getOwnPropertyDescriptor(value, key);
        if (entry === undefined) continue;
        Object.defineProperty(result, key, {
          value: copy(Reflect.get(value, key)),
          enumerable: entry.enumerable === true,
          configurable: entry.configurable === true,
          writable: true,
        });
      }
      return result;
    }
    return value;
  }
  return copy(command) as ActionCommand;
}

export class EngineEvents {
  readonly listeners: Set<(cs: ChangeSet) => void> = new Set();
  private compileListeners: Set<() => void> = new Set();
  readonly lifecycleObservers: Set<EngineLifecycleObserver> = new Set();
  private plugins: WtPlugin[] = [];
  private readonlyView: ReadonlyEngineView | null = null;
  emitting = false;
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
    readonly logger: EngineLogger,
    private readonly maxQueuedDispatchDepth: number,
    private readonly maxDerivationPasses: number,
    private readonly maxDerivedCommands: number,
    readonly createView: () => ReadonlyEngineView,
    private readonly getSchema: () => WtSchema,
    private readonly dispatch: (command: ActionCommand) => ChangeSet,
  ) {}

  get hasPlugins(): boolean {
    return this.plugins.length > 0;
  }

  enqueue(command: ActionCommand): void {
    this.queuedDispatchCount += 1;
    if (this.queuedDispatchCount > this.maxQueuedDispatchDepth) {
      throw new WtProtocolError(ErrorCode.ReentrantTransaction, ErrorCode.ReentrantTransaction);
    }
    this.queuedCommands.push(snapshotCommand(command));
  }

  publish(notify: () => void): void {
    this.emitting = true;
    try {
      notify();
    } finally {
      this.emitting = false;
      this.drainQueuedDispatches();
    }
  }

  compiled(schema: WtSchema): void {
    const genAtStart = this.destroyGeneration;
    for (const observer of Array.from(this.lifecycleObservers)) {
      if (this.destroyGeneration !== genAtStart) return;
      try {
        observer.onCompile?.(schema);
      } catch (error) {
        safeLogError(this.logger, 'Lifecycle observer onCompile error:', error);
      }
    }

    this.notifyCompiledPlugins(0, genAtStart);
    for (const listener of Array.from(this.compileListeners)) {
      if (this.destroyGeneration !== genAtStart) return;
      try {
        listener();
      } catch (error) {
        safeLogError(this.logger, 'Compile listener error:', error);
      }
    }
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

  applyWithDerivations(
    command: ActionCommand,
    apply: (command: ActionCommand) => ActionCommand,
    depth = 0,
  ): void {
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
      throw new WtProtocolError(
        ErrorCode.MaxDerivationPassesExceeded,
        ErrorCode.MaxDerivationPassesExceeded,
      );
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
    this.readonlyView ??= this.createView();
    plugin.init(this.readonlyView);
    this.plugins.push(plugin);
  }

  destroy(): void {
    this.destroyGeneration += 1;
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

  emit(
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
    for (const plugin of Array.from(this.plugins)) {
      if (this.destroyGeneration !== genAtStart) return;
      if (!plugin.afterTransaction || !this.readonlyView) continue;
      const queueLenBefore = this.queuedCommands.length;
      const countBefore = this.queuedDispatchCount;
      try {
        plugin.afterTransaction(changeSet, this.readonlyView);
      } catch (error) {
        if (this.destroyGeneration !== genAtStart) return;
        this.queuedCommands.length = queueLenBefore;
        this.queuedDispatchCount = countBefore;
        safeLogError(this.logger, 'Plugin afterTransaction error:', error);
      }
    }
    for (const listener of Array.from(this.listeners)) {
      if (this.destroyGeneration !== genAtStart) return;
      const queueLenBefore = this.queuedCommands.length;
      const countBefore = this.queuedDispatchCount;
      try {
        listener(changeSet);
      } catch (error) {
        if (this.destroyGeneration !== genAtStart) return;
        this.queuedCommands.length = queueLenBefore;
        this.queuedDispatchCount = countBefore;
        safeLogError(this.logger, 'ChangeSet listener error:', error);
      }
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
