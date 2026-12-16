import { Signal, WritableSignal, computed, signal } from '@angular/core';
import {
  ChangeSet,
  WtEngine,
  WtValidation,
  EngineOptions,
  FieldSlice,
  ValidationResult,
} from '@welltaut/core';
import { subscribeToDraftChanges, type FieldDraftChange } from '@welltaut/core/adapter';
import { BehaviorSubject, Subject } from 'rxjs';

interface DraftSignals {
  readonly textVersion: WritableSignal<number>;
  readonly resetVersion: WritableSignal<number>;
}

export const EMPTY_STATE: Readonly<Record<string, unknown>> = Object.freeze({});

export class EngineSignals {
  private readonly stateSubject = new BehaviorSubject<Readonly<Record<string, unknown>>>(
    EMPTY_STATE,
  );
  private readonly validationSubject = new BehaviorSubject<readonly ValidationResult[]>(
    Object.freeze([]),
  );
  private readonly changeSubject = new Subject<ChangeSet>();
  private readonly stateListeners = new Set<() => void>();
  private readonly compileListeners = new Set<() => void>();
  readonly validationStatusVersion = signal(0);

  /** Signal of the current engine blackboard snapshot */
  public readonly state = signal<Readonly<Record<string, unknown>>>(EMPTY_STATE);

  /** Signal of the current validation results */
  public readonly validations = signal<readonly ValidationResult[]>(Object.freeze([]));

  /** Monotonically increasing signal version bumped on every state update */
  public readonly version = signal(0);

  /** Observable of the current form state */
  public readonly state$ = this.stateSubject.asObservable();

  /** Observable of change sets from the engine */
  public readonly changes$ = this.changeSubject.asObservable();

  /** Observable of validation results after each mutation */
  public readonly validations$ = this.validationSubject.asObservable();

  private readonly rowKeySignals = new Map<string, Signal<readonly string[]>>();
  private readonly emptyFieldSlices = new Map<string, FieldSlice>();
  private readonly draftSignals = new Map<string, DraftSignals>();

  constructor(
    private readonly getEngine: () => WtEngine | null,
    private readonly getState: () => Readonly<Record<string, unknown>>,
    private readonly logger: () => EngineOptions['logger'],
  ) {}

  clearSelectors(): void {
    this.draftSignals.clear();
    this.rowKeySignals.clear();
  }

  attach(candidateEngine: WtEngine, candidateValidation: WtValidation): () => void {
    candidateEngine.subscribe((changeSet: ChangeSet) => {
      this.changeSubject.next(changeSet);
      this.updateState();
    });

    const unsubResults = candidateValidation.subscribeToValidations((results) => {
      this.validations.set(results);
      this.validationSubject.next(results);
    });
    const unsubStatus = candidateValidation.subscribeToValidationStatus(() => {
      this.validationStatusVersion.update((version) => version + 1);
    });
    const unsubDrafts = subscribeToDraftChanges(candidateValidation, (change) =>
      this.publishDraftChange(change),
    );
    return () => {
      unsubResults();
      unsubStatus();
      unsubDrafts();
    };
  }

  public collectionRowKeys(collectionPath: string): Signal<readonly string[]> {
    let cached = this.rowKeySignals.get(collectionPath);
    if (!cached) {
      cached = computed(
        () => {
          this.version();
          return (this.getEngine()?.getCollectionRows(collectionPath) ?? []).map((row) => row.key);
        },
        {
          equal: (a, b) => a.length === b.length && a.every((key, idx) => key === b[idx]),
        },
      );
      this.rowKeySignals.set(collectionPath, cached);
    }
    return cached;
  }

  /** Register a lightweight state-change callback and return its unsubscribe function. */
  public onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Register a listener fired after each completed compile. */
  public onCompile(listener: () => void): () => void {
    this.compileListeners.add(listener);
    return () => this.compileListeners.delete(listener);
  }

  getDraftSignals(path: string): DraftSignals {
    let events = this.draftSignals.get(path);
    if (!events) {
      events = { textVersion: signal(0), resetVersion: signal(0) };
      this.draftSignals.set(path, events);
    }
    return events;
  }

  private publishDraftChange(change: FieldDraftChange): void {
    if (change.kind === 'edit') {
      this.draftSignals.get(change.path)?.textVersion.update((version) => version + 1);
      return;
    }
    for (const path of change.paths ?? Array.from(this.draftSignals.keys())) {
      const events = this.draftSignals.get(path);
      if (!events) continue;
      events.textVersion.update((version) => version + 1);
      events.resetVersion.update((version) => version + 1);
    }
    for (const path of change.removedPaths ?? []) this.draftSignals.delete(path);
    if (change.schemaOnly) {
      this.version.update((version) => version + 1);
      this.notifyListeners(this.stateListeners, 'State listener error:');
    }
  }

  getEmptyFieldSlice(path: string): FieldSlice {
    let slice = this.emptyFieldSlices.get(path);
    if (!slice) {
      slice = Object.freeze({
        path,
        value: undefined,
        visible: true,
        validation: undefined,
        isValid: true,
        error: undefined,
      });
      this.emptyFieldSlices.set(path, slice);
    }
    return slice;
  }

  private notifyListeners(listeners: ReadonlySet<() => void>, label: string): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch (error) {
        try {
          (this.logger() ?? console).error?.(label, error);
        } catch {
          // Never allow a throwing logger to abort remaining compile or state listeners.
        }
      }
    }
  }

  publishCompiledState(validation: WtValidation): void {
    const nextValidations = validation.getValidationResults();
    const nextSnapshot = this.getState();
    this.validations.set(nextValidations);
    this.state.set(nextSnapshot);
    this.version.update((v) => v + 1);
    this.notifyListeners(this.compileListeners, 'Compile listener error:');
    this.validationSubject.next(nextValidations);
    this.stateSubject.next(nextSnapshot);
    this.notifyListeners(this.stateListeners, 'State listener error:');
  }

  private updateState(): void {
    const nextSnapshot = this.getState();
    this.state.set(nextSnapshot);
    this.version.update((v) => v + 1);
    this.stateSubject.next(nextSnapshot);
    this.notifyListeners(this.stateListeners, 'State listener error:');
  }

  clear(): void {
    this.stateListeners.clear();
    this.compileListeners.clear();
    this.rowKeySignals.clear();
    this.emptyFieldSlices.clear();
    this.draftSignals.clear();
  }

  complete(): void {
    this.version.update((version) => version + 1);
    this.validationStatusVersion.update((version) => version + 1);
    this.stateSubject.complete();
    this.validationSubject.complete();
    this.changeSubject.complete();
  }
}
