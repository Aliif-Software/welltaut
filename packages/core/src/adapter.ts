import {
  ATTACH_RESTORED_PLUGINS,
  CAPTURE_REGISTRY_ROLLBACK,
  COMPILE_WITH_EXTENSIONS,
  ENGINE_INTERNAL_HOST,
  HAS_RULE,
  MIGRATE_HISTORY,
  REBIND_HISTORY,
  RESTORE_OWNED_STATE,
  SUBSCRIBE_DRAFTS,
  SUBSCRIBE_RESET,
} from './adapter-internal';
import type { WtEngine } from './core/engine';
import type { EngineHistory, MigrationPolicy } from './core/history';
import type {
  ChangeSet,
  CompileOptions,
  ExportedEngineState,
  IWtEngine,
  WtFunctionRegistration,
  WtPluginInput,
  WtSchema,
} from './core/model';
import type { CustomValidatorFn, FieldDraftChange, WtValidation } from './validation/wt-validation';

export type { FieldDraftChange };

/** Committed invalidation counters for one engine and an optional validation owner. */
export interface AdapterSnapshot {
  readonly version: number;
  readonly state: number;
  readonly schema: number;
  readonly validation: number;
  readonly draft: number;
}

/** One publication. Only a value emission supplies a change set. */
export interface AdapterEvent {
  readonly snapshot: AdapterSnapshot;
  readonly changeSet?: ChangeSet;
  readonly draftChange?: FieldDraftChange;
  readonly compiled: boolean;
}

/** Read the same frozen object until a selected clock advances, even across subscription gaps. */
export function getAdapterSnapshot(engine: WtEngine, validation?: WtValidation): AdapterSnapshot {
  return engine[ENGINE_INTERNAL_HOST].adapters.snapshot(validation);
}

/** Subscribe without an initial event. Reread the snapshot after subscribing to close a mounting race. */
export function subscribeAdapter(
  engine: WtEngine,
  listener: (event: AdapterEvent) => void,
  validation?: WtValidation,
): () => void {
  return engine[ENGINE_INTERNAL_HOST].adapters.subscribe(listener, validation);
}

export interface AdapterCompileOptions extends CompileOptions {
  readonly functions?: readonly WtFunctionRegistration[];
  readonly validators?: readonly (readonly [string, CustomValidatorFn])[];
  readonly plugins?: readonly WtPluginInput[];
}

/** Compile a Core schema and install its extensions before notifying compile listeners. */
export function compileWithExtensions(
  validation: WtValidation,
  schema: WtSchema,
  options: AdapterCompileOptions,
): void {
  validation[COMPILE_WITH_EXTENSIONS](schema, options);
}

/** Observe draft edits and committed resets. A reset without paths applies to every editor. */
export function subscribeToDraftChanges(
  validation: WtValidation,
  listener: (change: FieldDraftChange) => void,
): () => void {
  return validation[SUBSCRIBE_DRAFTS](listener);
}

/** Discard local editor formatting when Core resets this path. */
export function subscribeToEditReset(validation: WtValidation, path: string, listener: () => void): () => void {
  return validation[SUBSCRIBE_RESET](path, listener);
}

/** Stable row identity along a nested collection path. */
export interface AdapterRowAncestor {
  readonly collectionPath: string;
  readonly index: number;
  readonly key: string;
}

/** Field-scoped declaration metadata, visibility, and row-ancestor keys. */
export interface AdapterFieldLookup {
  readonly path: string;
  readonly isGroup: boolean;
  readonly isCollection: boolean;
  readonly isComputed: boolean;
  readonly visible: boolean;
  readonly ancestors: readonly AdapterRowAncestor[];
}

/**
 * Inspect one field's committed declaration flags, visibility, and row-ancestor keys without cloning the schema or
 * scanning unrelated fields or rows. Returns undefined when the engine is uncompiled, destroyed, missing the field, or
 * inside any active transaction or preview.
 */
export function lookupAdapterField(engine: WtEngine, path: string): AdapterFieldLookup | undefined {
  return engine[ENGINE_INTERNAL_HOST].lookupField(path);
}

/** Check the live rule list without evaluating the field or cloning the schema. */
export function hasValidationRule(validation: WtValidation, path: string, name: string): boolean {
  return validation[HAS_RULE](path, name);
}

/** Restore inputs and keys after compiling the owner's exact runtime declarations. */
export function restoreOwnedState(engine: WtEngine, state: ExportedEngineState): void {
  engine[RESTORE_OWNED_STATE](state);
}

/** Attach plugins when an owner becomes active, replaying the current schema once. */
export function attachRestoredPlugins(engine: WtEngine, plugins: readonly WtPluginInput[]): void {
  engine[ATTACH_RESTORED_PLUGINS](plugins);
}

/** Capture a function-registry rollback handle when supported by the engine's registry. */
export function captureFunctionRegistryRollback(engine: WtEngine): (() => void) | undefined {
  return engine[CAPTURE_REGISTRY_ROLLBACK]();
}

/**
 * Use restore only after replaying the exact runtime schema and state. Replace starts a new baseline unless a
 * synchronous history migration is handling the replacement.
 */
export function rebindOwnedHistory(history: EngineHistory, next: IWtEngine, mode: 'restore' | 'replace'): void {
  history[REBIND_HISTORY](next, mode);
}

/** Migrate checkpoints when a synchronous recompile can replace the owned engine. */
export function migrateHistoryToEngine(
  history: EngineHistory,
  policy: MigrationPolicy,
  recompile: () => IWtEngine,
): void {
  history[MIGRATE_HISTORY](policy, recompile);
}
