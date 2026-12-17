import { ErrorCode } from '../constants';
import { WtProtocolError } from './errors';
import type {
  WtField,
  WtSchema,
  EngineValue,
  EvalError,
  ExportedEngineState,
  EngineStateV2,
  FieldExplanation,
  FieldValidationRule,
  ValueNode,
} from './model';
import {
  innermostRowOwner,
  normalizeToWildcard,
  rowSegments,
  parseSnapshotRows,
  type RowSegment,
} from './path';
import { StateVersion } from './state-version';
import { cloneEvalError, cloneValue, setOwnProperty } from './transaction';

const MAX_ROW_KEY_DIGITS = String(Number.MAX_SAFE_INTEGER).length;

/** The final safe sequence is restorable even though no further key can follow it. */
export function importedRowKeySequence(key: string): number {
  const digits = key.match(/#(\d+)$/)?.[1];
  if (digits === undefined) return 0;
  const sequence = Number(digits);
  if (digits.length > MAX_ROW_KEY_DIGITS || Number.isSafeInteger(sequence) === false) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      'Imported row key sequence exceeds safe integer range.',
      { operation: 'importState', reason: 'stateOrder' },
    );
  }
  return sequence;
}

/** Build a serializable state snapshot from blackboard value and error nodes. */
export function buildExportedState(
  snapshot: Readonly<Record<string, ValueNode>>,
  schemaVersion?: string,
  rowKeys: EngineStateV2['rowKeys'] = {},
  order: EngineStateV2['order'] = {},
  presentContainers: readonly string[] = [],
): EngineStateV2 {
  const values: Record<string, EngineValue> = {};
  const errors: Record<string, EvalError> = {};
  for (const [path, node] of Object.entries(snapshot)) {
    if (node.kind === 'value') {
      setOwnProperty(
        values,
        path,
        Array.isArray(node.value) ? structuredClone(node.value) : node.value,
      );
    } else {
      // Keep the complete diagnostic, including patternProblem. Restore reevaluates rules.
      setOwnProperty(errors, path, cloneEvalError(node.error));
    }
  }
  const state: EngineStateV2 = {
    version: StateVersion.Ordered,
    values,
    errors,
    rowKeys,
    order,
    presentContainers,
  };
  if (schemaVersion !== undefined) state.schemaVersion = schemaVersion;
  return state;
}

/** Compute the maximum collection index referenced per collection path in an exported state. */
export function neededCollectionMaxIndex(state: ExportedEngineState): Map<string, number> {
  const needed = new Map<string, number>();
  const allPaths = [...Object.keys(state.values), ...Object.keys(state.errors)];
  for (const path of allPaths) {
    const owner = innermostRowOwner(path);
    if (owner === undefined) continue;
    const { collectionPath, index } = owner;
    const prev = needed.get(collectionPath) ?? -1;
    if (index > prev) needed.set(collectionPath, index);
  }
  return needed;
}

// A flat collection such as orders[0].items can exist without an orders template.
// Its inferred ancestors do not require materialization during snapshot restoration.
export function snapshotRowSegments(
  schema: Readonly<WtSchema>,
  path: string,
): RowSegment[] | undefined {
  const rows = parseSnapshotRows(path);
  if (rows === undefined) return undefined;
  const first = rows.findIndex(
    ({ collectionPath }) =>
      Object.hasOwn(schema, collectionPath) && schema[collectionPath]?.collection !== undefined,
  );
  return first < 0 ? [] : rows.slice(first);
}

export function collectAllPresentCollectionIndices(
  state: ExportedEngineState,
  schema: Readonly<WtSchema>,
): Map<string, Set<number>> {
  const present = new Map<string, Set<number>>();
  const allPaths = [...Object.keys(state.values), ...Object.keys(state.errors)];
  for (const path of allPaths) {
    const rows = snapshotRowSegments(schema, path);
    if (!rows) continue;
    for (const { collectionPath, index } of rows) {
      let bucket = present.get(collectionPath);
      if (!bucket) {
        bucket = new Set();
        present.set(collectionPath, bucket);
      }
      bucket.add(index);
    }
  }
  if (state.rowKeys) {
    for (const [collectionPath, entries] of Object.entries(state.rowKeys)) {
      if (entries.length === 0 || !snapshotRowSegments(schema, collectionPath)) continue;
      let bucket = present.get(collectionPath);
      if (!bucket) {
        bucket = new Set();
        present.set(collectionPath, bucket);
      }
      for (const entry of entries) {
        bucket.add(entry.index);
      }
    }
  }
  return present;
}

/** Collect the set of present indices per collection path from an exported state. */
export function presentCollectionIndices(state: ExportedEngineState): Map<string, Set<number>> {
  const present = new Map<string, Set<number>>();
  const allPaths = [...Object.keys(state.values), ...Object.keys(state.errors)];
  for (const path of allPaths) {
    const owner = innermostRowOwner(path);
    if (owner === undefined) continue;
    const { collectionPath, index } = owner;
    let bucket = present.get(collectionPath);
    if (!bucket) {
      bucket = new Set();
      present.set(collectionPath, bucket);
    }
    bucket.add(index);
  }
  if (state.rowKeys) {
    for (const [collectionPath, entries] of Object.entries(state.rowKeys)) {
      if (entries.length === 0) continue;
      let bucket = present.get(collectionPath);
      if (!bucket) {
        bucket = new Set();
        present.set(collectionPath, bucket);
      }
      for (const entry of entries) {
        if (Number.isInteger(entry.index) && entry.index >= 0) {
          bucket.add(entry.index);
        }
      }
    }
  }
  return present;
}

/** One pass includes implicit parents as well as concrete nested collections. */
export function schemaRowIndices(
  schema: Readonly<WtSchema>,
  roots?: Set<string>,
  savedRows?: ExportedEngineState['rowKeys'],
): Map<string, Set<number>> {
  const indices = new Map<string, Set<number>>();
  for (const path of Object.keys(schema)) {
    const segments = rowSegments(path);
    if (roots) {
      if (schema[path]?.collection) roots.add(path);
      // A flat declaration registers only its direct owner. A keyed
      // snapshot can also distinguish unkeyed ad hoc paths.
      const owner = segments.at(-1)?.collectionPath;
      if (owner && (!savedRows || Object.hasOwn(savedRows, owner))) roots.add(owner);
    }
    for (const { collectionPath, index } of segments) {
      let rows = indices.get(collectionPath);
      if (!rows) indices.set(collectionPath, (rows = new Set()));
      rows.add(index);
    }
  }
  return indices;
}

export function existingCollectionIndices(schema: WtSchema, collectionPath: string): number[] {
  return Array.from(schemaRowIndices(schema).get(collectionPath) ?? []).sort((a, b) => a - b);
}

export interface ExplainInput {
  path: string;
  field: WtField | undefined;
  dependencies: string[];
  dependents: string[];
  node: ValueNode | undefined;
  visible: boolean;
}

/** Assemble a FieldExplanation object from field metadata, dependencies, and current state. */
export function buildFieldExplanation(input: ExplainInput): FieldExplanation {
  const { path, field, dependencies, dependents, node, visible } = input;
  const validations: FieldValidationRule[] = field?.validations
    ? field.validations.map((v) => ({ ...v }))
    : [];

  const explanation: FieldExplanation = {
    path,
    exists: field !== undefined,
    dependencies: [...dependencies],
    dependents: [...dependents],
    visible,
    validations,
  };

  if (field?.rule !== undefined) explanation.rule = field.rule;
  if (field?.visibility?.rule !== undefined) explanation.visibilityRule = field.visibility.rule;
  if (node?.kind === 'value') explanation.value = cloneValue(node.value);
  if (node?.kind === 'error') explanation.error = cloneEvalError(node.error);

  return explanation;
}

/** Find compiled field paths that depend directly or via wildcard on the given path. */
export function findDependents(
  path: string,
  compiled: Iterable<{ path: string; dependencies: string[] }>,
): string[] {
  const normalized = normalizeToWildcard(path);
  const dependents: string[] = [];
  for (const c of compiled) {
    if (c.dependencies.includes(path) || c.dependencies.includes(normalized)) {
      dependents.push(c.path);
    }
  }
  return dependents;
}
