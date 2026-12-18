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
  private destroyed = false;
  private migrating = false;

  // Core prepares the checkpoint before the adapter event. Read it on that
  // revision, including from inside changes$. Manual history edits have no engine event.
  private readonly historyRevision = signal(0);
  private readonly historyState = computed(() => {
    this.engineService.version();
    this.historyRevision();
    return this.engine === this.engineService.getEngine() ? this.history?.getSnapshot() : undefined;
  });

  readonly canUndo = computed(() => this.historyState()?.canUndo ?? false);
  readonly canRedo = computed(() => this.historyState()?.canRedo ?? false);
  readonly depth = computed<{ undo: number; redo: number }>(
    () => this.historyState()?.depth ?? { undo: 0, redo: 0 },
  );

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
      if (!this.migrating) this.ensure();
    });
    this.destroyRef?.onDestroy(() => this.ngOnDestroy());
  }

  attach(): void {
    this.ensure();
  }

  undo(): boolean {
    return this.ensure()?.undo() ?? false;
  }

  redo(): boolean {
    return this.ensure()?.redo() ?? false;
  }

  clear(): void {
    this.ensure()?.clear();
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
    this.historyRevision.update((v) => v + 1);
  }
}

/** Provider for a form-scoped `WtHistoryService` bound to the host's `WtEngineService`. */
export function provideWtHistory(): Provider {
  return {
    provide: WtHistoryService,
    useFactory: () => new WtHistoryService(),
  };
}
