import type {
  ASTNode,
  ParseResult,
  EvaluationResult,
  Diagnostic,
  Input,
  Fields,
  FieldLookup,
  Row,
  Schema,
  Snapshot,
} from './calculate.mjs';
import type { Action, ChangeSet, EngineOptions, ValueNode } from './engine-options.mjs';
import type { FieldDraftChange } from './validation.mjs';

export const internalHost = Symbol.for('welltaut.internalHost.v1');

export interface RowMove {
  collectionPath: string;
  rowKey: string;
  from: number;
  to: number;
}
export interface MoveDelta {
  moves: readonly RowMove[];
  before: ReadonlyMap<string, ValueNode | undefined>;
}

interface LifecycleObserver {
  readonly recordMoves?: boolean;
  onFieldRemoved?(path: string): void;
  onCompile?(schema: Schema): void;
  onBeforeEmit?(
    change: ChangeSet,
    resets?: ReadonlySet<string>,
    unchanged?: ReadonlySet<string>,
    valuesOnly?: boolean,
    details?: { moveDelta?: MoveDelta },
  ): void;
  onAfterSilentCommit?(
    change: ChangeSet,
    resets?: ReadonlySet<string>,
    unchanged?: ReadonlySet<string>,
    schemaChanged?: boolean,
  ): void;
  onAfterImportCommit?(): void;
  onAfterCommitEffects?(): void;
  onRollback?(): void;
  onDestroy?(): void;
}

export interface Notice {
  status: boolean;
  draft?: FieldDraftChange;
  draftUpdated?: boolean;
  paths?: Iterable<string>;
  notify(): void;
}

// Adapter clocks and listener lists belong to the host. The low-level client
// has no framework dependencies and can run directly in Node without bundling.
export interface Publisher {
  readonly guarded?: boolean;
  commit(
    change: ChangeSet | undefined,
    schema: boolean,
    compiled: boolean,
    prepare: () => void,
    declarations?: () => ReadonlySet<string> | 'all' | undefined,
  ): void;
  afterPreparation(fn: () => void): void;
  attach(owner: object): void;
  detach(owner: object): void;
  validation(owner: object, notice: Notice): void;
  assertWritable(owner?: object): void;
  destroy(): void;
}

export type PublisherFactory = (
  inPreview: () => boolean,
  publish: (run: () => void) => void,
  invoke: (run: () => void) => void,
) => Publisher;

export interface LifecycleQueries {
  parseExpression(source: string): ParseResult;
  evaluateFieldExpression(
    path: string,
    node: ASTNode,
    dependencies: readonly string[],
    value?: Input,
  ): EvaluationResult;
  getVisibilityError(path: string): Diagnostic | undefined;
  getVisibilityErrors(): ReadonlyMap<string, Diagnostic>;
  readonly validationIndex: { rows: { getRowKey(path: string, index: number): string | undefined } };
  lookupField(path: string): FieldLookup | undefined;
  getRawBlackboardNode(path: string): ValueNode | undefined;
  getCompileRevision(): number;
  getLogger(): EngineOptions['logger'];
  getReadonlySchema(): Schema;
  captureRuntimeSchema(): Schema;
  isInPreview(): boolean;
  replayHistoryCommands(commands: readonly Action[]): void;
  restoreHistoryCheckpoint(
    state: Snapshot,
    schema?: Schema,
    options?: { applyDefaults?: boolean; allowSchemaVersionMismatch?: boolean },
    sourceRows?: Record<string, Row[]>,
  ): ChangeSet;
}

export class Lifecycle {
  readonly #observers = new Set<LifecycleObserver>();
  #snapshot?: LifecycleObserver[];
  readonly adapters?: Publisher;
  readonly #deliver: (fn: () => void) => void;

  constructor(invoke: (fn: () => void) => void, publisher?: Publisher) {
    this.adapters = publisher;
    this.#deliver = invoke;
  }

  attachLifecycleObserver = (observer: LifecycleObserver) => {
    this.#observers.add(observer);
    this.#snapshot = undefined;
    return () => {
      this.#snapshot = undefined;
      return this.#observers.delete(observer);
    };
  };

  get recordMoves() {
    for (const observer of this.#observers) if (observer.recordMoves) return true;
    return false;
  }

  // History reads committed nodes synchronously during publication. Reuse
  // the reply for this notification only, including nested notifications.
  #committed?: Fields;
  #decimalPaths?: Set<string>;
  committedValue(path: string): ValueNode | undefined {
    const fields = this.#committed;
    if (!fields || !Object.hasOwn(fields.values, path)) return undefined;
    const decimal = fields.decimals.length && (this.#decimalPaths ??= new Set(fields.decimals)).has(path);
    const value = fields.values[path]!;
    return decimal ? { kind: 'value', value, decimal: true } : { kind: 'value', value };
  }

  notify(run: (observer: LifecycleObserver) => void, fields?: Fields) {
    if (!this.#observers.size) return;
    const previous = this.#committed;
    const decimals = this.#decimalPaths;
    this.#committed = fields;
    this.#decimalPaths = undefined;
    try {
      // A subscription change invalidates future deliveries. The current
      // pass keeps its original list even across a nested notification.
      const currentObservers = (this.#snapshot ??= [...this.#observers]);
      for (const observer of currentObservers) this.#deliver(() => run(observer));
    } finally {
      this.#committed = previous;
      this.#decimalPaths = decimals;
    }
  }

  prepare(change: ChangeSet | undefined, schema: boolean, compiled: boolean, fn: () => void, paths?: string[] | 'all') {
    if (this.adapters)
      this.adapters.commit(
        change,
        schema,
        compiled,
        fn,
        paths ? () => (paths === 'all' ? 'all' : new Set(paths)) : undefined,
      );
    else fn();
  }

  destroy() {
    this.notify((o) => o.onDestroy?.());
    this.#observers.clear();
    this.#snapshot = undefined;
    this.adapters?.destroy();
  }
}
