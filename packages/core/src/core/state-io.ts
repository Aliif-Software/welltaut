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

export function collectBracketedIndices(path: string): Array<{
  readonly collectionPath: string;
  readonly rawToken: string;
}> {
  const segments: Array<{ readonly collectionPath: string; readonly rawToken: string }> = [];
  for (const match of path.matchAll(/\[([^[\]]*)\](?=\.)/g)) {
    if (match.index === undefined || match[1] === undefined) continue;
    const collectionPath = path.slice(0, match.index);
    if (collectionPath.length > 0) {
      segments.push({ collectionPath, rawToken: match[1] });
    }
  }
  return segments;
}

export function collectAllPresentCollectionIndices(
  state: ExportedEngineState,
): Map<string, Set<number>> {
  const present = new Map<string, Set<number>>();
  const allPaths = [...Object.keys(state.values), ...Object.keys(state.errors)];
  for (const path of allPaths) {
    for (const { collectionPath, rawToken } of collectBracketedIndices(path)) {
      if (!isCanonicalRowIndexToken(rawToken)) continue;
      const index = Number(rawToken);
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
      if (entries.length === 0) continue;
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
  const normalized = path.replace(/\[\d+\]/g, '[*]');
  const dependents: string[] = [];
  for (const c of compiled) {
    if (c.dependencies.includes(path) || c.dependencies.includes(normalized)) {
      dependents.push(c.path);
    }
  }
  return dependents;
}
