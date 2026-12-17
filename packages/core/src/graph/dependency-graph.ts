import { AstNodeType, ErrorCode } from '../constants';
import { WtProtocolError } from '../core/errors';
import { normalizeToWildcard, ROW_WILDCARD, wildcardPatternToRegex } from '../core/path';
import { ASTNode } from '../parser/ast';

export interface IDependencyGraph {
  register(target: string, dependencies: string[]): void;
  unregister(target: string): void;
  getExecutionPlan(changedPaths: string[]): string[];
  resetDynamic(): void;
  hasPath(path: string): boolean;
  getDependencies(path: string): string[];
  getDependents(path: string): string[];
}

export { wildcardPatternToRegex };

// Internal access for precision and template checks. Keep the graph's public entry point unchanged.
export const INDEXED_DEPENDENCIES = Symbol('indexedDependencies');

export class DependencyGraph implements IDependencyGraph {
  // Static dependencies (known at compile time): target -> static deps
  private staticEdges = new Map<string, Set<string>>();

  // Incremental reverse index for static edges: dep -> targets
  private staticReverseEdges = new Map<string, Set<string>>();
  private wildcardStaticKeyCount = 0;

  // Only retain paths owned by a reverse edge. An arbitrary getDependents query must
  // not grow the index, and a partially concrete bucket need not be the canonical key.
  private readonly normalizedPaths = new Map<string, string>();

  // Dynamic dependencies (runtime-expanded wildcards): target -> wildcardPath -> concretePaths
  private dynamicEdges = new Map<string, Map<string, Set<string>>>();

  // Incremental reverse index for dynamic edges: concreteDep -> (target -> refCount across buckets)
  private dynamicReverseEdges = new Map<string, Map<string, number>>();

  // Includes explicit references to rows that have not been materialized yet.
  private readonly indexedDependencies = new Set<string>();

  // Map fully-normalized wildcard keys (e.g. `groups[*].items[*].total`) to registered partially-concrete keys (e.g. `groups[0].items[*].total`)
  private partialWildcardKeys = new Map<string, Set<string>>();

  register(target: string, dependencies: string[]): void {
    this.unregister(target);

    const depSet = new Set(dependencies);
    this.staticEdges.set(target, depSet);

    for (const dep of depSet) this.addStaticReverseEdge(dep, target);
  }

  unregister(target: string): void {
    const prevStatic = this.staticEdges.get(target);
    if (prevStatic) {
      for (const dep of prevStatic) {
        this.removeStaticReverseEdge(dep, target);
      }
      this.staticEdges.delete(target);
    }

    this.clearDynamicForTarget(target);
  }

  getExecutionPlan(changedPaths: string[]): string[] {
    const inDegree = new Map<string, number>();
    const stack: string[] = [];

    for (const path of changedPaths) {
      if (!inDegree.has(path)) {
        inDegree.set(path, 0);
        stack.push(path);
      }
    }

    // Count incoming edges during discovery so a shared aggregate never scans
    // its entire wildcard column to find the inputs affected by this edit.
    const visitEdge = (target: string) => {
      const degree = inDegree.get(target);
      if (degree === undefined) stack.push(target);
      inDegree.set(target, (degree ?? 0) + 1);
    };
    while (stack.length > 0) {
      const current = stack.pop();
      if (current === undefined) break;

      const staticTargets = this.staticReverseEdges.get(current);
      if (staticTargets) {
        for (const target of staticTargets) visitEdge(target);
      }

      const dynamicTargets = this.dynamicReverseEdges.get(current);
      if (dynamicTargets) {
        for (const target of dynamicTargets.keys()) {
          if (!staticTargets?.has(target)) visitEdge(target);
        }
      }
    }

    return sortByInDegree(inDegree, this.staticReverseEdges, this.dynamicReverseEdges);
  }

  resetDynamic(): void {
    this.dynamicEdges.clear();
    this.dynamicReverseEdges.clear();
    this.normalizedPaths.clear();
  }

  clearDynamicEdgesForPrefix(prefix: string): void {
    for (const [target, buckets] of this.dynamicEdges) {
      for (const [wildcardPath, concretePaths] of buckets) {
        if (
          wildcardPath.startsWith(prefix) ||
          normalizeToWildcard(wildcardPath).startsWith(prefix)
        ) {
          for (const concretePath of concretePaths) {
            this.removeDynamicReverseEdge(concretePath, target);
          }
          buckets.delete(wildcardPath);
        }
      }
      if (buckets.size === 0) {
        this.dynamicEdges.delete(target);
      }
    }
  }

  clone(): DependencyGraph {
    const copy = new DependencyGraph();

    for (const [target, deps] of this.staticEdges) {
      copy.staticEdges.set(target, new Set(deps));
    }

    for (const [dep, targets] of this.staticReverseEdges) {
      copy.staticReverseEdges.set(dep, new Set(targets));
    }
    copy.wildcardStaticKeyCount = this.wildcardStaticKeyCount;
    for (const [path, key] of this.normalizedPaths) copy.normalizedPaths.set(path, key);

    for (const [target, buckets] of this.dynamicEdges) {
      const copiedBuckets = new Map<string, Set<string>>();
      for (const [wildcardPath, concretePaths] of buckets) {
        copiedBuckets.set(wildcardPath, new Set(concretePaths));
      }
      copy.dynamicEdges.set(target, copiedBuckets);
    }

    for (const [dep, targetCounts] of this.dynamicReverseEdges) {
      copy.dynamicReverseEdges.set(dep, new Map(targetCounts));
    }

    for (const dep of this.indexedDependencies) copy.indexedDependencies.add(dep);

    for (const [normalized, partials] of this.partialWildcardKeys) {
      copy.partialWildcardKeys.set(normalized, new Set(partials));
    }

    return copy;
  }

  hasPath(path: string): boolean {
    return this.staticEdges.has(path) || this.dynamicEdges.has(path);
  }

  getDependencies(path: string): string[] {
    const staticDeps = this.staticEdges.get(path);
    const dynamicBuckets = this.dynamicEdges.get(path);

    const all = new Set<string>();
    if (staticDeps) {
      for (const dep of staticDeps) all.add(dep);
    }
    if (dynamicBuckets) {
      for (const concretePaths of dynamicBuckets.values()) {
        for (const dep of concretePaths) all.add(dep);
      }
    }

    return Array.from(all);
  }

  getDependents(path: string): string[] {
    const dependents = new Set<string>();

    const staticTargets = this.staticReverseEdges.get(path);
    if (staticTargets) {
      for (const target of staticTargets) dependents.add(target);
    }

    const dynamicTargets = this.dynamicReverseEdges.get(path);
    if (dynamicTargets) {
      for (const target of dynamicTargets.keys()) dependents.add(target);
    }

    if (this.wildcardStaticKeyCount > 0 && path.includes('[')) {
      let normalized = this.normalizedPaths.get(path);
      if (normalized === undefined) {
        normalized = normalizeToWildcard(path);
        if (staticTargets) this.normalizedPaths.set(path, normalized);
      }
      if (normalized !== path) {
        const wildcardTargets = this.staticReverseEdges.get(normalized);
        if (wildcardTargets) {
          for (const target of wildcardTargets) dependents.add(target);
        }
        if (this.partialWildcardKeys.size > 0) {
          const partials = this.partialWildcardKeys.get(normalized);
          if (partials) {
            // Row membership has no concrete field suffix. Match its collection path.
            const end = path.endsWith(ROW_WILDCARD) ? -ROW_WILDCARD.length : undefined;
            const concrete = path.slice(0, end);
            for (const partialKey of partials) {
              if (wildcardPatternToRegex(partialKey.slice(0, end)).test(concrete) === false)
                continue;
              const partialTargets = this.staticReverseEdges.get(partialKey);
              if (partialTargets) {
                for (const target of partialTargets) dependents.add(target);
              }
            }
          }
        }
      }
    }

    return Array.from(dependents);
  }

  [INDEXED_DEPENDENCIES](): Iterable<string> {
    return this.indexedDependencies;
  }

  // Dynamic expansion for wildcards: replace full concrete bucket for all subscribers.
  replaceWildcardEdges(wildcardPath: string, concretePaths: string[]): void {
    this.replaceWildcardBucket(wildcardPath, concretePaths);
    if (this.partialWildcardKeys.size === 0) return;
    const partials = this.partialWildcardKeys.get(wildcardPath);
    if (!partials) return;
    for (const partialKey of partials) {
      const matcher = wildcardPatternToRegex(partialKey);
      this.replaceWildcardBucket(
        partialKey,
        concretePaths.filter((concretePath) => matcher.test(concretePath)),
      );
    }
  }

  // Incrementally add a single concrete wildcard edge in O(|subscribers|).
  addWildcardEdge(wildcardPath: string, concretePath: string): void {
    this.addWildcardEdgeForKey(wildcardPath, concretePath);
    if (this.partialWildcardKeys.size === 0) return;
    const partials = this.partialWildcardKeys.get(wildcardPath);
    if (!partials) return;
    for (const partialKey of partials) {
      if (wildcardPatternToRegex(partialKey).test(concretePath)) {
        this.addWildcardEdgeForKey(partialKey, concretePath);
      }
    }
  }

  // Incrementally remove a single concrete wildcard edge in O(|subscribers|).
  removeWildcardEdge(wildcardPath: string, concretePath: string): void {
    this.removeWildcardEdgeForKey(wildcardPath, concretePath);
    if (this.partialWildcardKeys.size === 0) return;
    const partials = this.partialWildcardKeys.get(wildcardPath);
    if (!partials) return;
    for (const partialKey of partials) {
      if (wildcardPatternToRegex(partialKey).test(concretePath)) {
        this.removeWildcardEdgeForKey(partialKey, concretePath);
      }
    }
  }

  private replaceWildcardBucket(wildcardKey: string, concretePaths: string[]): void {
    const targets = this.staticReverseEdges.get(wildcardKey);
    if (!targets || targets.size === 0) return;

    const nextConcrete = new Set(concretePaths);
    for (const target of targets) {
      let buckets = this.dynamicEdges.get(target);
      const prevBucket = buckets?.get(wildcardKey);
      if (prevBucket) {
        for (const oldDep of prevBucket) {
          this.removeDynamicReverseEdge(oldDep, target);
        }
      }

      if (nextConcrete.size === 0) {
        if (buckets) {
          buckets.delete(wildcardKey);
          if (buckets.size === 0) {
            this.dynamicEdges.delete(target);
          }
        }
        continue;
      }

      if (!buckets) {
        buckets = new Map<string, Set<string>>();
        this.dynamicEdges.set(target, buckets);
      }
      const copied = new Set(nextConcrete);
      buckets.set(wildcardKey, copied);
      for (const dep of copied) {
        this.addDynamicReverseEdge(dep, target);
      }
    }
  }

  // Wire dynamic edges for a single target's wildcard dependencies against existing concrete paths.
  wireWildcardEdgesForTarget(
    target: string,
    wildcardConcretePaths: ReadonlyMap<string, ReadonlySet<string>>,
  ): void {
    const dependencies = this.staticEdges.get(target);
    if (dependencies === undefined) return;
    for (const dep of dependencies) {
      if (!dep.includes('[*]')) continue;
      const normalized = normalizeToWildcard(dep);
      const concretePaths = wildcardConcretePaths.get(normalized);
      if (!concretePaths || concretePaths.size === 0) continue;
      const matcher = normalized === dep ? null : wildcardPatternToRegex(dep);
      for (const concretePath of concretePaths) {
        if (matcher !== null && !matcher.test(concretePath)) continue;
        this.addWildcardEdgeForTarget(target, dep, concretePath);
      }
    }
  }

  private addWildcardEdgeForTarget(
    target: string,
    wildcardKey: string,
    concretePath: string,
  ): void {
    let buckets = this.dynamicEdges.get(target);
    if (!buckets) {
      buckets = new Map<string, Set<string>>();
      this.dynamicEdges.set(target, buckets);
    }
    let bucket = buckets.get(wildcardKey);
    if (!bucket) {
      bucket = new Set<string>();
      buckets.set(wildcardKey, bucket);
    }
    if (!bucket.has(concretePath)) {
      bucket.add(concretePath);
      this.addDynamicReverseEdge(concretePath, target);
    }
  }

  private addWildcardEdgeForKey(wildcardKey: string, concretePath: string): void {
    const targets = this.staticReverseEdges.get(wildcardKey);
    if (!targets || targets.size === 0) return;

    for (const target of targets) {
      this.addWildcardEdgeForTarget(target, wildcardKey, concretePath);
    }
  }

  private removeWildcardEdgeForKey(wildcardKey: string, concretePath: string): void {
    const targets = this.staticReverseEdges.get(wildcardKey);
    if (!targets || targets.size === 0) return;

    for (const target of targets) {
      const buckets = this.dynamicEdges.get(target);
      const bucket = buckets?.get(wildcardKey);
      if (!bucket || !bucket.delete(concretePath)) continue;

      this.removeDynamicReverseEdge(concretePath, target);
      if (bucket.size === 0 && buckets) {
        buckets.delete(wildcardKey);
        if (buckets.size === 0) {
          this.dynamicEdges.delete(target);
        }
      }
    }
  }

  // Tarjan SCC algorithm for cycle detection
  detectCycles(): string[][] {
    const cycles: string[][] = [];
    const index = new Map<string, number>();
    const lowlink = new Map<string, number>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    let currentIndex = 0;

    const allNodes = new Set<string>();
    for (const [target, deps] of this.staticEdges) {
      allNodes.add(target);
      for (const dep of deps) allNodes.add(dep);
    }
    for (const [target, buckets] of this.dynamicEdges) {
      allNodes.add(target);
      for (const concretePaths of buckets.values()) {
        for (const dep of concretePaths) allNodes.add(dep);
      }
    }

    const hasSelfEdge = (node: string): boolean => {
      if (this.staticEdges.get(node)?.has(node)) return true;
      const buckets = this.dynamicEdges.get(node);
      if (!buckets) return false;
      for (const concretePaths of buckets.values()) {
        if (concretePaths.has(node)) return true;
      }
      return false;
    };

    const strongconnect = (node: string): void => {
      index.set(node, currentIndex);
      lowlink.set(node, currentIndex);
      currentIndex += 1;
      stack.push(node);
      onStack.add(node);

      const visitDep = (dep: string): void => {
        if (!index.has(dep)) {
          strongconnect(dep);
          const nodeLow = lowlink.get(node);
          const depLow = lowlink.get(dep);
          if (nodeLow !== undefined && depLow !== undefined && depLow < nodeLow) {
            lowlink.set(node, depLow);
          }
        } else if (onStack.has(dep)) {
          const nodeLow = lowlink.get(node);
          const depIdx = index.get(dep);
          if (nodeLow !== undefined && depIdx !== undefined && depIdx < nodeLow) {
            lowlink.set(node, depIdx);
          }
        }
      };

      const deps = this.staticEdges.get(node);
      if (deps) {
        for (const dep of deps) {
          visitDep(dep);
        }
      }

      const dynamicBuckets = this.dynamicEdges.get(node);
      if (dynamicBuckets) {
        for (const concretePaths of dynamicBuckets.values()) {
          for (const dep of concretePaths) {
            visitDep(dep);
          }
        }
      }

      if (lowlink.get(node) === index.get(node)) {
        const scc: string[] = [];
        while (stack.length > 0) {
          const popped = stack.pop();
          if (popped === undefined) break;
          onStack.delete(popped);
          scc.push(popped);
          if (popped === node) break;
        }

        // Detect cycles: SCC with > 1 node, or self-reference
        if (scc.length > 1) {
          cycles.push(scc);
        } else if (scc.length === 1) {
          const singleNode = scc[0];
          if (singleNode !== undefined && hasSelfEdge(singleNode)) {
            cycles.push(scc);
          }
        }
      }
    };

    for (const node of allNodes) {
      if (!index.has(node)) {
        strongconnect(node);
      }
    }

    return cycles;
  }

  private addStaticReverseEdge(dep: string, target: string): void {
    let targets = this.staticReverseEdges.get(dep);
    if (!targets) {
      targets = new Set<string>();
      this.staticReverseEdges.set(dep, targets);
      if (dep.includes('[')) this.indexedDependencies.add(dep);
      if (dep.includes('[*]')) {
        this.wildcardStaticKeyCount++;
        const normalized = normalizeToWildcard(dep);
        if (normalized !== dep) {
          let partials = this.partialWildcardKeys.get(normalized);
          if (!partials) {
            partials = new Set<string>();
            this.partialWildcardKeys.set(normalized, partials);
          }
          partials.add(dep);
        }
      }
    }
    targets.add(target);
  }

  private removeStaticReverseEdge(dep: string, target: string): void {
    const targets = this.staticReverseEdges.get(dep);
    if (!targets) return;
    targets.delete(target);
    if (targets.size === 0) {
      this.staticReverseEdges.delete(dep);
      this.indexedDependencies.delete(dep);
      if (!this.dynamicReverseEdges.has(dep)) this.normalizedPaths.delete(dep);
      if (dep.includes('[*]')) {
        this.wildcardStaticKeyCount--;
        const normalized = normalizeToWildcard(dep);
        if (normalized !== dep) {
          const partials = this.partialWildcardKeys.get(normalized);
          if (partials) {
            partials.delete(dep);
            if (partials.size === 0) {
              this.partialWildcardKeys.delete(normalized);
            }
          }
        }
      }
    }
  }

  private addDynamicReverseEdge(dep: string, target: string): void {
    let targetCounts = this.dynamicReverseEdges.get(dep);
    if (!targetCounts) {
      targetCounts = new Map<string, number>();
      this.dynamicReverseEdges.set(dep, targetCounts);
      // Incremental adds, bucket replacement and wiring an existing column all land here.
      this.normalizedPaths.set(dep, normalizeToWildcard(dep));
    }
    targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1);
  }

  private removeDynamicReverseEdge(dep: string, target: string): void {
    const targetCounts = this.dynamicReverseEdges.get(dep);
    if (!targetCounts) return;
    const count = targetCounts.get(target);
    if (count === undefined) return;
    if (count <= 1) {
      targetCounts.delete(target);
      if (targetCounts.size === 0) {
        this.dynamicReverseEdges.delete(dep);
        this.normalizedPaths.delete(dep);
      }
    } else {
      targetCounts.set(target, count - 1);
    }
  }

  private clearDynamicForTarget(target: string): void {
    const buckets = this.dynamicEdges.get(target);
    if (!buckets) return;
    for (const concretePaths of buckets.values()) {
      for (const dep of concretePaths) {
        this.removeDynamicReverseEdge(dep, target);
      }
    }
    this.dynamicEdges.delete(target);
  }
}

export function getTargetedExecutionPlan(
  graph: Pick<IDependencyGraph, 'getDependencies'>,
  target: string,
  dirty: ReadonlySet<string>,
): string[] {
  // Build reverse edges only for dirty ancestors so a read never scans unrelated consumers.
  const selected = new Map([[target, 0]]);
  const consumers = new Map<string, Set<string>>();
  for (const path of selected.keys()) {
    let degree = 0;
    for (const dep of graph.getDependencies(path)) {
      if (dirty.has(dep) === false) continue;
      if (selected.has(dep) === false) selected.set(dep, 0);
      const paths = consumers.get(dep);
      if (paths) paths.add(path);
      else consumers.set(dep, new Set([path]));
      degree++;
    }
    selected.set(path, degree);
  }
  return selected.size === 1 ? [target] : sortByInDegree(selected, consumers);
}

function sortByInDegree(
  inDegree: Map<string, number>,
  staticReverseEdges: ReadonlyMap<string, ReadonlySet<string>>,
  dynamicReverseEdges?: ReadonlyMap<string, ReadonlyMap<string, number>>,
): string[] {
  const queue: string[] = [];
  for (const [node, degree] of inDegree) {
    if (degree === 0) {
      queue.push(node);
    }
  }

  const result: string[] = [];
  let head = 0;

  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) break;
    result.push(current);

    const staticTargets = staticReverseEdges.get(current);
    if (staticTargets) {
      for (const target of staticTargets) {
        const prev = inDegree.get(target);
        if (prev === undefined) continue;
        const next = prev - 1;
        inDegree.set(target, next);
        if (next === 0) {
          queue.push(target);
        }
      }
    }

    const dynamicTargets = dynamicReverseEdges?.get(current);
    if (dynamicTargets) {
      for (const target of dynamicTargets.keys()) {
        if (staticTargets?.has(target)) continue;
        const prev = inDegree.get(target);
        if (prev === undefined) continue;
        const next = prev - 1;
        inDegree.set(target, next);
        if (next === 0) {
          queue.push(target);
        }
      }
    }
  }

  if (result.length === inDegree.size) return result;
  throw new WtProtocolError(ErrorCode.CompileCycleDetected, 'Cycle detected in dependency graph');
}

// Extract dependencies from AST
export function extractDependencies(ast: ASTNode): string[] {
  const deps = new Set<string>();

  const extract = (node: ASTNode): void => {
    switch (node.type) {
      case AstNodeType.Identifier:
        deps.add(node.name);
        break;

      case AstNodeType.UnaryExpression:
        extract(node.argument);
        break;

      case AstNodeType.MemberExpression: {
        const parentPath = getPathFromNode(node.object);
        if (parentPath === null) {
          extract(node.object);
        } else {
          deps.add(`${parentPath}.${node.property}`);
        }
        break;
      }

      case AstNodeType.IndexExpression: {
        const objPath = getPathFromNode(node.object);
        if (objPath === null) {
          extract(node.object);
        } else if (objPath.includes(ROW_WILDCARD)) {
          // Terminal subscripts index the array produced by the wildcard. Bind the
          // whole column so sparse membership changes also invalidate the result.
          let column = node.object;
          while (column.type === AstNodeType.IndexExpression) column = column.object;
          extract(column);
        } else {
          deps.add(`${objPath}[${node.index}]`);
        }
        break;
      }

      case AstNodeType.WildcardExpression: {
        const wildcardObjPath = getPathFromNode(node.object);
        if (wildcardObjPath === null) {
          extract(node.object);
        } else {
          deps.add(`${wildcardObjPath}[*]`);
        }
        break;
      }

      case AstNodeType.BinaryExpression:
        extract(node.left);
        extract(node.right);
        break;

      case AstNodeType.ConditionalExpression:
        extract(node.test);
        extract(node.consequent);
        extract(node.alternate);
        break;

      case AstNodeType.CallExpression:
        for (const arg of node.args) {
          extract(arg);
        }
        break;

      case AstNodeType.Literal:
        break;
    }
  };

  const getPathFromNode = (node: ASTNode): string | null => {
    switch (node.type) {
      case AstNodeType.Identifier:
        return node.name;
      case AstNodeType.MemberExpression: {
        const base = getPathFromNode(node.object);
        return base === null ? null : `${base}.${node.property}`;
      }
      case AstNodeType.IndexExpression: {
        const base = getPathFromNode(node.object);
        return base === null ? null : `${base}[${node.index}]`;
      }
      case AstNodeType.WildcardExpression: {
        const base = getPathFromNode(node.object);
        return base === null ? null : `${base}[*]`;
      }
      default:
        return null;
    }
  };

  extract(ast);
  return Array.from(deps);
}

export function extractCalledFunctions(ast: ASTNode): string[] {
  const callees = new Set<string>();

  const visit = (node: ASTNode): void => {
    switch (node.type) {
      case AstNodeType.Literal:
      case AstNodeType.Identifier:
        break;
      case AstNodeType.UnaryExpression:
        visit(node.argument);
        break;
      case AstNodeType.BinaryExpression:
        visit(node.left);
        visit(node.right);
        break;
      case AstNodeType.ConditionalExpression:
        visit(node.test);
        visit(node.consequent);
        visit(node.alternate);
        break;
      case AstNodeType.MemberExpression:
      case AstNodeType.IndexExpression:
      case AstNodeType.WildcardExpression:
        visit(node.object);
        break;
      case AstNodeType.CallExpression:
        callees.add(node.callee);
        for (const arg of node.args) {
          visit(arg);
        }
        break;
    }
  };

  visit(ast);
  return Array.from(callees);
}
