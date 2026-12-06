import { ErrorCode } from '../constants';
import { wildcardPatternToRegex } from '../graph/dependency-graph';
import type { ParseResult } from '../parser/ast';
import type { Evaluator } from '../parser/evaluator';
import {
  HiddenValueBehavior,
  type WtField,
  type WtSchema,
  type EvalError,
  type ValueNode,
} from './model';
import { canonicalizeSingleDependency } from './schema-validator';

export interface CompiledField {
  path: string;
  field: WtField;
  ruleAST?: ParseResult;
  visibilityAST?: ParseResult;
  dependencies: string[];
  rawRuleDependencies?: string[];
  rawVisibilityDependencies?: string[];
}

export type VisibilityEvaluatorResolver = (compiled: CompiledField) => Evaluator;

/** Bind `$index`, `$item.index`, and ancestor `$parent*.index` entries for a concrete item path. */
export function bindRowIndexAliases(
  path: string,
  context: Record<string, ValueNode>,
): RegExpMatchArray[] {
  const indexMatches = [...path.matchAll(/\[(\d+)\]/g)];
  if (indexMatches.length === 0) return indexMatches;

  for (let level = indexMatches.length - 2; level >= 0; level--) {
    const match = indexMatches[level];
    if (!match) continue;
    const alias =
      level === indexMatches.length - 2 ? '$parent' : `$parent${indexMatches.length - 1 - level}`;
    context[`${alias}.index`] = { kind: 'value', value: Number(match[1]) };
  }

  const innermost = indexMatches[indexMatches.length - 1];
  if (innermost) {
    const idx = Number(innermost[1]);
    context['$index'] = { kind: 'value', value: idx };
    context['$item.index'] = { kind: 'value', value: idx };
  }

  return indexMatches;
}

/**
 * Build a scoped evaluation context reading only the declared dependencies of `path`, preserving
 * row index aliases, sibling/ancestor short names, and indexed wildcard concrete paths.
 */
export function buildScopedEvaluationContextForPath(params: {
  readonly path: string;
  readonly rawDeps: readonly string[];
  readonly schema: Readonly<WtSchema>;
  readonly wildcardConcretePaths: ReadonlyMap<string, ReadonlySet<string>>;
  readonly readNode: (concretePath: string) => ValueNode | undefined;
}): Record<string, ValueNode> {
  const { path, rawDeps, schema, wildcardConcretePaths, readNode } = params;
  const context: Record<string, ValueNode> = Object.create(null) as Record<string, ValueNode>;
  const hasBrackets = path.includes('[');
  const indices = hasBrackets ? bindRowIndexAliases(path, context) : [];
  const itemPrefix = hasBrackets ? path.match(/^(.*\[\d+\])\.(.+)$/)?.[1] : undefined;

  for (const rawDep of rawDeps) {
    if (rawDep === '$index' || rawDep === '$item' || rawDep.startsWith('$item.')) {
      continue;
    }
    if (/^\$parent\d*\.index$/.test(rawDep)) {
      continue;
    }
    if (rawDep.includes('[*]')) {
      const resolvedWildcard = hasBrackets
        ? canonicalizeSingleDependency(path, rawDep, indices, itemPrefix, schema)
        : rawDep;
      const normalizedWildcard = resolvedWildcard.replace(/\[\d+\]/g, '[*]');
      const concretePaths = wildcardConcretePaths.get(normalizedWildcard);
      if (concretePaths) {
        const matcher =
          normalizedWildcard === resolvedWildcard ? null : wildcardPatternToRegex(resolvedWildcard);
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
        for (const concretePath of concretePaths) {
          if (matcher !== null && !matcher.test(concretePath)) continue;
          const node = readNode(concretePath);
          if (node !== undefined) {
            context[concretePath] = node;
            if (aliasPrefix !== null && concretePath.startsWith(stripPrefix)) {
              context[`${aliasPrefix}${concretePath.slice(stripPrefix.length)}`] = node;
            }
          }
        }
      }
      continue;
    }

    const concretePath = hasBrackets
      ? canonicalizeSingleDependency(path, rawDep, indices, itemPrefix, schema)
      : rawDep;
    const node = readNode(concretePath);
    if (node !== undefined) {
      context[rawDep] = node;
      if (concretePath !== rawDep) {
        context[concretePath] = node;
      }
      continue;
    }

    const bracketIdx = rawDep.indexOf('[');
    if (bracketIdx > 0) {
      const arrayBaseKey = rawDep.slice(0, bracketIdx);
      const resolvedBase = hasBrackets
        ? canonicalizeSingleDependency(path, arrayBaseKey, indices, itemPrefix, schema)
        : arrayBaseKey;
      const baseNode = readNode(resolvedBase);
      if (baseNode !== undefined) {
        context[arrayBaseKey] = baseNode;
        if (resolvedBase !== arrayBaseKey) {
          context[resolvedBase] = baseNode;
        }
        continue;
      }
    }

    const sepIdx = rawDep.search(/[.[]/);
    if (sepIdx > 0) {
      const rootKey = rawDep.slice(0, sepIdx);
      const resolvedRoot = hasBrackets
        ? canonicalizeSingleDependency(path, rootKey, indices, itemPrefix, schema)
        : rootKey;
      const rootNode = readNode(resolvedRoot);
      if (rootNode !== undefined) {
        context[rootKey] = rootNode;
        if (resolvedRoot !== rootKey) {
          context[resolvedRoot] = rootNode;
        }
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

  const indexMatches = bindRowIndexAliases(path, context);
  if (indexMatches.length > 0) {
    const itemMatch = path.match(/^(.*\[\d+\])\.(.+)$/);
    const itemPrefix = itemMatch?.[1];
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
      if (!match || match.index === undefined) continue;
      const rowPrefix = `${path.slice(0, match.index + match[0].length)}.`;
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

    const context = /\[\d+\]\./.test(path) ? buildContextForPath(path) : baseContext;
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

/**
 * Owns indexed `Omit` and `Reset` visibility path sets, committed `visibilityCache`, and
 * per-transaction `txVisibilityCache` memoization and invalidation.
 */
export class VisibilityStateStore {
  private omitPaths = new Set<string>();
  private resetPaths = new Set<string>();
  private readonly committedCache = new Map<string, boolean>();
  private txCache: Map<string, boolean> | null = null;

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

  getTxCached(path: string): boolean | undefined {
    return this.txCache?.get(path);
  }

  setTxCached(path: string, visible: boolean): void {
    this.txCache?.set(path, visible);
  }

  invalidateTxFor(changedPath: string, dependents: Iterable<string>): void {
    if (!this.txCache || this.txCache.size === 0) return;
    this.txCache.delete(changedPath);
    for (const dependent of dependents) {
      this.txCache.delete(dependent);
    }
  }

  getCommitted(path: string): boolean | undefined {
    return this.committedCache.get(path);
  }

  initializeCommitted(
    compiledFields: ReadonlyMap<string, CompiledField>,
    evaluateLive: (path: string) => boolean,
  ): void {
    this.committedCache.clear();
    this.withTemporaryTxCache(() => {
      for (const [path, compiled] of compiledFields.entries()) {
        if (!compiled.visibilityAST?.ok) continue;
        this.committedCache.set(path, evaluateLive(path));
      }
    });
  }

  computeVisibilityChanges(
    affectedPaths: ReadonlySet<string>,
    deletedPaths: ReadonlySet<string>,
    schema: Readonly<WtSchema>,
    compiledFields: ReadonlyMap<string, CompiledField>,
    evaluateLive: (path: string) => boolean,
    commitToCache: boolean,
  ): Record<string, boolean> {
    const visibilityChanges: Record<string, boolean> = {};

    if (commitToCache) {
      for (const path of deletedPaths) {
        if (!Object.hasOwn(schema, path)) {
          this.committedCache.delete(path);
        }
      }
    }

    for (const path of affectedPaths) {
      if (!Object.hasOwn(schema, path)) continue;
      const field = schema[path];
      const compiled = compiledFields.get(path);
      const hasVisibilityRule = Boolean(field?.visibility?.rule && compiled?.visibilityAST?.ok);
      const hadCachedEntry = this.committedCache.has(path);
      const prevVisible = hadCachedEntry ? this.committedCache.get(path) : true;

      if (!hasVisibilityRule) {
        if (hadCachedEntry) {
          if (prevVisible === false) {
            visibilityChanges[path] = true;
          }
          if (commitToCache) {
            this.committedCache.delete(path);
          }
        }
        continue;
      }

      const nextVisible = evaluateLive(path);
      if (prevVisible !== nextVisible) {
        if (path === '__proto__') {
          Object.defineProperty(visibilityChanges, path, {
            value: nextVisible,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        } else {
          visibilityChanges[path] = nextVisible;
        }
      }
      if (commitToCache) {
        this.committedCache.set(path, nextVisible);
      }
    }

    return visibilityChanges;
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
    evaluateLive: (path: string) => boolean,
  ): {
    readonly visibilityChanges: Record<string, boolean>;
    readonly apply: () => void;
  } {
    const visibilityChanges: Record<string, boolean> = {};
    const toDelete: string[] = [];
    const toSet: Array<readonly [string, boolean]> = [];

    for (const path of deletedPaths) {
      if (!Object.hasOwn(schema, path)) {
        toDelete.push(path);
      }
    }

    for (const path of affectedPaths) {
      if (!Object.hasOwn(schema, path)) continue;
      const field = schema[path];
      const compiled = compiledFields.get(path);
      const hasVisibilityRule = Boolean(field?.visibility?.rule && compiled?.visibilityAST?.ok);
      const hadCachedEntry = this.committedCache.has(path);
      const prevVisible = hadCachedEntry ? this.committedCache.get(path) : true;

      if (!hasVisibilityRule) {
        if (hadCachedEntry) {
          if (prevVisible === false) {
            visibilityChanges[path] = true;
          }
          toDelete.push(path);
        }
        continue;
      }

      const nextVisible = evaluateLive(path);
      if (prevVisible !== nextVisible) {
        visibilityChanges[path] = nextVisible;
      }
      toSet.push([path, nextVisible]);
    }

    return {
      visibilityChanges,
      apply: () => {
        for (const path of toDelete) {
          this.committedCache.delete(path);
        }
        for (const [path, visible] of toSet) {
          this.committedCache.set(path, visible);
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

  exportCommitted(): Map<string, boolean> {
    return new Map(this.committedCache);
  }

  restoreCommitted(snapshot: ReadonlyMap<string, boolean>): void {
    this.committedCache.clear();
    for (const [path, visible] of snapshot) {
      this.committedCache.set(path, visible);
    }
  }
}
