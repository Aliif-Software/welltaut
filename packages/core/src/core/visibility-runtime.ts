import { ErrorCode } from '../constants';
import { wildcardMatcher } from '../graph/dependency-graph';
import type { ParseResult } from '../parser/ast';
import type { Evaluator } from '../parser/evaluator';
import {
  HiddenValueBehavior,
  type WtField,
  type WtSchema,
  type EvalError,
  type ValueNode,
} from './model';
import {
  wildcardColumn,
  selectedWildcard,
  type RowScope,
  rowScopeForPath,
  type RowSegment,
  innermostRowOwner,
  ROW_WILDCARD,
} from './path';
import type { PositionReaders } from './position-readers';
import type { ExpressionBindings, PositionBinding } from './schema-analyzer';
import { canonicalizeSingleDependency, indexedArrayBase } from './schema-validator';
import { cloneEvalError, evalErrorsEqual, setOwnProperty } from './transaction';

export interface CompiledField {
  path: string;
  rowScope?: RowScope;
  field: WtField;
  ruleAST?: ParseResult;
  visibilityAST?: ParseResult;
  dependencies: string[];
  validationPositions?: readonly PositionBinding[];
  ruleBindings?: ExpressionBindings;
  visibilityBindings?: ExpressionBindings;
}

export type VisibilityEvaluatorResolver = (compiled: CompiledField) => Evaluator;

/** Bind `$index`, `$item.index`, and ancestor `$parent*.index` entries for a concrete item path. */
export function bindRowIndexAliases(
  indexMatches: readonly RowSegment[],
  context: Record<string, ValueNode>,
): void {
  if (indexMatches.length === 0) return;

  for (let level = indexMatches.length - 2; level >= 0; level--) {
    const match = indexMatches[level];
    if (!match) continue;
    const alias =
      level === indexMatches.length - 2 ? '$parent' : `$parent${indexMatches.length - 1 - level}`;
    context[`${alias}.index`] = { kind: 'value', value: match.index };
  }

  const innermost = indexMatches[indexMatches.length - 1];
  if (innermost) {
    const idx = innermost.index;
    context['$index'] = { kind: 'value', value: idx };
    context['$item.index'] = { kind: 'value', value: idx };
  }
}

/**
 * Build a scoped evaluation context reading only the declared dependencies of `path`, preserving
 * row index aliases, sibling/ancestor short names, and indexed wildcard concrete paths.
 */
export function buildScopedEvaluationContextForPath(params: {
  readonly path: string;
  readonly scope: RowScope;
  readonly bindings: ExpressionBindings;
  readonly positions?: PositionReaders;
  readonly schema: Readonly<WtSchema>;
  readonly hasCustomRegistry: boolean;
  readonly wildcardConcretePaths: ReadonlyMap<string, ReadonlySet<string>>;
  readonly getRowKeys: (collectionPattern: string) => string[];
  readonly readNode: (concretePath: string) => ValueNode | undefined;
}): Record<string, ValueNode> {
  const { path, bindings, schema, wildcardConcretePaths, readNode } = params;
  const context: Record<string, ValueNode> = Object.create(null) as Record<string, ValueNode>;
  const { indices, itemPrefix } = params.scope;
  if (bindings.needsRowIndex) bindRowIndexAliases(indices, context);
  if (bindings.positions) {
    for (const { name, owner } of bindings.positions) {
      const rank = params.positions?.position(owner);
      if (rank !== undefined) context[name] = { kind: 'value', value: rank };
    }
  }

  for (let i = 0; i < bindings.names.length; i++) {
    const rawDep = bindings.names[i];
    const resolved = bindings.paths[i];
    if (rawDep === undefined || resolved === undefined) continue;
    if (resolved.endsWith(ROW_WILDCARD)) {
      context[rawDep] = {
        kind: 'value',
        value: params.getRowKeys(resolved.slice(0, -ROW_WILDCARD.length)),
      };
      continue;
    }
    if (rawDep.includes(ROW_WILDCARD)) {
      const resolvedWildcard = resolved;
      const normalizedWildcard = wildcardColumn(resolvedWildcard);
      const concretePaths = wildcardConcretePaths.get(normalizedWildcard);
      if (concretePaths) {
        const matcher =
          normalizedWildcard === resolvedWildcard ? null : wildcardMatcher(resolvedWildcard);
        const parentMatch =
          resolvedWildcard !== rawDep ? rawDep.match(/^(\$parent\d*\.)(.+)$/) : null;
        let aliasPrefix: string | null = null;
        let stripPrefix = '';
        if (parentMatch) {
          const parentToken = parentMatch[1] ?? '';
          const remainder = parentMatch[2] ?? '';
          if (resolvedWildcard.endsWith(remainder)) {
            stripPrefix = resolvedWildcard.slice(0, resolvedWildcard.length - remainder.length);
            aliasPrefix = parentToken;
          }
        } else if (
          resolvedWildcard !== rawDep &&
          itemPrefix !== undefined &&
          resolvedWildcard === `${itemPrefix}.${rawDep}`
        ) {
          stripPrefix = `${itemPrefix}.`;
          aliasPrefix = '';
        }
        // Custom lazy evaluators can provide their own scope. Keep those on
        // the same explicit matching path as standalone evaluation.
        const selected: string[] | undefined =
          !params.hasCustomRegistry && bindings.names.length === 1 && resolvedWildcard === rawDep
            ? []
            : undefined;
        for (const concretePath of concretePaths) {
          if (matcher !== null && !matcher(concretePath)) continue;
          const node = readNode(concretePath);
          if (node !== undefined) {
            if (aliasPrefix !== null && concretePath.startsWith(stripPrefix)) {
              context[`${aliasPrefix}${concretePath.slice(stripPrefix.length)}`] = node;
            } else {
              context[concretePath] = node;
              selected?.push(concretePath);
            }
          }
        }
        if (selected) selectedWildcard.set(context, { name: rawDep, paths: selected });
      }
      continue;
    }

    // The same concrete name can denote a different child when read as a relative path.
    const node = readNode(resolved);
    if (node !== undefined) {
      context[rawDep] = node;
      continue;
    }

    const arrayBaseKey = indexedArrayBase(rawDep);
    if (arrayBaseKey !== undefined) {
      // An unset declaration still shadows an array element, even when another dependency
      // brings the array itself into this context.
      if (Object.hasOwn(schema, resolved)) {
        context[rawDep] = {
          kind: 'error',
          error: {
            code: ErrorCode.EvalUndefinedRuntimeValue,
            message: `Property "${rawDep}" is undefined`,
          },
        };
        continue;
      }
      const resolvedBase = resolved.slice(0, -(rawDep.length - arrayBaseKey.length));
      const baseNode = readNode(resolvedBase);
      if (baseNode !== undefined) {
        context[arrayBaseKey] = baseNode;
        continue;
      }
    }

    const sepIdx = rawDep.search(/[.[]/);
    if (sepIdx > 0) {
      const rootKey = rawDep.slice(0, sepIdx);
      const resolvedRoot =
        itemPrefix !== undefined
          ? canonicalizeSingleDependency(path, rootKey, indices, itemPrefix, schema)
          : rootKey;
      const rootNode = readNode(resolvedRoot);
      if (rootNode !== undefined) {
        context[rootKey] = rootNode;
      }
    }
  }

  return context;
}

/**
 * Build an evaluation context snapshot merging pending changes, deletions, and collection sibling
 * short-name aliases for `col[i].field` paths.
 */
export function buildEvaluationContextForPath(
  path: string,
  snapshot: Readonly<Record<string, ValueNode>>,
  pendingContext: Readonly<Record<string, ValueNode>>,
  pendingDeletedPaths: ReadonlySet<string>,
): Record<string, ValueNode> {
  const context: Record<string, ValueNode> = { ...snapshot };

  if (pendingDeletedPaths.size > 0) {
    for (const deletedPath of pendingDeletedPaths) {
      delete context[deletedPath];
    }
  }
  if (Object.keys(pendingContext).length > 0) {
    Object.assign(context, pendingContext);
  }

  const { indices: indexMatches, itemPrefix } = rowScopeForPath(path);
  bindRowIndexAliases(indexMatches, context);
  if (indexMatches.length > 0) {
    if (itemPrefix) {
      const siblingPrefix = `${itemPrefix}.`;
      for (const [fullPath, node] of Object.entries(context)) {
        if (fullPath.startsWith(siblingPrefix)) {
          const shortName = fullPath.slice(siblingPrefix.length);
          context[shortName] = node;
        }
      }
    }

    for (let level = indexMatches.length - 2; level >= 0; level--) {
      const match = indexMatches[level];
      if (match === undefined) continue;
      const rowPrefix = `${path.slice(0, match.end)}.`;
      const alias =
        level === indexMatches.length - 2 ? '$parent' : `$parent${indexMatches.length - 1 - level}`;
      for (const [fullPath, node] of Object.entries(context)) {
        if (fullPath.startsWith(rowPrefix)) {
          const shortName = fullPath.slice(rowPrefix.length);
          context[`${alias}.${shortName}`] = node;
        }
      }
    }
  }

  return context;
}

/** Evaluate visibility for a single field path against a pre-built evaluation context. */
export function evaluateFieldVisibility(
  field: WtField | undefined,
  compiled: CompiledField | undefined,
  evaluator: Evaluator,
  context: Record<string, ValueNode>,
  resolveEvaluator?: VisibilityEvaluatorResolver,
  onError?: (error: EvalError) => void,
): boolean {
  if (!field?.visibility?.rule || !compiled?.visibilityAST?.ok) {
    return !field?.visibility?.rule;
  }

  const selected = resolveEvaluator ? resolveEvaluator(compiled) : evaluator;
  const evalResult = selected.evaluate(compiled.visibilityAST.node, context);
  if (!evalResult.ok) {
    onError?.(evalResult.error);
    return false;
  }
  if (typeof evalResult.value !== 'boolean') {
    onError?.({
      code: ErrorCode.EvalTypeMismatch,
      message: `Visibility rule expected boolean, got ${typeof evalResult.value}`,
    });
    return false;
  }
  return evalResult.value;
}

/**
 * Evaluate visibility for all fields in schema. Reuses `baseContext` for scalar paths and builds
 * per-item context for collection item paths (`col[i].field`) so sibling short names resolve.
 */
export function evaluateAllVisibility(
  schema: WtSchema,
  compiledFields: ReadonlyMap<string, CompiledField>,
  evaluator: Evaluator,
  baseContext: Record<string, ValueNode>,
  buildContextForPath: (path: string) => Record<string, ValueNode>,
  resolveEvaluator?: VisibilityEvaluatorResolver,
  onError?: (path: string, error: EvalError) => void,
): Record<string, boolean> {
  const result: Record<string, boolean> = {};

  for (const [path, field] of Object.entries(schema)) {
    const compiled = compiledFields.get(path);
    if (!field.visibility?.rule || !compiled?.visibilityAST?.ok) {
      result[path] = !field.visibility?.rule;
      continue;
    }

    const context = innermostRowOwner(path) ? buildContextForPath(path) : baseContext;
    result[path] = evaluateFieldVisibility(
      field,
      compiled,
      evaluator,
      context,
      resolveEvaluator,
      onError ? (err) => onError(path, err) : undefined,
    );
  }

  return result;
}

export interface VisibilityEvaluation {
  readonly visible: boolean;
  readonly error?: EvalError;
}

/**
 * Owns indexed `Omit` and `Reset` visibility path sets, committed `visibilityCache`, and
 * per-transaction `txVisibilityCache` memoization and invalidation.
 */
export class VisibilityStateStore {
  private omitPaths = new Set<string>();
  private resetPaths = new Set<string>();
  private readonly committedCache = new Map<string, VisibilityEvaluation>();
  private txCache: Map<string, VisibilityEvaluation> | null = null;

  clear(): void {
    this.omitPaths.clear();
    this.resetPaths.clear();
    this.committedCache.clear();
    this.txCache = null;
  }

  updateIndexes(path: string, compiled: CompiledField | undefined): void {
    this.omitPaths.delete(path);
    this.resetPaths.delete(path);
    if (!compiled?.visibilityAST?.ok) return;
    const onHide = compiled.field.visibility?.onHide;
    if (onHide === HiddenValueBehavior.Omit) {
      this.omitPaths.add(path);
    } else if (onHide === HiddenValueBehavior.Reset) {
      this.resetPaths.add(path);
    }
  }

  deletePathIndexes(path: string): void {
    this.omitPaths.delete(path);
    this.resetPaths.delete(path);
  }

  isOmitPath(path: string): boolean {
    return this.omitPaths.has(path);
  }

  isResetPath(path: string): boolean {
    return this.resetPaths.has(path);
  }

  hasResetPaths(): boolean {
    return this.resetPaths.size > 0;
  }

  getResetPaths(): ReadonlySet<string> {
    return this.resetPaths;
  }

  beginTransaction(): void {
    this.txCache = new Map();
  }

  endTransaction(): void {
    this.txCache = null;
  }

  clearTxCache(): void {
    this.txCache?.clear();
  }

  withTemporaryTxCache<T>(fn: () => T): T {
    const previous = this.txCache;
    this.txCache = new Map();
    try {
      return fn();
    } finally {
      this.txCache = previous;
    }
  }

  getTxCached(path: string): VisibilityEvaluation | undefined {
    return this.txCache?.get(path);
  }

  setTxCached(path: string, result: VisibilityEvaluation): void {
    this.txCache?.set(path, result);
  }

  hasTxCache(): boolean {
    return Boolean(this.txCache && this.txCache.size > 0);
  }

  invalidateTxFor(changedPath: string, dependents: Iterable<string>): void {
    if (!this.txCache || this.txCache.size === 0) return;
    this.txCache.delete(changedPath);
    for (const dependent of dependents) {
      this.txCache.delete(dependent);
    }
  }

  getCommitted(path: string): boolean | undefined {
    return this.committedCache.get(path)?.visible;
  }

  getError(path: string): EvalError | undefined {
    return this.committedCache.get(path)?.error;
  }

  *getErrors(): Iterable<readonly [string, EvalError]> {
    for (const [path, result] of this.committedCache) {
      if (result.error) yield [path, result.error];
    }
  }

  initializeCommitted(
    compiledFields: ReadonlyMap<string, CompiledField>,
    evaluateLive: (path: string) => VisibilityEvaluation,
  ): void {
    this.committedCache.clear();
    this.withTemporaryTxCache(() => {
      for (const [path, compiled] of compiledFields.entries()) {
        if (!compiled.visibilityAST?.ok) continue;
        this.committedCache.set(path, evaluateLive(path));
      }
    });
  }

  /**
   * Apply precomputed visibility cache updates after `transactionCoordinator.commit()` so
   * visibility evaluation runs while the transaction is still rollable.
   */
  prepareVisibilityCommit(
    affectedPaths: ReadonlySet<string>,
    deletedPaths: ReadonlySet<string>,
    schema: Readonly<WtSchema>,
    compiledFields: ReadonlyMap<string, CompiledField>,
    evaluateLive: (path: string) => VisibilityEvaluation,
  ): {
    readonly visibilityChanges: Record<string, boolean>;
    readonly visibilityErrorChanges: Record<string, EvalError | null>;
    readonly apply: () => void;
  } {
    const visibilityChanges: Record<string, boolean> = {};
    const visibilityErrorChanges: Record<string, EvalError | null> = {};
    const toDelete: string[] = [];
    const toSet: Array<readonly [string, VisibilityEvaluation]> = [];

    for (const path of deletedPaths) {
      if (!Object.hasOwn(schema, path)) {
        toDelete.push(path);
        if (this.getError(path)) setOwnProperty(visibilityErrorChanges, path, null);
      }
    }

    for (const path of affectedPaths) {
      if (!Object.hasOwn(schema, path)) continue;
      const field = schema[path];
      const compiled = compiledFields.get(path);
      const hasVisibilityRule = Boolean(field?.visibility?.rule && compiled?.visibilityAST?.ok);
      const hadCachedEntry = this.committedCache.has(path);
      const previous = this.committedCache.get(path);
      const prevVisible = previous?.visible ?? true;

      if (!hasVisibilityRule) {
        if (hadCachedEntry) {
          if (prevVisible === false) {
            setOwnProperty(visibilityChanges, path, true);
          }
          toDelete.push(path);
          if (previous?.error) setOwnProperty(visibilityErrorChanges, path, null);
        }
        continue;
      }

      const result = evaluateLive(path);
      if (prevVisible !== result.visible) {
        setOwnProperty(visibilityChanges, path, result.visible);
      }
      if (!evalErrorsEqual(previous?.error, result.error)) {
        setOwnProperty(
          visibilityErrorChanges,
          path,
          result.error ? cloneEvalError(result.error) : null,
        );
      }
      toSet.push([path, result]);
    }

    return {
      visibilityChanges,
      visibilityErrorChanges,
      apply: () => {
        for (const path of toDelete) {
          this.committedCache.delete(path);
        }
        for (const [path, result] of toSet) {
          this.committedCache.set(path, result);
        }
      },
    };
  }

  collectResetCandidates(
    affectedPaths: ReadonlySet<string> | undefined,
    stagedPendingPaths: Iterable<string>,
  ): Set<string> {
    const candidates = new Set<string>();
    if (!affectedPaths) {
      for (const path of this.resetPaths) candidates.add(path);
      return candidates;
    }
    for (const path of affectedPaths) {
      if (this.resetPaths.has(path)) {
        candidates.add(path);
      }
    }
    for (const path of stagedPendingPaths) {
      if (this.resetPaths.has(path)) {
        candidates.add(path);
      }
    }
    return candidates;
  }

  cloneOmitPaths(): Set<string> {
    return new Set(this.omitPaths);
  }

  cloneResetPaths(): Set<string> {
    return new Set(this.resetPaths);
  }

  restoreIndexes(omitPaths: ReadonlySet<string>, resetPaths: ReadonlySet<string>): void {
    this.omitPaths = new Set(omitPaths);
    this.resetPaths = new Set(resetPaths);
  }

  exportCommitted(): Map<string, VisibilityEvaluation> {
    return new Map(this.committedCache);
  }

  restoreCommitted(snapshot: ReadonlyMap<string, VisibilityEvaluation>): void {
    this.committedCache.clear();
    for (const [path, result] of snapshot) {
      this.committedCache.set(path, result);
    }
  }
}
