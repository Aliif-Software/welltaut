import { ErrorCode } from '../constants';
import { DecimalArithmetic, type DecimalOptions } from '../precision/big-decimal';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import { resolveSnapshotField } from './collection-template';
import { eachParent } from './container-presence';
import { resolveCollection } from './engine-state-io';
import { WtProtocolError } from './errors';
import { type PrecisionMode, type WtSchema, type EngineValue, type ExportedEngineState } from './model';
import { hasForbiddenProtoSegment, isDescendantPath, isValidDeclarationPath } from './path';
import { cloneSchema } from './schema-validator';
import { snapshotRowSegments } from './state-io';
import { StateVersion } from './state-version';
import { cloneEvalError, cloneValue, setOwnProperty } from './transaction';

export interface SchemaMigration {
  /** Semver-ish or free-form schema version this migration starts from. */
  from: string;
  /** Target version after migration. */
  to: string;
  /** Transform persisted values (and optionally mutate a cloned schema definition). Return the new exported state. */
  migrate: (state: ExportedEngineState, schema: WtSchema) => ExportedEngineState;
}

export interface MigrationResult {
  from: string;
  to: string;
  steps: string[];
  state: ExportedEngineState;
}

/**
 * Apply an ordered chain of migrations from `fromVersion` (or `state.schemaVersion`) until `toVersion`. Throws if a
 * step is missing.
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
      throw new WtProtocolError(ErrorCode.MigrationError, `Duplicate migration from version "${m.from}"`);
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

function assertTarget(path: string): void {
  if (!isValidDeclarationPath(path) || hasForbiddenProtoSegment(path)) {
    throw new WtProtocolError(ErrorCode.MigrationError, 'Invalid migration target.', { path });
  }
}

/** Rename a field or collection path, including its descendants, in exported state. */
export function renamePath(state: ExportedEngineState, fromPath: string, toPath: string): ExportedEngineState {
  assertTarget(toPath);
  const next = cloneState(state);
  if (fromPath === toPath) {
    return next;
  }
  const rename = (path: string): string =>
    path === fromPath || isDescendantPath(path, fromPath) ? toPath + path.slice(fromPath.length) : path;
  const destination = (path: string): string => {
    const target = rename(path);
    if (target !== path) assertUnused(state, target);
    return target;
  };
  renameEntries(next.values, destination);
  renameEntries(next.errors, destination);
  if (next.rowKeys) renameEntries(next.rowKeys, destination);
  if (next.version === StateVersion.Ordered) {
    renameEntries(next.order, rename);
    const paths = new Set(next.presentContainers.map(destination));
    if (paths.size !== next.presentContainers.length) conflict(toPath);
    for (const path of paths) eachParent(path, (parent) => paths.add(parent));
    for (const path of Object.keys(state.values)) {
      const target = rename(path);
      if (target !== path) {
        eachParent(target, (parent) => {
          if (Object.hasOwn(next.values, parent) || Object.hasOwn(next.errors, parent)) conflict(parent);
          paths.add(parent);
        });
      }
    }
    next.presentContainers = [...paths].sort();
  }
  for (const error of Object.values(next.errors)) {
    if (error.path !== undefined) error.path = rename(error.path);
    if (error.dependencyPath !== undefined) error.dependencyPath = rename(error.dependencyPath);
    if (error.dependencyChain !== undefined) error.dependencyChain = error.dependencyChain.map(rename);
  }
  return next;
}

// V2 cannot represent a value, diagnostic or collection at the same
// destination. Check the original records, independently of rename order.
function assertUnused(state: ExportedEngineState, path: string): void {
  if (
    state.version === StateVersion.Ordered &&
    (Object.hasOwn(state.values, path) ||
      Object.hasOwn(state.errors, path) ||
      Object.hasOwn(state.rowKeys, path) ||
      state.presentContainers.includes(path))
  )
    conflict(path);
}

function conflict(path: string): never {
  throw new WtProtocolError(ErrorCode.MigrationError, 'Migration target already exists.', { path });
}

function renameEntries<T>(record: Record<string, T>, rename: (path: string) => string): void {
  const moved: Array<[string, T]> = [];
  for (const [path, value] of Object.entries(record)) {
    const renamed = rename(path);
    if (renamed === path) continue;
    moved.push([renamed, value]);
    delete record[path];
  }
  for (const [path, value] of moved) {
    if (Object.hasOwn(record, path)) conflict(path);
    setOwnProperty(record, path, value);
  }
}

/** Inject a default when a path is missing. */
export function ensureDefault(state: ExportedEngineState, path: string, value: EngineValue): ExportedEngineState {
  const next = cloneState(state);
  if (!Object.hasOwn(next.values, path)) {
    assertTarget(path);
    assertUnused(state, path);
    setOwnProperty(next.values, path, cloneValue(value));
    if (next.version === StateVersion.Ordered) {
      const present = new Set(next.presentContainers);
      eachParent(path, (parent) => present.add(parent));
      next.presentContainers = [...present].sort();
    }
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
  // Validate target declarations before filtering old snapshot keys. A literal
  // field from a pre-RC schema must be renamed explicitly, never silently lost.
  const pending = new Set<Readonly<WtSchema>>([schema]);
  for (const fields of pending) {
    for (const [name, field] of Object.entries(fields)) {
      if (isValidDeclarationPath(name, fields !== schema) === false) {
        throw new WtProtocolError(
          ErrorCode.MigrationError,
          `Invalid target field "${name}". Rename legacy fields before Decimal migration.`,
        );
      }
      if (field.collection) pending.add(field.collection.itemSchema);
    }
  }
  const arithmetic = new DecimalArithmetic(options?.decimal);
  // Import discovers rows from errors and keys as well as values. A legacy wildcard
  // or noncanonical index cannot identify a concrete row.
  const removedRows: string[] = [];
  for (const record of [next.errors, next.rowKeys]) {
    if (!record) continue;
    for (const path of Object.keys(record)) {
      if (!snapshotRowSegments(schema, path)) {
        delete record[path];
        if (record === next.rowKeys && next.version === StateVersion.Ordered) {
          delete next.order[path];
          removedRows.push(path);
        }
      }
    }
  }
  if (next.version === StateVersion.Ordered) {
    next.presentContainers = next.presentContainers.filter(
      (container) =>
        Boolean(snapshotRowSegments(schema, container)) &&
        !removedRows.some((path) => container === path || isDescendantPath(container, path)),
    );
  }
  for (const [path, value] of Object.entries(next.values)) {
    const declared = Object.hasOwn(schema, path);
    const segments = declared ? [] : snapshotRowSegments(schema, path);
    if (!segments) {
      delete next.values[path];
      continue;
    }
    const field = resolveSnapshotField(schema, path);
    if (!isDecimalInput(field, options?.defaultPrecision)) continue;
    // Explicit indexed inputs can be declared without a collection. Inferred fields require every parent.
    if (segments.some(({ collectionPath }) => !resolveCollection(schema, collectionPath))) continue;
    const candidate = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
    try {
      setOwnProperty(next.values, path, normalizeDecimalInput(candidate, arithmetic, ErrorCode.MigrationError));
    } catch (error) {
      if (!(error instanceof WtProtocolError) || error.code !== ErrorCode.MigrationError) throw error;
      throw new WtProtocolError(error.code, `Cannot migrate decimal field "${path}": ${error.message}`, { path });
    }
  }
  return next;
}

function cloneState(state: ExportedEngineState): ExportedEngineState {
  const values: Record<string, EngineValue> = {};
  for (const [key, v] of Object.entries(state.values)) {
    setOwnProperty(values, key, cloneValue(v));
  }
  const errors: ExportedEngineState['errors'] = {};
  for (const [key, err] of Object.entries(state.errors)) {
    setOwnProperty(errors, key, cloneEvalError(err));
  }
  const cloned: ExportedEngineState =
    state.version === StateVersion.Ordered
      ? {
          version: state.version,
          values,
          errors,
          rowKeys: {},
          order: Object.fromEntries(Object.entries(state.order).map(([path, keys]) => [path, [...keys]])),
          presentContainers: [...state.presentContainers],
        }
      : { version: state.version, values, errors };
  if (state.schemaVersion !== undefined) {
    cloned.schemaVersion = state.schemaVersion;
  }
  if (state.rowKeys) {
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
