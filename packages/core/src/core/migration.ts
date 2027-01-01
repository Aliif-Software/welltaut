import { EngineLimit, ErrorCode } from '../constants';
import { DecimalArithmetic, type DecimalOptions } from '../precision/big-decimal';
import { isDecimalInput, normalizeDecimalInput } from '../precision/decimal-input';
import { resolveSnapshotField } from './collection-template';
import { eachParent } from './container-presence';
import { resolveCollection } from './engine-state-io';
import { WtProtocolError } from './errors';
import { isPlainRecord } from './field-guards';
import { type PrecisionMode, type WtSchema, type EngineValue, type ExportedEngineState } from './model';
import { hasForbiddenProtoSegment, isDescendantPath, isValidDeclarationPath, rowSegments } from './path';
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

// Migrations also accept uncompiled schemas. Snapshot each template once so
// getters cannot change the graph between counting and cloning. Each expanded
// occurrence still needs its own mutable copy for the migration callback.
function cloneMigrationSchema(root: WtSchema): WtSchema {
  const templates = new Map<WtSchema, { schema: WtSchema; size: number; height: number }>();
  const active = new Set<WtSchema>();
  let fields = 0;

  function charge(count: number, height: number): void {
    fields += count;
    if (fields > EngineLimit.MaxSchemaFields || active.size + height > EngineLimit.MaxSchemaDepth) {
      throw new WtProtocolError(ErrorCode.MigrationError, 'Migration schema exceeds field or nesting limits.');
    }
  }

  function requireRecord(value: unknown): void {
    if (!isPlainRecord(value)) {
      throw new WtProtocolError(ErrorCode.MigrationError, 'Expected a plain record in migration schema.');
    }
  }

  function visit(source: WtSchema) {
    requireRecord(source);
    const known = templates.get(source);
    if (known) {
      charge(known.size, known.height);
      return known;
    }
    if (active.has(source)) {
      throw new WtProtocolError(ErrorCode.MigrationError, 'Circular collection schema in migration.');
    }
    charge(0, 1);
    const start = fields;
    active.add(source);
    const schema: WtSchema = {};
    let height = 1;
    for (const [path, field] of Object.entries(source)) {
      charge(1, 0);
      requireRecord(field);
      const copy = { ...field };
      if (copy.collection !== undefined) {
        requireRecord(copy.collection);
        const child = visit(copy.collection.itemSchema);
        height = Math.max(height, child.height + 1);
        copy.collection = { itemSchema: child.schema };
      }
      setOwnProperty(schema, path, copy);
    }
    active.delete(source);
    const result = { schema, size: fields - start, height };
    templates.set(source, result);
    return result;
  }

  return cloneSchema(visit(root).schema);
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

  const byFrom = new Map<string, SchemaMigration>();
  for (const m of migrations) {
    if (byFrom.has(m.from)) {
      throw new WtProtocolError(ErrorCode.MigrationError, `Duplicate migration from version "${m.from}"`);
    }
    byFrom.set(m.from, m);
  }

  if (fromVersion === toVersion) {
    const cloned = cloneState(state);
    cloned.schemaVersion = toVersion;
    return { from: fromVersion, to: toVersion, steps: [], state: cloned };
  }

  let current = fromVersion;
  let currentState = cloneState(state);
  const workingSchema = cloneMigrationSchema(schema);
  const steps: string[] = [];
  const visited = new Set<string>();

  while (current !== toVersion && !visited.has(current)) {
    visited.add(current);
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
  const v1Shapes = state.version === StateVersion.Legacy ? collectLegacyShapes(state, fromPath) : undefined;
  const destination = (path: string): string => {
    const target = rename(path);
    if (target !== path) {
      assertUnused(state, target);
      if (v1Shapes?.objects.has(toPath)) conflict(toPath);
      if (v1Shapes) assertLegacyTargetCompatible(v1Shapes, target);
    }
    return target;
  };
  renameEntries(next.values, destination);
  renameEntries(next.errors, destination);
  if (next.rowKeys) renameEntries(next.rowKeys, destination);
  if (next.version === StateVersion.Ordered && state.version === StateVersion.Ordered) {
    renameEntries(next.order, destination);
    const paths = new Set(next.presentContainers.map(destination));
    if (paths.size !== next.presentContainers.length) conflict(toPath);
    for (const path of paths) eachParent(path, (parent) => paths.add(parent));
    const checkRenamedParents = (keys: Iterable<string>): void => {
      for (const path of keys) {
        const target = rename(path);
        if (target !== path) {
          checkRowOwners(next, target);
          eachParent(target, (parent) => {
            if (hasAncestorConflict(next, parent)) conflict(parent);
            paths.add(parent);
          });
        }
      }
    };
    checkRenamedParents(Object.keys(state.values));
    checkRenamedParents(Object.keys(state.errors));
    checkRenamedParents(Object.keys(state.rowKeys));
    checkRenamedParents(Object.keys(state.order));
    checkRenamedParents(state.presentContainers);
    next.presentContainers = [...paths].sort();
  }
  for (const error of Object.values(next.errors)) {
    if (error.path !== undefined) error.path = rename(error.path);
    if (error.dependencyPath !== undefined) error.dependencyPath = rename(error.dependencyPath);
    if (error.dependencyChain !== undefined) error.dependencyChain = error.dependencyChain.map(rename);
  }
  return next;
}

function checkRowOwners(state: Extract<ExportedEngineState, { version: typeof StateVersion.Ordered }>, path: string) {
  for (const { collectionPath, index } of rowSegments(path)) {
    if (
      Object.hasOwn(state.values, collectionPath) ||
      Object.hasOwn(state.errors, collectionPath) ||
      !Object.hasOwn(state.rowKeys, collectionPath) ||
      !state.rowKeys[collectionPath]?.some((row) => row.index === index)
    )
      conflict(collectionPath);
  }
}

function hasAncestorConflict(
  state: Extract<ExportedEngineState, { version: typeof StateVersion.Ordered }>,
  parent: string,
): boolean {
  return (
    Object.hasOwn(state.values, parent) ||
    Object.hasOwn(state.errors, parent) ||
    Object.hasOwn(state.rowKeys, parent) ||
    Object.hasOwn(state.order, parent)
  );
}

// Check the original records independently of rename order so values, diagnostics,
// row identities, and containers never collide on the same destination.
function assertUnused(state: ExportedEngineState, path: string): void {
  if (
    Object.hasOwn(state.values, path) ||
    Object.hasOwn(state.errors, path) ||
    (state.rowKeys !== undefined && Object.hasOwn(state.rowKeys, path)) ||
    (state.version === StateVersion.Ordered &&
      (Object.hasOwn(state.order, path) || state.presentContainers.includes(path)))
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

interface LegacyShapes {
  readonly leaves: Set<string>;
  readonly objects: Set<string>;
  readonly collections: Set<string>;
}

// V1 snapshots omit presentContainers, so infer leaf, object, and collection roles
// from surviving paths before accepting a rename or default.
function collectLegacyShapes(state: ExportedEngineState, excludeRoot?: string): LegacyShapes {
  const leaves = new Set<string>();
  const objects = new Set<string>();
  const collections = new Set<string>();
  const keep = (path: string) =>
    excludeRoot === undefined || (path !== excludeRoot && !isDescendantPath(path, excludeRoot));
  const recordPath = (path: string, isRowKey: boolean) => {
    if (!keep(path)) return;
    if (isRowKey) collections.add(path);
    else leaves.add(path);
    eachParent(path, (parent) => objects.add(parent));
    for (const row of rowSegments(path)) collections.add(row.collectionPath);
  };
  for (const path of Object.keys(state.values)) recordPath(path, false);
  for (const path of Object.keys(state.errors)) recordPath(path, false);
  if (state.rowKeys) {
    for (const path of Object.keys(state.rowKeys)) recordPath(path, true);
  }
  return { leaves, objects, collections };
}

function assertLegacyTargetCompatible(shapes: LegacyShapes, target: string): void {
  if (shapes.leaves.has(target) || shapes.objects.has(target) || shapes.collections.has(target)) conflict(target);
  eachParent(target, (parent) => {
    if (shapes.leaves.has(parent) || shapes.collections.has(parent)) conflict(parent);
  });
  for (const row of rowSegments(target)) {
    if (shapes.leaves.has(row.collectionPath) || shapes.objects.has(row.collectionPath)) conflict(row.collectionPath);
  }
}

/** Inject a default when a path is missing. */
export function ensureDefault(state: ExportedEngineState, path: string, value: EngineValue): ExportedEngineState {
  const next = cloneState(state);
  if (!Object.hasOwn(next.values, path)) {
    assertTarget(path);
    assertUnused(state, path);
    if (state.version === StateVersion.Legacy) {
      assertLegacyTargetCompatible(collectLegacyShapes(state), path);
    }
    setOwnProperty(next.values, path, cloneValue(value));
    if (next.version === StateVersion.Ordered && state.version === StateVersion.Ordered) {
      checkRowOwners(next, path);
      const present = new Set(next.presentContainers);
      eachParent(path, (parent) => {
        if (hasAncestorConflict(next, parent)) conflict(parent);
        present.add(parent);
      });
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
  if (next.version === StateVersion.Ordered && state.version === StateVersion.Ordered) {
    for (const path of Object.keys(next.order)) {
      if (!snapshotRowSegments(schema, path)) {
        delete next.order[path];
        removedRows.push(path);
      }
    }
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
