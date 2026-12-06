import { ErrorCode } from '../constants';
import { DecimalArithmetic, type DecimalOptions } from '../precision/big-decimal';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import { WtProtocolError } from './errors';
import {
  type PrecisionMode,
  type WtField,
  type WtSchema,
  type EngineValue,
  type ExportedEngineState,
} from './model';
import { cloneSchema } from './schema-validator';
import { cloneEvalError, setOwnProperty } from './transaction';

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
  const workingSchema = cloneSchema(schema);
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
    currentState = step.migrate(currentState, workingSchema);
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
  if (Object.hasOwn(next.values, fromPath)) {
    const val = next.values[fromPath];
    if (val !== undefined) {
      setOwnProperty(next.values, toPath, val);
    }
    delete next.values[fromPath];
  }
  if (Object.hasOwn(next.errors, fromPath)) {
    const err = next.errors[fromPath];
    if (err !== undefined) {
      setOwnProperty(next.errors, toPath, err);
    }
    delete next.errors[fromPath];
  }
  if (next.rowKeys && Object.hasOwn(next.rowKeys, fromPath)) {
    const entries = next.rowKeys[fromPath];
    if (entries !== undefined) {
      setOwnProperty(next.rowKeys, toPath, entries);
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
  if (!Object.hasOwn(next.values, path)) {
    setOwnProperty(next.values, path, Array.isArray(value) ? structuredClone(value) : value);
  }
  return next;
}

/** Convert numeric snapshot values for declared Decimal input paths before importing 0.1 state. */
export function migrateLegacyDecimalState(
  state: ExportedEngineState,
  schema: Readonly<WtSchema>,
  options?: { readonly defaultPrecision?: PrecisionMode; readonly decimal?: DecimalOptions },
): ExportedEngineState {
  const next = cloneState(state);
  const arithmetic = new DecimalArithmetic(options?.decimal);
  for (const [path, value] of Object.entries(next.values)) {
    const field = resolveSnapshotField(schema, path);
    if (!isDecimalInput(field, options?.defaultPrecision)) continue;
    const candidate = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
    setOwnProperty(
      next.values,
      path,
      normalizeDecimalInput(candidate, arithmetic, ErrorCode.MigrationError),
    );
  }
  return next;
}

function resolveSnapshotField(schema: Readonly<WtSchema>, path: string): WtField | undefined {
  if (Object.hasOwn(schema, path)) return schema[path];
  const index = /\[\d+\]\./.exec(path);
  if (!index) return undefined;
  const root = path.slice(0, index.index);
  const field = Object.hasOwn(schema, root) ? schema[root] : undefined;
  return field?.collection
    ? resolveSnapshotField(field.collection.itemSchema, path.slice(index.index + index[0].length))
    : undefined;
}

function cloneState(state: ExportedEngineState): ExportedEngineState {
  const values: Record<string, EngineValue> = {};
  for (const [key, v] of Object.entries(state.values)) {
    setOwnProperty(values, key, Array.isArray(v) ? structuredClone(v) : v);
  }
  const errors: ExportedEngineState['errors'] = {};
  for (const [key, err] of Object.entries(state.errors)) {
    setOwnProperty(errors, key, cloneEvalError(err));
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
    const clonedRowKeys: NonNullable<ExportedEngineState['rowKeys']> = {};
    for (const [collectionPath, entries] of Object.entries(state.rowKeys)) {
      setOwnProperty(
        clonedRowKeys,
        collectionPath,
        entries.map((entry) => ({ key: entry.key, index: entry.index })),
      );
    }
    cloned.rowKeys = clonedRowKeys;
  }
  return cloned;
}
