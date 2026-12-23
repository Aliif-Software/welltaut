import { ErrorCode, EvalPhase } from '../constants';
import { type CollectionLimits, assertRowCounts, assertRowIndex } from './collection-limits';
import { resolveSnapshotField } from './collection-template';
import { eachParent } from './container-presence';
import { WtProtocolError } from './errors';
import { isPlainRecord, isValidEngineValue } from './field-guards';
import type { EngineStateV2, WtField, WtSchema } from './model';
import { hasForbiddenProtoSegment, parseSnapshotRows } from './path';
import { patternProblems } from './pattern-limits';
import { importedRowKeySequence, schemaRowIndices } from './state-io';

type Reason = 'stateOrder' | 'statePresence';

function reject(reason: Reason, path?: string): never {
  throw new WtProtocolError(
    ErrorCode.InvalidCommand,
    reason === 'statePresence'
      ? 'Invalid container presence in snapshot.'
      : 'Invalid row identity or order in snapshot.',
    { operation: 'importState', reason, ...(path !== undefined ? { path } : {}) },
  );
}

function record(value: unknown): value is Record<string, unknown> {
  if (!isPlainRecord(value)) return false;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !('value' in descriptor)) return false;
  }
  return true;
}

// JSON arrays are dense and own every element. Reject accessors and inherited entries.
function list(value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return false;
  for (let i = 0; i < value.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, i);
    if (!entry?.enumerable || !('value' in entry)) return false;
  }
  return true;
}

/**
 * Both versions require local key and slot uniqueness. Only V2 carries sorted slots, a permutation and a prevalidated
 * collection limit.
 */
export function validateRowKeys(
  root: string,
  rows: unknown,
  order?: readonly string[],
  maxIndex = Number.MAX_SAFE_INTEGER,
  inferred?: ReadonlySet<number>,
): Set<number> {
  if (!Array.isArray(rows)) reject('stateOrder', root);
  const seen = new Set<string>();
  const indices = new Set<number>();
  let previous = -1;
  const valid = order ? record : isPlainRecord;
  for (const row of rows as readonly unknown[]) {
    if (!valid(row)) reject('stateOrder', root);
    const key = row['key'];
    const index = row['index'];
    if (typeof key !== 'string' || !key.trim() || seen.has(key) || typeof index !== 'number')
      reject('stateOrder', root);
    if (order && (!Number.isSafeInteger(index) || index < 0)) reject('stateOrder', root);
    assertRowIndex(root, index, maxIndex);
    if ((order ? index <= previous : indices.has(index)) || (inferred && !inferred.has(index)))
      reject('stateOrder', root);
    importedRowKeySequence(key);
    previous = index;
    indices.add(index);
    seen.add(key);
  }
  if (order) for (const key of order) if (!seen.delete(key)) reject('stateOrder', root);
  return indices;
}

/** Validate identities before materializing any fields or invoking a derivation. */
export function validateOrderedState(
  state: EngineStateV2,
  schema: Readonly<WtSchema>,
  limits: CollectionLimits,
  exactSchema: boolean,
) {
  if (
    !record(state) ||
    !record(state.rowKeys) ||
    !record(state.order) ||
    !record(state.values) ||
    !record(state.errors)
  )
    reject('stateOrder');
  if (!list(state.presentContainers)) reject('statePresence');
  const roots = Object.keys(state.rowKeys);
  if (roots.length !== Object.keys(state.order).length) reject('stateOrder');
  const slots = new Map<string, Set<number>>();
  const partial = new Set<string>();
  const possible = new Set<string>();
  const required = new Set<string>();
  function declare(path: string, field: WtField): void {
    if (field.collection && !Object.hasOwn(state.rowKeys, path)) reject('stateOrder', path);
    if (field.collection || field.group) possible.add(path);
    eachParent(path, (parent) => possible.add(parent));
  }
  const concrete = new Set<string>();
  let implicit: Map<string, Set<number>> | undefined;
  let total = 0;
  for (const root of roots) {
    const rows = state.rowKeys[root];
    const keys = state.order[root];
    if (
      !Object.hasOwn(state.order, root) ||
      !Array.isArray(rows) ||
      !Array.isArray(keys) ||
      rows.length !== keys.length
    )
      reject('stateOrder', root);
    total += rows.length;
    assertRowCounts(limits, root, rows.length, total);
    if (!list(rows) || !list(keys)) reject('stateOrder', root);
    const explicit = resolveSnapshotField(schema, root)?.collection;
    if (rows.length) required.add(root);
    possible.add(root);
    eachParent(root, (parent) => possible.add(parent));
    // A flat declaration such as groups[2].items can carry a legacy inferred parent.
    const inferred = explicit ? undefined : (implicit ??= schemaRowIndices(schema, concrete)).get(root);
    if (!explicit && (!concrete.has(root) || !rows.length)) reject('stateOrder', root);
    const indices = validateRowKeys(root, rows, keys, limits.maxCollectionIndex, inferred);
    if (explicit && !exactSchema) {
      const fields = Object.entries(explicit.itemSchema);
      for (const index of indices) {
        // A flat row can predate its template's child registries. It can remain
        // partial only if no missing field was persisted in this snapshot.
        const prefix = `${root}[${index}].`;
        const isPartial =
          (implicit ??= schemaRowIndices(schema, concrete)).get(root)?.has(index) === true &&
          fields.some(
            ([name, field]) =>
              !Object.hasOwn(schema, prefix + name) &&
              field.collection !== undefined &&
              !Object.hasOwn(state.rowKeys, prefix + name),
          );
        if (isPartial) {
          partial.add(prefix);
          continue;
        }
        for (const [name, field] of fields) {
          const path = prefix + name;
          if (!Object.hasOwn(schema, path)) declare(path, field);
        }
      }
    }
    slots.set(root, indices);
  }

  function hasOwners(path: string): boolean {
    if (!path.includes('[') && Object.hasOwn(schema, path)) return true;
    const owners = parseSnapshotRows(path);
    if (!owners || hasForbiddenProtoSegment(path)) return false;
    // Walk outwards. An explicit flat child declaration can be the
    // anchor below an unregistered prefix. It never waives the slot
    // requirement of a real collection at any enclosing level.
    const declared = Object.hasOwn(schema, path);
    let anchored = declared || implicit?.has(path);
    for (const { collectionPath, index, end } of owners.reverse()) {
      if (partial.size && partial.has(path.slice(0, end + 1)) && !declared) return false;
      if (
        !slots.get(collectionPath)?.has(index) &&
        (!anchored || resolveSnapshotField(schema, collectionPath)?.collection)
      )
        return false;
      anchored ||= Object.hasOwn(schema, collectionPath);
    }
    return true;
  }
  for (const root of roots) if (!hasOwners(root)) reject('stateOrder', root);
  for (const [path, field] of Object.entries(schema)) {
    if (!path.includes('[') || hasOwners(path)) declare(path, field);
  }
  for (const [path, value] of Object.entries(state.values)) {
    if (!hasOwners(path) || !isValidEngineValue(value, undefined, list)) reject('stateOrder', path);
    const field = Object.hasOwn(schema, path) ? schema[path] : resolveSnapshotField(schema, path);
    if (field?.collection || field?.group) reject('stateOrder', path);
    if (field && !field.rule) eachParent(path, (parent) => required.add(parent));
  }
  const validPhases = new Set<string>(Object.values(EvalPhase));
  for (const [path, error] of Object.entries(state.errors)) {
    if (
      !hasOwners(path) ||
      Object.hasOwn(state.values, path) ||
      !record(error) ||
      typeof error.code !== 'string' ||
      typeof error.message !== 'string' ||
      (Object.hasOwn(error, 'patternProblem') &&
        error.patternProblem !== undefined &&
        !patternProblems.some((reason) => reason === error.patternProblem)) ||
      (Object.hasOwn(error, 'path') && error.path !== undefined && typeof error.path !== 'string') ||
      (Object.hasOwn(error, 'dependencyPath') &&
        error.dependencyPath !== undefined &&
        typeof error.dependencyPath !== 'string') ||
      (Object.hasOwn(error, 'phase') &&
        error.phase !== undefined &&
        (typeof error.phase !== 'string' || !validPhases.has(error.phase))) ||
      (Object.hasOwn(error, 'rowKey') && error.rowKey !== undefined && typeof error.rowKey !== 'string') ||
      (Object.hasOwn(error, 'dependencyChain') &&
        error.dependencyChain !== undefined &&
        (!list(error.dependencyChain) || error.dependencyChain.some((entry) => typeof entry !== 'string')))
    )
      reject('stateOrder', path);
  }

  const present = new Set<string>();
  const requirePresent = (path: string) => {
    if (!present.has(path)) reject('statePresence', path);
  };
  let previous = '';
  for (const path of state.presentContainers) {
    if (typeof path !== 'string' || path <= previous || !possible.has(path)) reject('statePresence', path);
    eachParent(path, requirePresent);
    present.add(path);
    previous = path;
  }
  for (const path of required) requirePresent(path);
  return { present, slots, partial };
}
