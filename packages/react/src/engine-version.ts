import {
  ErrorCode,
  WtProtocolError,
  type ChangeSet,
  type CollectionRowEntry,
  type WtEngine,
  type WtValidation,
  type EngineValue,
  type FieldSlice,
  type ValidationResult,
} from '@welltaut/core';
import {
  getAdapterSnapshot,
  subscribeAdapter,
  type AdapterSnapshot,
  subscribeToEditReset,
  type FieldDraftChange,
} from '@welltaut/core/adapter';

export interface EngineStoreSnapshot {
  readonly version: number;
  readonly changeSet: ChangeSet | null;
}

export interface WtCollectionRow {
  readonly key: string;
  readonly index: number;
  readonly path: string;
}

const EMPTY_STORE_SNAPSHOT: EngineStoreSnapshot = Object.freeze({
  version: 0,
  changeSet: null,
});
const EMPTY_VALIDATIONS: readonly ValidationResult[] = Object.freeze([]);
const EMPTY_COLLECTION_ROWS: readonly WtCollectionRow[] = Object.freeze([]);

interface StoreEntry {
  readonly clocks: AdapterSnapshot;
  readonly store: EngineStoreSnapshot;
  validations?: readonly ValidationResult[];
}

interface EngineStore {
  readonly validation: WtValidation;
  changeSet: ChangeSet | null;
  snapshot?: StoreEntry;
}

const stores = new WeakMap<WtEngine, EngineStore>();
const bareFieldSlices = new WeakMap<WtEngine, Map<string, FieldSlice>>();
const numericEditResets = new WeakMap<
  WtValidation,
  { allResetRevision: number; readonly byPath: Map<string, number> }
>();

type Subscriptions = Map<string, Map<() => void, number>>;
interface FieldSubscriptionHub {
  readonly byPath: Subscriptions;
  readonly collections: Subscriptions;
  readonly stop: () => void;
}
const fieldSubscriptionHubs = new WeakMap<WtEngine | WtValidation, FieldSubscriptionHub>();
const fields = Symbol.for('welltaut.adapter.fields.v1');

export function registerEngineValidation(engine: WtEngine, validation: WtValidation): void {
  const store: EngineStore = { validation, changeSet: null };
  stores.set(engine, store);
  // Lazy form getters and hidden editors can outlive all mounted fields.
  subscribeAdapter(
    engine,
    ({ changeSet, draftChange, compiled, snapshot }) => {
      if (changeSet || compiled || (draftChange?.kind === 'reset' && draftChange.schemaOnly))
        store.changeSet = changeSet ?? null;
      recordEditorReset(validation, draftChange, snapshot.draft);
    },
    validation,
  );
}

export function clearEngineChangeSet(engine: WtEngine): void {
  const store = stores.get(engine);
  if (!store) return;
  store.changeSet = null;
  delete store.snapshot;
}

function recordEditorReset(validation: WtValidation, change: FieldDraftChange | undefined, revision: number): void {
  const resets = numericEditResets.get(validation);
  if (!resets || change?.kind !== 'reset') return;
  if (change.paths) {
    for (const path of change.paths) {
      if (resets.byPath.has(path)) resets.byPath.set(path, revision);
    }
  } else {
    resets.allResetRevision = revision;
    resets.byPath.clear();
  }
  for (const path of change.removedPaths ?? []) resets.byPath.delete(path);
}

export function getNumericEditResetRevision(validation: WtValidation | undefined, path: string): number {
  const resets = validation && numericEditResets.get(validation);
  return Math.max(resets?.byPath.get(path) ?? 0, resets?.allResetRevision ?? 0);
}

export function trackNumericEditReset(validation: WtValidation | undefined, path: string): number {
  if (!validation) return 0;
  let resets = numericEditResets.get(validation);
  if (!resets) {
    resets = { allResetRevision: 0, byPath: new Map() };
    numericEditResets.set(validation, resets);
    if (getRegisteredValidation(validation.engine) !== validation) {
      subscribeAdapter(
        validation.engine,
        ({ draftChange, snapshot }) => recordEditorReset(validation, draftChange, snapshot.draft),
        validation,
      );
    }
  }
  const revision = getNumericEditResetRevision(validation, path);
  resets.byPath.set(path, revision);
  return revision;
}

export function subscribeNumericEditReset(validation: WtValidation, path: string, listener: () => void): () => void {
  trackNumericEditReset(validation, path);
  return subscribeToEditReset(validation, path, listener);
}

export function getRegisteredValidation(engine: WtEngine): WtValidation | undefined {
  return stores.get(engine)?.validation;
}

function bareValuesEqual(left: EngineValue | undefined, right: EngineValue | undefined): boolean {
  if (Object.is(left, right)) return true;
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  const seen = new WeakMap<EngineValue[], Set<EngineValue[]>>();
  const stack: [EngineValue[], EngineValue[]][] = [[left, right]];
  while (stack.length) {
    const pair = stack.pop();
    if (!pair) break;
    const [a, b] = pair;
    if (a === b) continue;
    if (a.length !== b.length) return false;
    let matches = seen.get(a);
    if (matches?.has(b)) continue;
    if (!matches) seen.set(a, (matches = new Set()));
    matches.add(b);
    for (let i = 0; i < a.length; i++) {
      if (Object.hasOwn(a, i) !== Object.hasOwn(b, i)) return false;
      const x = a[i];
      const y = b[i];
      if (Object.is(x, y)) continue;
      if (!Array.isArray(x) || !Array.isArray(y)) return false;
      stack.push([x, y]);
    }
  }
  return true;
}

export function getEngineFieldSlice(engine: WtEngine, path: string, validation?: WtValidation): FieldSlice {
  const activeValidation = validation ?? getRegisteredValidation(engine);
  if (activeValidation) {
    return activeValidation.getFieldSlice(path);
  }
  const compiled = engine.isCompiled();
  const node = engine.getBlackboard().get(path);
  const value = node?.kind === 'value' ? node.value : undefined;
  const visible = compiled ? engine.isFieldVisible(path) : true;
  const evaluationError = compiled
    ? (engine.getVisibilityError(path) ?? (visible && node?.kind === 'error' ? node.error : undefined))
    : undefined;
  let byPath = bareFieldSlices.get(engine);
  if (!byPath) {
    byPath = new Map();
    bareFieldSlices.set(engine, byPath);
  }
  const cached = byPath.get(path);
  if (
    cached &&
    cached.visible === visible &&
    ((!evaluationError && !cached.evaluationError) ||
      (evaluationError &&
        cached.evaluationError &&
        evaluationError.code === cached.evaluationError.code &&
        evaluationError.message === cached.evaluationError.message &&
        evaluationError.patternProblem === cached.evaluationError.patternProblem &&
        evaluationError.path === cached.evaluationError.path &&
        evaluationError.phase === cached.evaluationError.phase &&
        evaluationError.dependencyPath === cached.evaluationError.dependencyPath &&
        evaluationError.rowKey === cached.evaluationError.rowKey &&
        (evaluationError.dependencyChain === cached.evaluationError.dependencyChain ||
          (evaluationError.dependencyChain?.length === cached.evaluationError.dependencyChain?.length &&
            evaluationError.dependencyChain?.every(
              (value, index) => value === cached.evaluationError?.dependencyChain?.[index],
            ) === true)))) &&
    bareValuesEqual(cached.value, value)
  ) {
    return cached;
  }
  const slice: FieldSlice = Object.freeze({
    path,
    // The public blackboard already returns a detached, deeply frozen value.
    value,
    visible,
    validation: undefined,
    isValid: evaluationError === undefined,
    error: evaluationError?.message,
    ...(evaluationError
      ? {
          evaluationError: Object.freeze({
            ...evaluationError,
            ...(evaluationError.dependencyChain
              ? { dependencyChain: Object.freeze([...evaluationError.dependencyChain]) }
              : {}),
          }),
        }
      : {}),
  });
  if (!engine.isInTransaction()) byPath.set(path, slice);
  return slice;
}

/** Observe state and schema, including silent declarations on a bare engine. */
export function subscribeEngine(engine: WtEngine, onStoreChange: () => void): () => void {
  return subscribeAdapter(engine, () => onStoreChange());
}

export function getEngineSnapshot(engine: WtEngine): number {
  return getAdapterSnapshot(engine).version;
}

function notifyPaths(subscriptions: Subscriptions, paths: readonly string[] | undefined): void {
  for (const key of paths ?? Array.from(subscriptions.keys())) {
    const listeners = subscriptions.get(key);
    if (listeners) for (const listener of Array.from(listeners.keys())) listener();
  }
}

export function subscribeCollection(engine: WtEngine, path: string, listener: () => void): () => void {
  return subscribePath(engine, path, listener, getRegisteredValidation(engine), true);
}

/** One Core registration per source. Unrelated fields never enter the callback loop. */
export function subscribeEngineField(
  engine: WtEngine,
  path: string,
  onStoreChange: () => void,
  validation = getRegisteredValidation(engine),
): () => void {
  return subscribePath(engine, path, onStoreChange, validation, false);
}

function subscribePath(
  engine: WtEngine,
  path: string,
  onStoreChange: () => void,
  validation: WtValidation | undefined,
  collection: boolean,
): () => void {
  const owner = validation ?? engine;
  let hub = fieldSubscriptionHubs.get(owner);
  if (!hub) {
    const byPath: Subscriptions = new Map();
    const collections: Subscriptions = new Map();
    const stop = subscribeAdapter(
      engine,
      (event) => {
        if (event.compiled) bareFieldSlices.delete(engine);
        if (event.draftChange?.kind === 'reset' && event.draftChange.removedPaths?.length) {
          const slices = bareFieldSlices.get(engine);
          const numericRows = numeric.get(engine);
          const presentationRows = presentation.get(engine);
          for (const removed of event.draftChange.removedPaths) {
            slices?.delete(removed);
            numericRows?.delete(removed);
            presentationRows?.delete(removed);
          }
        }
        const affected = Reflect.get(event, fields) as readonly string[] | undefined;
        notifyPaths(byPath, affected);
        if (event.compiled || event.changeSet?.orderChangedPaths)
          notifyPaths(collections, event.changeSet?.orderChangedPaths);
      },
      validation,
    );
    hub = { byPath, collections, stop };
    fieldSubscriptionHubs.set(owner, hub);
  }
  const subscriptions = collection ? hub.collections : hub.byPath;
  const listeners = subscriptions.get(path) ?? new Map<() => void, number>();
  listeners.set(onStoreChange, (listeners.get(onStoreChange) ?? 0) + 1);
  subscriptions.set(path, listeners);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const remaining = (listeners.get(onStoreChange) ?? 0) - 1;
    if (remaining > 0) {
      listeners.set(onStoreChange, remaining);
      return;
    }
    listeners.delete(onStoreChange);
    if (!listeners.size) subscriptions.delete(path);
    if (!hub.byPath.size && !hub.collections.size) {
      hub.stop();
      fieldSubscriptionHubs.delete(owner);
    }
  };
}

function currentEntry(engine: WtEngine, owner: EngineStore): StoreEntry {
  const clocks = getAdapterSnapshot(engine, owner.validation);
  if (owner.snapshot?.clocks === clocks) return owner.snapshot;
  const store = Object.freeze({ version: clocks.version, changeSet: owner.changeSet });
  return (owner.snapshot = { clocks, store });
}

export function getEngineStoreSnapshot(engine: WtEngine): EngineStoreSnapshot {
  const owner = stores.get(engine);
  return owner ? currentEntry(engine, owner).store : EMPTY_STORE_SNAPSHOT;
}

const HAS_IMPURE_VALIDATIONS = Symbol.for('welltaut.validation.hasImpure.v1');

function hasImpureValidations(validation: WtValidation): boolean {
  const probe = Reflect.get(validation, HAS_IMPURE_VALIDATIONS) as (() => boolean) | undefined;
  return typeof probe === 'function' && probe();
}

const lifecycleValidations = new WeakMap<
  WtEngine,
  {
    readonly validation: WtValidation;
    readonly clocks: AdapterSnapshot;
    readonly validations: readonly ValidationResult[];
  }
>();

// Keep live reads on the current owner. A retained React snapshot has no lazy getters.
export function getCurrentValidations(
  engine: WtEngine,
  fallbackValidation?: WtValidation,
): readonly ValidationResult[] {
  const owner = stores.get(engine);
  if (owner) {
    const entry = currentEntry(engine, owner);
    const inTx = engine.isInTransaction();
    const impure = !inTx && hasImpureValidations(owner.validation);
    if (!impure && entry.validations) return entry.validations;
    if (!impure) {
      const preSubscribed = lifecycleValidations.get(engine);
      if (preSubscribed && preSubscribed.validation === owner.validation && preSubscribed.clocks === entry.clocks) {
        entry.validations = preSubscribed.validations;
        return preSubscribed.validations;
      }
    }
    if (inTx) {
      throw new WtProtocolError(
        ErrorCode.TransactionAlreadyActive,
        'Read validations in committed state before the batch or preview.',
      );
    }
    const results = owner.validation.getValidationResults();
    entry.validations = results;
    return results;
  }
  if (!fallbackValidation) return EMPTY_VALIDATIONS;
  const clocks = getAdapterSnapshot(engine, fallbackValidation);
  const inTx = engine.isInTransaction();
  const impure = !inTx && hasImpureValidations(fallbackValidation);
  if (!impure) {
    const cached = lifecycleValidations.get(engine);
    if (cached && cached.validation === fallbackValidation && cached.clocks === clocks) return cached.validations;
  }
  if (inTx) {
    throw new WtProtocolError(
      ErrorCode.TransactionAlreadyActive,
      'Read validations in committed state before the batch or preview.',
    );
  }
  const results = Object.freeze(fallbackValidation.getValidationResults());
  lifecycleValidations.set(engine, { validation: fallbackValidation, clocks, validations: results });
  return results;
}

export function getLastEngineChangeSet(engine: WtEngine): ChangeSet | null {
  return stores.get(engine)?.changeSet ?? null;
}

type Rows = {
  readonly source: readonly CollectionRowEntry[];
  readonly rows: readonly WtCollectionRow[];
};
const numeric = new WeakMap<WtEngine, Map<string, Rows>>();
const presentation = new WeakMap<WtEngine, Map<string, Rows>>();

/**
 * Returns a referentially stable frozen snapshot of collection rows for useSyncExternalStore. Unrelated field edits
 * leave the core row array reference unchanged, producing zero extra renders.
 */
export function getCachedCollectionRows(
  engine: WtEngine,
  collectionPath: string,
  order: 'numeric' | 'presentation' = 'numeric',
): readonly WtCollectionRow[] {
  const ordered = order === 'presentation';
  const collectionRowSnapshots = ordered ? presentation : numeric;
  let coreRows: readonly CollectionRowEntry[];
  if (ordered) {
    if (!engine.isCompiled()) return EMPTY_COLLECTION_ROWS;
    try {
      coreRows = engine.getPresentationRows(collectionPath);
    } catch (error) {
      if (
        error instanceof WtProtocolError &&
        error.code === ErrorCode.InvalidCommand &&
        error.details?.reason === 'collection'
      )
        return EMPTY_COLLECTION_ROWS;
      throw error;
    }
  } else {
    coreRows = engine.getCollectionRows(collectionPath);
  }
  let byPath = collectionRowSnapshots.get(engine);
  if (!byPath) {
    byPath = new Map();
    collectionRowSnapshots.set(engine, byPath);
  }
  const cached = byPath.get(collectionPath);
  if (cached && cached.source === coreRows) {
    return cached.rows;
  }
  const rows: readonly WtCollectionRow[] = Object.freeze(
    coreRows.map((row) =>
      Object.freeze({
        key: row.key,
        index: row.index,
        path: `${collectionPath}[${row.index}]`,
      }),
    ),
  );
  if (!engine.isInTransaction()) byPath.set(collectionPath, { source: coreRows, rows });
  return rows;
}
