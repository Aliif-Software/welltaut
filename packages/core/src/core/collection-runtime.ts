import { ErrorCode } from '../constants';
import { type DependencyGraph } from '../graph/dependency-graph';
import type { CollectionRowRegistry } from './collection-rows';
import { WtProtocolError } from './errors';
import type { AppendItemCommand, WtField, WtSchema, EngineValue, IBlackboard, RemoveItemCommand } from './model';
import { normalizeToWildcard, ROW_WILDCARD } from './path';
import { existingCollectionIndices as listCollectionIndices } from './state-io';
import { setOwnProperty, type TransactionCoordinator } from './transaction';
import type { CompiledField } from './visibility-runtime';
export { CollectionRowRegistry, type NestedCollectionRowBackup } from './collection-rows';
export { listCollectionIndices };

/** Collect all wildcard dependency keys (`items[*]`, `items[*].field`, and nested wildcards) under a collection. */
export function collectCollectionWildcardKeys(
  schema: Readonly<WtSchema>,
  collectionPath: string,
  normalizedRoot: string,
): string[] {
  const keys: string[] = [`${normalizedRoot}[*]`];
  if (collectionPath !== normalizedRoot) {
    keys.push(`${collectionPath}[*]`);
  }
  const collectionField = Object.hasOwn(schema, collectionPath) ? schema[collectionPath] : undefined;
  const itemSchema = collectionField?.collection?.itemSchema;
  if (!itemSchema) return keys;

  const visit = (prefix: string, fields: Record<string, WtField>): void => {
    for (const [name, field] of Object.entries(fields)) {
      const wildcardPath = `${prefix}.${name}`;
      keys.push(wildcardPath);
      if (field.collection?.itemSchema) {
        keys.push(`${wildcardPath}[*]`);
        visit(`${wildcardPath}[*]`, field.collection.itemSchema);
      }
    }
  };

  visit(`${normalizedRoot}[*]`, itemSchema);
  if (collectionPath !== normalizedRoot) {
    visit(`${collectionPath}[*]`, itemSchema);
  }
  return keys;
}

/** Materialize a new collection item index in schema, compile fields, and stage values. */
export function executeAppendCollectionItem(
  command: AppendItemCommand,
  schema: WtSchema,
  compiledFields: ReadonlyMap<string, CompiledField>,
  dependencyGraph: DependencyGraph,
  transactionCoordinator: TransactionCoordinator,
  compileField: (path: string, field: WtField, initializeValue: boolean, initialValueOverride?: EngineValue) => void,
  scheduleField: (path: string) => void,
  nextIndex: number,
  applyDefaults: boolean,
  onRowMaterialized?: (index: number) => void,
  wildcardConcretePaths?: ReadonlyMap<string, ReadonlySet<string>>,
  onPathInserted?: (path: string) => void,
): { index: number; paths: string[] } {
  const collectionField = Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
  if (!collectionField?.collection?.itemSchema) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: No collection schema defined at "${command.path}"`,
    );
  }

  const itemSchema = collectionField.collection.itemSchema;
  const overrides = command.payload || {};

  for (const [fieldName, fieldDef] of Object.entries(itemSchema)) {
    if (!Object.hasOwn(overrides, fieldName)) continue;
    if (fieldDef.group === true) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        `Cannot write scalar override to object group field "${command.path}[${nextIndex}].${fieldName}"`,
      );
    }
    if (fieldDef.rule !== undefined) {
      throw new WtProtocolError(
        ErrorCode.ReadOnlyComputedField,
        `Cannot write override to computed field "${command.path}[${nextIndex}].${fieldName}"`,
      );
    }
  }

  const newFields: Array<{ path: string; field: WtField; fieldName: string }> = [];
  for (const [fieldName, fieldDef] of Object.entries(itemSchema)) {
    const itemPath = `${command.path}[${nextIndex}].${fieldName}`;
    // An explicit sparse index can already contain a patched container or scalar.
    if (Object.hasOwn(schema, itemPath)) continue;
    // Keep field.value as the schema default so Reset and importState() do not treat creation overrides as schema defaults.
    const newField: WtField = { ...fieldDef };

    setOwnProperty(schema, itemPath, newField);
    onPathInserted?.(itemPath);
    newFields.push({ path: itemPath, field: newField, fieldName });
  }

  for (const { path, field, fieldName } of newFields) {
    const initialOverride =
      field.collection === undefined && Object.hasOwn(overrides, fieldName) ? overrides[fieldName] : undefined;
    // Replay retains the declared default for future resets without staging a temporary value.
    const initializeValue = initialOverride !== undefined || applyDefaults;
    compileField(path, field, initializeValue, initialOverride);
  }

  // Every field in one materialized row shares a canonical column prefix.
  const prefix = normalizeToWildcard(command.path) + ROW_WILDCARD + '.';
  const newPaths = newFields.map(({ path, fieldName }) => {
    dependencyGraph.addWildcardEdge(prefix + fieldName, path);
    return path;
  });
  if (wildcardConcretePaths) {
    for (const path of newPaths) {
      dependencyGraph.wireWildcardEdgesForTarget(path, wildcardConcretePaths);
    }
  }

  onRowMaterialized?.(nextIndex);

  for (const path of newPaths) {
    const field = compiledFields.get(path);
    if (field?.ruleAST?.ok || field?.visibilityAST?.ok) scheduleField(path);
    // The committed path may still belong to a row removed earlier in this batch.
    const node = transactionCoordinator.getPendingNode(path);
    if (node) {
      transactionCoordinator.stageNode(path, node, true);
    }
  }

  return { index: nextIndex, paths: newPaths };
}

/**
 * Collect all materialized schema paths belonging to a concrete collection row, including nested descendants. Flat
 * collections run in O(|itemSchema|); nested collections use `rowRegistry` when available to walk only descendants of
 * that row instead of scanning the full schema.
 */
export function collectCollectionRowPaths(
  schema: Readonly<WtSchema>,
  collectionPath: string,
  index: number,
  rowRegistry: CollectionRowRegistry,
  includeDescendants = true,
): string[] {
  const itemSchema = Object.hasOwn(schema, collectionPath) ? schema[collectionPath]?.collection?.itemSchema : undefined;
  if (!itemSchema) return [];

  const paths: string[] = [];
  const seen = new Set<string>();
  const nestedCollections: string[] = [];
  for (const [fieldName, fieldDef] of Object.entries(itemSchema)) {
    const itemPath = `${collectionPath}[${index}].${fieldName}`;
    if (!Object.hasOwn(schema, itemPath)) continue;
    paths.push(itemPath);
    seen.add(itemPath);
    if (fieldDef.collection?.itemSchema) {
      nestedCollections.push(itemPath);
    }
  }

  const rowPrefix = `${collectionPath}[${index}].`;
  for (const path of rowRegistry.adHocPaths(rowPrefix)) {
    if (!seen.has(path)) {
      seen.add(path);
      paths.push(path);
    }
  }

  if (!includeDescendants || nestedCollections.length === 0) {
    return paths;
  }

  for (const nestedPath of nestedCollections) {
    for (const row of rowRegistry.getRows(nestedPath)) {
      for (const descPath of collectCollectionRowPaths(schema, nestedPath, row.index, rowRegistry)) {
        if (!seen.has(descPath)) {
          paths.push(descPath);
          seen.add(descPath);
        }
      }
    }
  }
  return paths;
}

/**
 * Remove all fields for a collection item index (including materialized nested descendants) from schema, graph, and
 * stage deletions. Returns removed field paths.
 */
export function executeRemoveCollectionItem(
  command: RemoveItemCommand,
  schema: WtSchema,
  dependencyGraph: DependencyGraph,
  blackboard: IBlackboard,
  transactionCoordinator: TransactionCoordinator,
  targetPaths: readonly string[],
): string[] {
  const collectionField = Object.hasOwn(schema, command.path) ? schema[command.path] : undefined;
  if (!collectionField?.collection?.itemSchema) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: No collection schema defined at "${command.path}"`,
    );
  }

  const removedPaths: string[] = [];

  for (const itemPath of targetPaths) {
    if (!Object.hasOwn(schema, itemPath)) continue;
    removedPaths.push(itemPath);
    dependencyGraph.unregister(itemPath);
    delete schema[itemPath];
    if (!transactionCoordinator.isActive()) {
      blackboard.delete(itemPath);
    }
  }

  if (removedPaths.length === 0) return removedPaths;

  for (const path of removedPaths) {
    transactionCoordinator.stageDeletion(path, true);
  }
  return removedPaths;
}
