import type {
  ChangeSet,
  CollectionRowEntry,
  WtEngine,
  WtValidation,
  EngineValue,
  FieldSlice,
  ValidationResult,
} from '@welltaut/core';
import {
  subscribeToDraftChanges,
  subscribeToEditReset,
  type FieldDraftChange,
} from '@welltaut/core/adapter';

export interface EngineStoreSnapshot {
  readonly version: number;
  readonly changeSet: ChangeSet | null;
  readonly validations: readonly ValidationResult[];
}

export interface WtCollectionRow {
  readonly key: string;
  readonly index: number;
  readonly path: string;
}

const EMPTY_STORE_SNAPSHOT: EngineStoreSnapshot = Object.freeze({
  version: 0,
  changeSet: null,
  validations: Object.freeze([]),
});

const engineVersions = new WeakMap<WtEngine, number>();
const lastSchemaRevisions = new WeakMap<WtEngine, number>();
const lastEngineChangeSets = new WeakMap<WtEngine, ChangeSet>();
const observedChanges = new WeakSet<ChangeSet>();
const engineStoreSnapshots = new WeakMap<WtEngine, EngineStoreSnapshot>();
const engineNotifiers = new WeakMap<WtEngine, Set<() => void>>();
const engineValidations = new WeakMap<WtEngine, WtValidation>();
const publishedSchemaResets = new WeakSet<FieldDraftChange>();
const numericEditResets = new WeakMap<
  WtValidation,
  { revision: number; allResetRevision: number; readonly byPath: Map<string, number> }
>();
const bareFieldSlices = new WeakMap<WtEngine, Map<string, FieldSlice>>();
interface FieldSubscriptionHub {
  readonly byPath: Map<string, Set<() => void>>;
  totalListeners: number;
  prevValidations: Map<string, ValidationResult>;
  readonly unsubState: () => void;
  readonly unsubValidation: (() => void) | undefined;
  readonly unsubCompile: () => void;
  readonly unsubDrafts: (() => void) | undefined;
}

const fieldSubscriptionHubs = new WeakMap<
  WtEngine,
  Map<WtValidation | null, FieldSubscriptionHub>
>();
const collectionRowSnapshots = new WeakMap<
  WtEngine,
  Map<
    string,
    { readonly source: readonly CollectionRowEntry[]; readonly rows: readonly WtCollectionRow[] }
  >
>();

export function registerEngineValidation(engine: WtEngine, validation: WtValidation): void {
  engineValidations.set(engine, validation);
  // Lazy form getters can outlive every mounted field. Keep their version current
  // through history replay and direct engine writes without rendering the form.
  engine.subscribe((changeSet) => bumpEngineVersion(engine, changeSet));
  engine.subscribeToCompiles(() => bumpEngineVersion(engine));
  // While no whole-store subscriber receives results, drafts and async validation
  // can change independently of the engine version. Read them on the next mount.
  validation.subscribeToValidationStatus(() => {
    if (!engineNotifiers.get(engine)?.size) engineStoreSnapshots.delete(engine);
  });
  ensureNumericEditResets(validation);
}

function ensureNumericEditResets(validation: WtValidation) {
  const existing = numericEditResets.get(validation);
  if (existing) return existing;

  // Activity can detach a field's subscription while preserving its local input state.
  const resets = { revision: 0, allResetRevision: 0, byPath: new Map<string, number>() };
  numericEditResets.set(validation, resets);
  subscribeToDraftChanges(validation, (change) => {
    if (change.kind !== 'reset') return;
    if (change.schemaOnly) publishSchemaReset(validation, change);
    resets.revision += 1;
    if (change.paths) {
      for (const path of change.paths) {
        if (resets.byPath.has(path)) resets.byPath.set(path, resets.revision);
      }
    } else {
      resets.allResetRevision = resets.revision;
    }
    for (const path of change.removedPaths ?? []) resets.byPath.delete(path);
  });
  return resets;
}

export function getNumericEditResetRevision(
  validation: WtValidation | undefined,
  path: string,
): number {
  const resets = validation && numericEditResets.get(validation);
  return Math.max(resets?.byPath.get(path) ?? 0, resets?.allResetRevision ?? 0);
}

export function trackNumericEditReset(validation: WtValidation | undefined, path: string): number {
  if (!validation) return 0;
  const resets = ensureNumericEditResets(validation);
  const revision = getNumericEditResetRevision(validation, path);
  resets.byPath.set(path, revision);
  return revision;
}

export function subscribeNumericEditReset(
  validation: WtValidation,
  path: string,
  listener: () => void,
): () => void {
  trackNumericEditReset(validation, path);
  return subscribeToEditReset(validation, path, listener);
}

export function getRegisteredValidation(engine: WtEngine): WtValidation | undefined {
  return engineValidations.get(engine);
}

function bareValuesEqual(left: EngineValue | undefined, right: EngineValue | undefined): boolean {
  if (Object.is(left, right)) return true;
  if (!Array.isArray(left) || !Array.isArray(right)) return false;
  if (left.length !== right.length) return false;
  return left.every((item, idx) => bareValuesEqual(item, right[idx]));
}

function cloneBareValue(value: EngineValue): EngineValue {
  if (!Array.isArray(value)) return value;
  return Object.freeze(value.map((item) => cloneBareValue(item))) as EngineValue;
}

export function getEngineFieldSlice(
  engine: WtEngine,
  path: string,
  validation?: WtValidation,
): FieldSlice {
  const activeValidation = validation ?? engineValidations.get(engine);
  if (activeValidation) {
    return activeValidation.getFieldSlice(path);
  }
  const compiled = engine.isCompiled();
  const node = engine.getBlackboard().get(path);
  const value = node?.kind === 'value' ? node.value : undefined;
  const visible = compiled ? engine.isFieldVisible(path) : true;
  const evaluationError = compiled
    ? (engine.getVisibilityError(path) ??
      (visible && node?.kind === 'error' ? node.error : undefined))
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
          (evaluationError.dependencyChain?.length ===
            cached.evaluationError.dependencyChain?.length &&
            evaluationError.dependencyChain?.every(
              (value, index) => value === cached.evaluationError?.dependencyChain?.[index],
            ) === true)))) &&
    bareValuesEqual(cached.value, value)
  ) {
    return cached;
  }
  const slice: FieldSlice = Object.freeze({
    path,
    value: value !== undefined ? cloneBareValue(value) : undefined,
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
  byPath.set(path, slice);
  return slice;
}

export function hasChangeSetEntries(changeSet: ChangeSet | null): boolean {
  if (!changeSet) return false;
  return (
    Object.keys(changeSet.changes).length > 0 ||
    changeSet.deletedPaths.length > 0 ||
    (changeSet.orderChangedPaths?.length ?? 0) > 0 ||
    (changeSet.presenceChangedPaths?.length ?? 0) > 0 ||
    Object.keys(changeSet.errors).length > 0 ||
    changeSet.visibilityErrorChanges !== undefined ||
    Object.keys(changeSet.visibilityChanges).length > 0
  );
}

/** Owners, field hubs and store subscribers can observe the same change or compilation. */
export function bumpEngineVersion(engine: WtEngine, changeSet?: ChangeSet): void {
  if (changeSet) {
    if (observedChanges.has(changeSet)) return;
    observedChanges.add(changeSet);
    // A compile listener can also commit a structural edit before the wrapper returns.
    lastSchemaRevisions.set(engine, engine.getSchemaRevision());
    lastEngineChangeSets.set(engine, changeSet);
  } else {
    const revision = engine.getSchemaRevision();
    if (lastSchemaRevisions.get(engine) === revision) return;
    lastEngineChangeSets.delete(engine);
    lastSchemaRevisions.set(engine, revision);
  }
  const previous = engineVersions.get(engine) ?? (engine.isCompiled() ? 1 : 0);
  engineVersions.set(engine, previous + 1);
}

export function registerEngineNotifier(engine: WtEngine, listener: () => void): () => void {
  let listeners = engineNotifiers.get(engine);
  if (!listeners) {
    listeners = new Set();
    engineNotifiers.set(engine, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
  };
}

export function notifyEngineListeners(engine: WtEngine): void {
  const listeners = engineNotifiers.get(engine);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) listener();
}

/** The owner and mounted consumers observe the same reset, even during a remount. */
function publishSchemaReset(validation: WtValidation, change: FieldDraftChange): void {
  if (publishedSchemaResets.has(change)) return;
  publishedSchemaResets.add(change);
  bumpEngineVersion(validation.engine);
}

/** Share one snapshot and version across all subscribers to a silent schema commit. */
export function subscribeSchemaChanges(
  validation: WtValidation,
  onStoreChange: () => void,
): () => void {
  return subscribeToDraftChanges(validation, (change) => {
    if (change.kind !== 'reset' || !change.schemaOnly) return;
    publishSchemaReset(validation, change);
    onStoreChange();
  });
}

/** Optional external-store helper for state ChangeSet and compile subscriptions. */
export function subscribeEngine(engine: WtEngine, onStoreChange: () => void): () => void {
  // Capture the baseline before a bare engine changes from uncompiled to compiled.
  if (!engineVersions.has(engine)) engineVersions.set(engine, getEngineSnapshot(engine));
  const validation = engineValidations.get(engine);
  const unsubSchema = validation && subscribeSchemaChanges(validation, onStoreChange);
  const unsubState = engine.subscribe((changeSet) => {
    bumpEngineVersion(engine, changeSet);
    onStoreChange();
  });
  const unsubCompile = engine.subscribeToCompiles(() => {
    bumpEngineVersion(engine);
    bareFieldSlices.delete(engine);
    onStoreChange();
  });
  return () => {
    unsubSchema?.();
    unsubState();
    unsubCompile();
  };
}

function validationResultsEqual(
  left: ValidationResult | undefined,
  right: ValidationResult,
): boolean {
  if (left === right) return true;
  if (
    !left ||
    left.valid !== right.valid ||
    left.errors.length !== right.errors.length ||
    left.warnings.length !== right.warnings.length
  ) {
    return false;
  }
  for (let i = 0; i < left.errors.length; i += 1) {
    const a = left.errors[i];
    const b = right.errors[i];
    if (!a || !b || a.message !== b.message || a.rule !== b.rule || a.code !== b.code) return false;
  }
  for (let i = 0; i < left.warnings.length; i += 1) {
    const a = left.warnings[i];
    const b = right.warnings[i];
    if (!a || !b || a.message !== b.message || a.rule !== b.rule || a.code !== b.code) return false;
  }
  return true;
}

function indexValidationResults(
  results: readonly ValidationResult[],
): Map<string, ValidationResult> {
  const map = new Map<string, ValidationResult>();
  for (const result of results) {
    map.set(result.path, result);
  }
  return map;
}

function notifyPathListeners(hub: FieldSubscriptionHub, path: string): void {
  const listeners = hub.byPath.get(path);
  if (!listeners || listeners.size === 0) return;
  for (const listener of Array.from(listeners)) {
    listener();
  }
}

function getOrCreateFieldHub(
  engine: WtEngine,
  activeValidation: WtValidation | undefined,
): FieldSubscriptionHub {
  let byValidation = fieldSubscriptionHubs.get(engine);
  if (!byValidation) {
    byValidation = new Map();
    fieldSubscriptionHubs.set(engine, byValidation);
  }
  const key = activeValidation ?? null;
  const existing = byValidation.get(key);
  if (existing) return existing;

  const byPath = new Map<string, Set<() => void>>();
  const initialValidations = activeValidation
    ? indexValidationResults(activeValidation.getValidationResults())
    : new Map<string, ValidationResult>();

  const hub: FieldSubscriptionHub = {
    byPath,
    totalListeners: 0,
    prevValidations: initialValidations,
    unsubState: engine.subscribe((changeSet) => {
      bumpEngineVersion(engine, changeSet);
      const dirtyPaths = new Set<string>();
      for (const path of Object.keys(changeSet.changes)) dirtyPaths.add(path);
      for (const path of changeSet.deletedPaths) dirtyPaths.add(path);
      for (const path of Object.keys(changeSet.errors)) dirtyPaths.add(path);
      for (const path of Object.keys(changeSet.visibilityChanges)) dirtyPaths.add(path);
      for (const path of Object.keys(changeSet.visibilityErrorChanges ?? {})) dirtyPaths.add(path);
      for (const path of dirtyPaths) {
        notifyPathListeners(hub, path);
      }
    }),
    unsubValidation: activeValidation?.subscribeToValidations((results) => {
      const nextValidations = new Map<string, ValidationResult>();
      const dirtyPaths = new Set<string>();
      for (const result of results) {
        nextValidations.set(result.path, result);
        if (!validationResultsEqual(hub.prevValidations.get(result.path), result)) {
          dirtyPaths.add(result.path);
        }
      }
      for (const prevPath of hub.prevValidations.keys()) {
        if (!nextValidations.has(prevPath)) {
          dirtyPaths.add(prevPath);
        }
      }
      hub.prevValidations = nextValidations;
      for (const path of dirtyPaths) {
        notifyPathListeners(hub, path);
      }
    }),
    unsubDrafts:
      activeValidation &&
      subscribeToDraftChanges(activeValidation, (change) => {
        if (change.kind === 'edit') {
          notifyPathListeners(hub, change.path);
          return;
        }
        for (const path of change.paths ?? Array.from(hub.byPath.keys()))
          notifyPathListeners(hub, path);
      }),
    unsubCompile: engine.subscribeToCompiles(() => {
      bumpEngineVersion(engine);
      bareFieldSlices.delete(engine);
      const nextValidations = activeValidation
        ? indexValidationResults(activeValidation.getValidationResults())
        : new Map<string, ValidationResult>();
      hub.prevValidations = nextValidations;
      for (const path of Array.from(hub.byPath.keys())) {
        notifyPathListeners(hub, path);
      }
    }),
  };

  byValidation.set(key, hub);
  return hub;
}

/**
 * Subscribes a single field path via a shared per-engine hub so unrelated field edits notify only
 * dirty paths in O(|changed|) instead of fanning out across all mounted fields.
 */
export function subscribeEngineField(
  engine: WtEngine,
  path: string,
  onStoreChange: () => void,
  validation?: WtValidation,
): () => void {
  const activeValidation = validation ?? engineValidations.get(engine);
  const hub = getOrCreateFieldHub(engine, activeValidation);
  let listeners = hub.byPath.get(path);
  if (!listeners) {
    listeners = new Set();
    hub.byPath.set(path, listeners);
  }
  const isNewListener = !listeners.has(onStoreChange);
  if (isNewListener) {
    listeners.add(onStoreChange);
    hub.totalListeners += 1;
  }

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    if (!isNewListener) return;
    const pathListeners = hub.byPath.get(path);
    if (pathListeners?.delete(onStoreChange)) {
      hub.totalListeners -= 1;
      if (pathListeners.size === 0) {
        hub.byPath.delete(path);
      }
    }
    if (hub.totalListeners === 0) {
      hub.unsubState();
      hub.unsubValidation?.();
      hub.unsubCompile();
      hub.unsubDrafts?.();
      const byValidation = fieldSubscriptionHubs.get(engine);
      byValidation?.delete(activeValidation ?? null);
      if (byValidation && byValidation.size === 0) {
        fieldSubscriptionHubs.delete(engine);
      }
    }
  };
}

/** Subscribes to state changes and schema compiles for collection structure consumers. */
export function subscribeEngineStructure(engine: WtEngine, onStoreChange: () => void): () => void {
  return subscribeEngine(engine, onStoreChange);
}

export function getEngineSnapshot(engine: WtEngine): number {
  return engineVersions.get(engine) ?? (engine.isCompiled() ? 1 : 0);
}

export function getEngineStoreSnapshot(engine: WtEngine): EngineStoreSnapshot {
  const cached = engineStoreSnapshots.get(engine);
  const validation = engineValidations.get(engine);
  if (!validation || cached?.version === getEngineSnapshot(engine)) {
    return cached ?? EMPTY_STORE_SNAPSHOT;
  }
  return publishValidationStoreSnapshot(engine, validation);
}

export function getLastEngineChangeSet(engine: WtEngine): ChangeSet | null {
  return lastEngineChangeSets.get(engine) ?? null;
}

export function publishEngineStoreSnapshot(
  engine: WtEngine,
  changeSet: ChangeSet | null,
  validation?: WtValidation,
): EngineStoreSnapshot {
  if (changeSet) {
    const existing = engineStoreSnapshots.get(engine);
    if (existing && existing.changeSet === changeSet) return existing;
  }
  bumpEngineVersion(engine, changeSet ?? undefined);
  return publishValidationStoreSnapshot(engine, validation);
}

/** Updates validations in the store snapshot without bumping state version or changing ChangeSet. */
export function publishValidationStoreSnapshot(
  engine: WtEngine,
  validation?: WtValidation,
  precomputedResults?: readonly ValidationResult[],
): EngineStoreSnapshot {
  const activeValidation = validation ?? engineValidations.get(engine);
  const results = precomputedResults ?? activeValidation?.getValidationResults() ?? [];
  const snapshot: EngineStoreSnapshot = Object.freeze({
    version: getEngineSnapshot(engine),
    changeSet: getLastEngineChangeSet(engine),
    validations: Object.isFrozen(results) ? results : Object.freeze(results),
  });
  engineStoreSnapshots.set(engine, snapshot);
  return snapshot;
}

export function publishIfUnpublishedChange(
  engine: WtEngine,
  changeSet: ChangeSet,
  validation?: WtValidation,
): void {
  if (!hasChangeSetEntries(changeSet)) return;
  // Dispatch can drain later queued writes before returning the original change set.
  if (observedChanges.has(changeSet)) return;
  publishEngineStoreSnapshot(engine, changeSet, validation);
  notifyEngineListeners(engine);
}

/**
 * Returns a referentially stable frozen snapshot of collection rows for useSyncExternalStore.
 * Unrelated field edits leave the core row array reference unchanged, producing zero extra
 * renders.
 */
export function getCachedCollectionRows(
  engine: WtEngine,
  collectionPath: string,
): readonly WtCollectionRow[] {
  const coreRows = engine.getCollectionRows(collectionPath);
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
  byPath.set(collectionPath, { source: coreRows, rows });
  return rows;
}
