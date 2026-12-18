import {
  Signal,
  WritableSignal,
  computed,
  isWritableSignal,
  linkedSignal,
  signal,
  untracked,
} from '@angular/core';
import { ErrorCode, WtProtocolError } from '@welltaut/core';
import type {
  ChangeSet,
  WtEngine,
  WtValidation,
  EngineOptions,
  FieldSlice,
  ValidationResult,
  CollectionRowEntry,
} from '@welltaut/core';
import {
  getAdapterSnapshot,
  subscribeAdapter,
  type AdapterEvent,
  type AdapterSnapshot,
} from '@welltaut/core/adapter';
import { Observable, Subject } from 'rxjs';

interface FieldSignals {
  readonly revision: WritableSignal<number>;
  readonly reset: WritableSignal<number>;
}

export type WtCollectionOrder = 'numeric' | 'presentation';

export interface WtCollectionRow {
  readonly key: string;
  readonly index: number;
  readonly position: number;
  readonly path: string;
}

interface RowSignals {
  readonly revision: WritableSignal<number>;
  numeric?: Signal<readonly string[]>;
  presentation?: Signal<readonly string[]>;
  numericRows?: Signal<readonly WtCollectionRow[]>;
  presentationRows?: Signal<readonly WtCollectionRow[]>;
}

export const EMPTY_STATE: Readonly<Record<string, unknown>> = Object.freeze({});
const EMPTY_RESULTS: readonly ValidationResult[] = Object.freeze([]);
const fields = Symbol.for('welltaut.adapter.fields.v1');
const increment = (n: number) => n + 1;

// Replay the current signal once to each new subscriber. Materialize a whole
// snapshot only for a reader, even when many observers share the same source.
function current<T>(subject: Subject<T>, read: Signal<T>): Observable<T> {
  return new Observable((subscriber) => {
    const subscription = subject.subscribe(subscriber);
    if (!subscriber.closed) subscriber.next(untracked(read));
    return subscription;
  });
}

function readPresentationRows(
  engine: WtEngine | null,
  path: string,
): readonly CollectionRowEntry[] | undefined {
  if (!engine?.isCompiled()) return undefined;
  try {
    return engine.getPresentationRows(path);
  } catch (error) {
    if (
      error instanceof WtProtocolError &&
      error.code === ErrorCode.InvalidCommand &&
      error.details?.reason === 'collection'
    )
      return undefined;
    throw error;
  }
}

export class EngineSignals {
  private readonly stateSubject = new Subject<Readonly<Record<string, unknown>>>();
  private readonly validationSubject = new Subject<readonly ValidationResult[]>();
  private readonly changeSubject = new Subject<ChangeSet>();
  private readonly stateListeners = new Set<() => void>();
  private readonly compileListeners = new Set<() => void>();
  private readonly stateVersion = signal(0);
  private readonly generation = signal(0);
  readonly validationStatusVersion = signal(0);
  readonly version = signal(0);

  readonly state = linkedSignal(() => {
    this.stateVersion();
    return this.getEngine()?.getBlackboard().snapshot() ?? EMPTY_STATE;
  });
  private readonly snapshot = signal<AdapterSnapshot | undefined>(undefined);
  readonly validations = this.committed(
    linkedSignal(() => {
      this.validationStatusVersion();
      return this.getValidation()?.getValidationResults() ?? EMPTY_RESULTS;
    }),
  );

  readonly state$ = current(this.stateSubject, this.state);
  readonly changes$ = this.changeSubject.asObservable();
  readonly validations$ = current(this.validationSubject, this.validations);

  private readonly rows = new Map<string, RowSignals>();
  private readonly emptyFieldSlices = new Map<string, FieldSlice>();
  private readonly selectors = new Map<string, FieldSignals>();

  constructor(
    private readonly getEngine: () => WtEngine | null,
    private readonly getValidation: () => WtValidation | null,
    private readonly logger: () => EngineOptions['logger'],
  ) {}

  attach(engine: WtEngine, validation: WtValidation) {
    const stop = subscribeAdapter(
      engine,
      (event) => {
        if (this.getEngine() === engine) this.publish(event, untracked(this.snapshot));
      },
      validation,
    );
    return {
      stop,
      activate: () => {
        this.publish({ snapshot: getAdapterSnapshot(engine, validation), compiled: true });
      },
    };
  }

  private publish(event: AdapterEvent, previous?: AdapterSnapshot): void {
    const { snapshot, draftChange, changeSet, compiled } = event;
    this.snapshot.set(snapshot);
    const state = snapshot.state !== previous?.state;
    const version = snapshot.version !== previous?.version;
    const status = snapshot.validation !== previous?.validation;
    // Install every signal before the first synchronous RxJS or service callback.
    if (compiled) {
      this.selectors.clear();
      this.rows.clear();
      this.generation.update(increment);
    } else {
      const affected = Reflect.get(event, fields) as readonly string[] | undefined;
      for (const path of affected ?? this.selectors.keys())
        this.selectors.get(path)?.revision.update(increment);
      if (draftChange?.kind === 'reset') {
        for (const path of draftChange.paths ?? this.selectors.keys())
          this.selectors.get(path)?.reset.update(increment);
        for (const path of draftChange.removedPaths ?? []) this.selectors.delete(path);
      }
      for (const path of changeSet?.orderChangedPaths ?? [])
        this.rows.get(path)?.revision.update(increment);
    }
    if (state) this.stateVersion.update(increment);
    if (version) this.version.update(increment);
    if (status) this.validationStatusVersion.update(increment);
    if (compiled) this.notifyListeners(this.compileListeners, 'Compile listener error:');
    if (changeSet) this.changeSubject.next(changeSet);
    if (status && this.validationSubject.observed)
      this.validationSubject.next(untracked(this.validations));
    if (state && this.stateSubject.observed) this.stateSubject.next(untracked(this.state));
    if (version) this.notifyListeners(this.stateListeners, 'State listener error:');
  }

  // Angular caches both values and errors produced inside a computation. Guard
  // the call before entering it so a discarded frame can leave neither behind.
  committed<S extends Signal<unknown>>(
    source: S,
    key?: () => unknown,
    equal: (a: unknown, b: unknown) => boolean = Object.is,
  ): S {
    let at: AdapterSnapshot | undefined;
    let lastKey: unknown;
    let value: unknown;
    const guarded = Object.assign(() => {
      const currentKey = key?.();
      if (this.getEngine()?.isInTransaction()) {
        if (at && at === this.snapshot() && (!key || equal(lastKey, currentKey))) return value;
        throw new WtProtocolError(
          ErrorCode.TransactionAlreadyActive,
          'Read this signal in committed state before the batch or preview.',
        );
      }
      value = source();
      lastKey = currentKey;
      at = untracked(this.snapshot);
      return value;
    }, source);
    if (isWritableSignal(source) && isWritableSignal(guarded)) {
      const baseSet = source.set.bind(source);
      const baseUpdate = source.update.bind(source);
      guarded.set = (next) => {
        baseSet(next);
        value = next;
        at = untracked(this.snapshot);
      };
      guarded.update = (updater) => {
        let updated: unknown;
        baseUpdate((prev) => (updated = updater(prev)));
        value = updated;
        at = untracked(this.snapshot);
      };
      const readonly = Object.assign(() => guarded(), guarded.asReadonly());
      guarded.asReadonly = () => readonly;
    }
    return guarded;
  }

  collectionRowKeys(path: string, order: WtCollectionOrder): Signal<readonly string[]> {
    const cached = this.rowSignals(path);
    let source: readonly CollectionRowEntry[] | undefined;
    let keys: readonly string[] = Object.freeze([]);
    return (cached[order] ??= this.committed(
      computed(() => {
        this.generation();
        this.rowSignals(path).revision();
        const engine = this.getEngine();
        const rows =
          order === 'presentation'
            ? readPresentationRows(engine, path)
            : engine?.getCollectionRows(path);
        if (source !== rows) {
          source = rows;
          keys = Object.freeze(rows?.map((row) => row.key) ?? []);
        }
        return keys;
      }),
    ));
  }

  collectionRows(path: string, order: WtCollectionOrder): Signal<readonly WtCollectionRow[]> {
    const cached = this.rowSignals(path);
    const slot = order === 'presentation' ? 'presentationRows' : 'numericRows';
    let sourcePrimary: readonly CollectionRowEntry[] | undefined;
    let sourcePresentation: readonly CollectionRowEntry[] | undefined;
    let byKey = new Map<string, WtCollectionRow>();
    let projected: readonly WtCollectionRow[] = Object.freeze([]);
    return (cached[slot] ??= this.committed(
      computed(() => {
        this.generation();
        this.rowSignals(path).revision();
        const engine = this.getEngine();
        const presentation = readPresentationRows(engine, path);
        const primary = order === 'presentation' ? presentation : engine?.getCollectionRows(path);
        if (sourcePrimary === primary && sourcePresentation === presentation) {
          return projected;
        }
        sourcePrimary = primary;
        sourcePresentation = presentation;
        const positions = new Map<string, number>();
        if (presentation) {
          for (let pos = 0; pos < presentation.length; pos += 1) {
            const entry = presentation[pos];
            if (entry) positions.set(entry.key, pos);
          }
        }
        const nextByKey = new Map<string, WtCollectionRow>();
        const nextRows: WtCollectionRow[] = [];
        if (primary) {
          for (let idx = 0; idx < primary.length; idx += 1) {
            const entry = primary[idx];
            if (!entry) continue;
            const position = order === 'presentation' ? idx : (positions.get(entry.key) ?? idx);
            const rowPath = `${path}[${entry.index}]`;
            const prev = byKey.get(entry.key);
            const descriptor =
              prev &&
              prev.index === entry.index &&
              prev.position === position &&
              prev.path === rowPath
                ? prev
                : Object.freeze({
                    key: entry.key,
                    index: entry.index,
                    position,
                    path: rowPath,
                  });
            nextByKey.set(entry.key, descriptor);
            nextRows.push(descriptor);
          }
        }
        byKey = nextByKey;
        projected = Object.freeze(nextRows);
        return projected;
      }),
    ));
  }

  private rowSignals(path: string): RowSignals {
    let rows = this.rows.get(path);
    if (!rows) {
      rows = { revision: signal(0) };
      this.rows.set(path, rows);
    }
    return rows;
  }

  field(path: string): FieldSignals {
    this.generation();
    let field = this.selectors.get(path);
    if (!field) {
      field = { revision: signal(0), reset: signal(0) };
      this.selectors.set(path, field);
    }
    return field;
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

  clear(): void {
    this.stateListeners.clear();
    this.compileListeners.clear();
    this.rows.clear();
    this.emptyFieldSlices.clear();
    this.selectors.clear();
  }

  complete(): void {
    this.version.update(increment);
    this.stateVersion.update(increment);
    this.validationStatusVersion.update(increment);
    this.generation.update(increment);
    this.stateSubject.complete();
    this.validationSubject.complete();
    this.changeSubject.complete();
  }
}
