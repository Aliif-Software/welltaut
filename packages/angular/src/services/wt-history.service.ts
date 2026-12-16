import {
  DestroyRef,
  Injectable,
  OnDestroy,
  Optional,
  Provider,
  computed,
  signal,
} from '@angular/core';
import {
  EngineHistory,
  ErrorCode,
  WtProtocolError,
  type MigrationPolicy,
  type WtEngine,
} from '@welltaut/core';
import { migrateHistoryToEngine } from '@welltaut/core/adapter';

import { tryInjectOptional } from '../try-inject';
import { WtEngineService } from './wt-engine.service';

@Injectable()
export class WtHistoryService implements OnDestroy {
  private readonly destroyRef = tryInjectOptional(DestroyRef);
  private readonly engineService: WtEngineService;
  private history: EngineHistory | null = null;
  private engine: WtEngine | null = null;
  private unsub: (() => void) | null = null;
  private unsubCompile: (() => void) | null = null;
  private unsubState: (() => void) | null = null;
  private destroyed = false;
  private migrating = false;

  private readonly historyState = signal({
    canUndo: false,
    canRedo: false,
    depth: { undo: 0, redo: 0 },
  });

  readonly canUndo = computed(() => this.historyState().canUndo);
  readonly canRedo = computed(() => this.historyState().canRedo);
  readonly depth = computed(() => this.historyState().depth);

  /**
   * Accepts an explicit service so plain `new WtHistoryService(service)` works outside an Angular
   * injection context. With DI, the listeners are registered at construction time, so a history
   * created before `compile()` still attaches when the engine becomes available.
   */
  constructor(@Optional() explicitEngineService?: WtEngineService) {
    const engineService = explicitEngineService ?? tryInjectOptional(WtEngineService);
    if (!engineService) {
      throw new Error(
        'WtHistoryService requires a WtEngineService provider or an explicit instance.',
      );
    }
    this.engineService = engineService;

    if (this.engineService.isCompiled()) {
      this.ensure();
    }
    this.unsubCompile = this.engineService.onCompile(() => {
      if (this.migrating) return;
      this.ensure();
      this.refresh();
    });
    this.unsubState = this.engineService.onStateChange(() => {
      if (!this.migrating) this.refresh();
    });
    this.destroyRef?.onDestroy(() => this.ngOnDestroy());
  }

  attach(): void {
    this.ensure();
  }

  undo(): boolean {
    const history = this.ensure();
    if (!history) return false;
    const result = history.undo();
    this.refresh();
    return result;
  }

  redo(): boolean {
    const history = this.ensure();
    if (!history) return false;
    const result = history.redo();
    this.refresh();
    return result;
  }

  clear(): void {
    this.ensure()?.clear();
    this.refresh();
  }

  migrate(policy: MigrationPolicy, recompile?: () => void): void {
    const history = this.ensure();
    if (!history) {
      if (!this.destroyed) recompile?.();
      return;
    }
    if (!recompile) {
      history.migrate(policy);
      return;
    }
    this.migrating = true;
    try {
      migrateHistoryToEngine(history, policy, () => {
        recompile();
        const next = this.engineService.getEngine();
        if (!next || !next.isCompiled()) {
          throw new WtProtocolError(
            ErrorCode.EngineNotCompiled,
            'Migration requires a compiled engine.',
          );
        }
        this.engine = next;
        return next;
      });
    } finally {
      this.migrating = false;
      // The callback can throw after compile has already replaced the service's engine.
      if (!this.destroyed && this.engine !== this.engineService.getEngine()) {
        this.ensure();
      }
    }
  }

  ngOnDestroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unsub?.();
    this.unsub = null;
    this.unsubCompile?.();
    this.unsubCompile = null;
    this.unsubState?.();
    this.unsubState = null;
    this.history?.detach();
    this.history = null;
    this.engine = null;
  }

  private ensure(): EngineHistory | null {
    if (this.destroyed) return null;
    if (this.migrating) return this.history;
    const engine = this.engineService.getEngine();
    if (!engine) return null;
    if (this.engine !== engine) {
      this.unsub?.();
      this.history?.detach();
      this.history = new EngineHistory(engine);
      this.engine = engine;
      this.unsub = this.history.subscribe(() => this.refresh());
      this.refresh();
    }
    return this.history;
  }

  private refresh(): void {
    const snapshot = this.history?.getSnapshot();
    this.historyState.set({
      canUndo: snapshot?.canUndo ?? false,
      canRedo: snapshot?.canRedo ?? false,
      depth: snapshot?.depth ?? { undo: 0, redo: 0 },
    });
  }
}

/** Provider for a form-scoped `WtHistoryService` bound to the host's `WtEngineService`. */
export function provideWtHistory(): Provider {
  return {
    provide: WtHistoryService,
    useFactory: () => new WtHistoryService(),
  };
}
