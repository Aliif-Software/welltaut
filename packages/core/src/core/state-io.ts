import { ErrorCode } from '../constants';
import { declaredItemSchema, normalizeWildcardPath } from './collection-template';
import { WtProtocolError } from './errors';
import type {
  CollectionRowEntry,
  WtField,
  WtSchema,
  EngineValue,
  EvalError,
  ExportedEngineState,
  FieldExplanation,
  FieldValidationRule,
  ValueNode,
} from './model';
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
      `Imported rowKey "${key}" sequence exceeds safe integer range`,
    );
  }
  return sequence;
}

/** Build a serializable state snapshot from blackboard value and error nodes. */
export function buildExportedState(
  snapshot: Readonly<Record<string, ValueNode>>,
  schemaVersion?: string,
  rowKeys?: Readonly<Record<string, readonly CollectionRowEntry[]>>,
): ExportedEngineState {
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
      setOwnProperty(errors, path, cloneEvalError(node.error));
    }
  }
  const state: ExportedEngineState = { version: 1, values, errors };
  if (schemaVersion !== undefined) {
    state.schemaVersion = schemaVersion;
  }
  if (rowKeys && Object.keys(rowKeys).length > 0) {
    const exportedRowKeys: Record<string, readonly CollectionRowEntry[]> = {};
    for (const [path, entries] of Object.entries(rowKeys)) {
      setOwnProperty(
        exportedRowKeys,
        path,
        entries.map((entry) => ({ key: entry.key, index: entry.index })),
      );
    }
    state.rowKeys = exportedRowKeys;
  }
  return state;
}

/** Compute the maximum collection index referenced per collection path in an exported state. */
export function neededCollectionMaxIndex(state: ExportedEngineState): Map<string, number> {
  const needed = new Map<string, number>();
  const allPaths = [...Object.keys(state.values), ...Object.keys(state.errors)];
  for (const path of allPaths) {
    const match = path.match(/^(.+)\[(0|[1-9]\d*)\]\./);
    const collectionPath = match?.[1];
    const indexText = match?.[2];
    if (!collectionPath || !indexText) continue;
    const index = parseInt(indexText, 10);
    const prev = needed.get(collectionPath) ?? -1;
    if (index > prev) needed.set(collectionPath, index);
  }
  return needed;
}

export function isCanonicalRowIndexToken(rawToken: string): boolean {
  return /^(?:0|[1-9]\d*)$/.test(rawToken);
}

interface SnapshotRowSegment {
  readonly collectionPath: string;
  readonly index: number;
}

/** Validate the whole path before letting a valid prefix contribute a parent row. */
export function snapshotRowSegments(
  schema: Readonly<WtSchema>,
  path: string,
): SnapshotRowSegment[] | undefined {
  if (
    (path.startsWith('.') || path.endsWith('.') || path.includes('..')) &&
    !Object.hasOwn(schema, path)
  )
    return undefined;
  const rows: SnapshotRowSegment[] = [];
  let fields = schema;
  let offset = 0;
  let parentCount = 0;
  let unmatchedBracket = false;
  // Match complete row separators first. Stray brackets (including a truncated
  // index or a trailing wildcard) require a literal declaration in the schema.
  for (const match of path.matchAll(/\[(0|[1-9]\d*)\]\.(?=.)|[[\]]/g)) {
    if (match[1] === undefined) {
      unmatchedBracket = true;
      continue;
    }
    const collectionPath = path.slice(0, match.index);
    if (!collectionPath || collectionPath.endsWith('.')) {
      unmatchedBracket = true;
      continue;
    }
    const template = declaredItemSchema(fields, path.slice(offset, match.index));
    const nested = Object.hasOwn(schema, collectionPath)
      ? schema[collectionPath]?.collection?.itemSchema
      : template;
    if (nested === undefined) {
      // A flat root can have inferred parents. Below a real collection, keep missing
      // parents until a complete name in the item schema proves the brackets literal.
      if (parentCount > 0) rows.push({ collectionPath, index: Number(match[1]) });
      continue;
    }
    if (template) rows.length = parentCount;
    fields = nested;
    offset = match.index + match[0].length;
    unmatchedBracket = false;
    rows.push({ collectionPath, index: Number(match[1]) });
    parentCount = rows.length;
    if (path.includes('[', offset) && Object.hasOwn(fields, path.slice(offset))) break;
  }
  if (unmatchedBracket && Object.hasOwn(schema, path) === false) return undefined;
  return rows;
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
    const match = path.match(/^(.+)\[(0|[1-9]\d*)\]\./);
    const collectionPath = match?.[1];
    const indexText = match?.[2];
    if (!collectionPath || !indexText) continue;
    const index = parseInt(indexText, 10);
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

/** List sorted concrete item indices currently materialized for a collection in the schema. */
export function existingCollectionIndices(schema: WtSchema, collectionPath: string): number[] {
  const prefix = `${collectionPath}[`;
  const existing = new Set<number>();
  for (const schemaPath of Object.keys(schema)) {
    if (!schemaPath.startsWith(prefix)) continue;
    const m = schemaPath.slice(prefix.length).match(/^(0|[1-9]\d*)\]\./);
    if (m?.[1]) existing.add(Number(m[1]));
  }
  return Array.from(existing).sort((a, b) => a - b);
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
  const normalized = normalizeWildcardPath(path);
  const dependents: string[] = [];
  for (const c of compiled) {
    if (c.dependencies.includes(path) || c.dependencies.includes(normalized)) {
      dependents.push(c.path);
    }
  }
  return dependents;
}
