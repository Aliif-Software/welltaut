import { ErrorCode } from '../constants';
import { WtProtocolError } from './errors';
import type { WtSchema, EngineValue, ExportedEngineState } from './model';

export interface SchemaMigration {
  /** Semver-ish or free-form schema version this migration starts from. */
  from: string;
  /** Target version after migration. */
  to: string;
  /**
   * Transform persisted values (and optionally mutate a cloned schema definition). Return the new
   * exported state.
   */
  migrate: (state: ExportedEngineState, schema: WtSchema) => ExportedEngineState;
}

export interface MigrationResult {
  from: string;
  to: string;
  steps: string[];
  state: ExportedEngineState;
}

/**
 * Apply an ordered chain of migrations from `fromVersion` (or `state.schemaVersion`) until
 * `toVersion`. Throws if a step is missing.
 */
export function applyMigrations(
  state: ExportedEngineState,
  schema: WtSchema,
  toVersion: string,
  migrations: SchemaMigration[],
): MigrationResult;
export function applyMigrations(
  state: ExportedEngineState,
  schema: WtSchema,
  fromVersion: string,
  toVersion: string,
  migrations: SchemaMigration[],
): MigrationResult;
export function applyMigrations(
  state: ExportedEngineState,
  schema: WtSchema,
  fromOrToVersion: string,
  toVersionOrMigrations: string | SchemaMigration[],
  maybeMigrations?: SchemaMigration[],
): MigrationResult {
  const isFourArg = Array.isArray(toVersionOrMigrations);
  const fromVersion = isFourArg ? state.schemaVersion : fromOrToVersion;
  const toVersion = isFourArg ? fromOrToVersion : (toVersionOrMigrations as string);
  const migrations = isFourArg ? toVersionOrMigrations : (maybeMigrations ?? []);

  if (!fromVersion) {
    throw new WtProtocolError(
      ErrorCode.MigrationError,
      'Cannot infer migration source version: state.schemaVersion is undefined and fromVersion was not provided',
    );
  }

  if (fromVersion === toVersion) {
    const cloned = cloneState(state);
    cloned.schemaVersion = toVersion;
    return { from: fromVersion, to: toVersion, steps: [], state: cloned };
  }

  const byFrom = new Map<string, SchemaMigration>();
  for (const m of migrations) {
    if (byFrom.has(m.from)) {
      throw new WtProtocolError(
        ErrorCode.MigrationError,
        `Duplicate migration from version "${m.from}"`,
      );
    }
    byFrom.set(m.from, m);
  }

  let current = fromVersion;
  let currentState = cloneState(state);
  const steps: string[] = [];
  const guard = migrations.length + 2;

  for (let i = 0; i < guard && current !== toVersion; i++) {
    const step = byFrom.get(current);
    if (!step) {
      throw new WtProtocolError(
        ErrorCode.MigrationError,
        `No migration path from "${current}" toward "${toVersion}" (missing from="${current}")`,
      );
    }
    currentState = step.migrate(currentState, schema);
    currentState.schemaVersion = step.to;
    steps.push(`${step.from}→${step.to}`);
    current = step.to;
  }

  if (current !== toVersion) {
    throw new WtProtocolError(
      ErrorCode.MigrationError,
      `Migration did not reach "${toVersion}" (stopped at "${current}")`,
    );
  }

  return { from: fromVersion, to: toVersion, steps, state: currentState };
}

/** Rename a field path in exported values, errors, and collection rowKeys. */
export function renamePath(
  state: ExportedEngineState,
  fromPath: string,
  toPath: string,
): ExportedEngineState {
  const next = cloneState(state);
  if (fromPath === toPath) {
    return next;
  }
  if (fromPath in next.values) {
    const val = next.values[fromPath];
    if (val !== undefined) {
      next.values[toPath] = val;
    }
    delete next.values[fromPath];
  }
  if (fromPath in next.errors) {
    const err = next.errors[fromPath];
    if (err !== undefined) {
      next.errors[toPath] = err;
    }
    delete next.errors[fromPath];
  }
  if (next.rowKeys && fromPath in next.rowKeys) {
    const entries = next.rowKeys[fromPath];
    if (entries !== undefined) {
      next.rowKeys[toPath] = entries;
    }
    delete next.rowKeys[fromPath];
  }
  return next;
}

/** Inject a default when a path is missing. */
export function ensureDefault(
  state: ExportedEngineState,
  path: string,
  value: EngineValue,
): ExportedEngineState {
  const next = cloneState(state);
  if (!(path in next.values)) {
    next.values[path] = Array.isArray(value) ? structuredClone(value) : value;
  }
  return next;
}

function cloneState(state: ExportedEngineState): ExportedEngineState {
  const values: Record<string, EngineValue> = {};
  for (const [key, v] of Object.entries(state.values)) {
    values[key] = Array.isArray(v) ? structuredClone(v) : v;
  }
  const errors: ExportedEngineState['errors'] = {};
  for (const [key, err] of Object.entries(state.errors)) {
    errors[key] = { ...err };
  }
  const cloned: ExportedEngineState = {
    version: state.version,
    values,
    errors,
  };
  if (state.schemaVersion !== undefined) {
    cloned.schemaVersion = state.schemaVersion;
  }
  if (state.rowKeys && Object.keys(state.rowKeys).length > 0) {
    cloned.rowKeys = Object.fromEntries(
      Object.entries(state.rowKeys).map(([collectionPath, entries]) => [
        collectionPath,
        entries.map((entry) => ({ key: entry.key, index: entry.index })),
      ]),
    );
  }
  return cloned;
}
