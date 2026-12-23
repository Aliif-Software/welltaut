import { extractCalledFunctions, extractDependencies, wildcardMatcher } from '../graph/dependency-graph';
import type { ASTNode } from '../parser/ast';
import { PrecisionPolicy } from '../precision';
import { isBuiltinEvaluator } from './builtins';
import { findWildcardTemplateField } from './collection-template';
import { type EngineLifecycleObserver } from './engine-internal';
import type { EngineSchema } from './engine-schema';
import { FunctionName, type IFunctionRegistryView, WtSchema, WtField, PrecisionMode } from './model';
import { ROW_WILDCARD, wildcardColumn, splitCollectionRow, templateRows, trailingCollection } from './path';
import { canonicalizeSingleDependency, indexedArrayBase, isRuntimeScopedBinding } from './schema-validator';
import type { CompiledField } from './visibility-runtime';

export function callsDecimal(ast: ASTNode, registry: IFunctionRegistryView): boolean {
  return (
    extractCalledFunctions(ast).includes(FunctionName.Decimal) &&
    isBuiltinEvaluator(FunctionName.Decimal, registry.get(FunctionName.Decimal)?.evaluate)
  );
}

export function resolveFieldPrecision(
  field: WtField | undefined,
  defaultPrecision: PrecisionMode | undefined,
): PrecisionMode | undefined {
  return field?.precision ?? defaultPrecision;
}

export function resolveWildcardTemplateField(
  schema: Readonly<WtSchema>,
  path: string,
  options?: { readonly stopAtNearestAncestor?: boolean },
): WtField | undefined {
  return findWildcardTemplateField(schema, path, () => true, options?.stopAtNearestAncestor);
}

// A uniform rule may read shared root inputs and materialized siblings.
// Compare actual bindings too: a sparse row can bind the very same text to
// a different root. Handle scoped/indexed rules with the concrete resolver.
export function differsFromColumn(schema: WtSchema, column: string, compiled: CompiledField): boolean {
  const start = column.lastIndexOf(ROW_WILDCARD);
  const prefix = column.slice(0, start + ROW_WILDCARD.length + 1);
  const owner = column.slice(0, start);
  const fields = Object.hasOwn(schema, owner) ? schema[owner]?.collection?.itemSchema : undefined;
  const lookup = (name: string) =>
    fields && Object.hasOwn(fields, name) ? fields[name] : resolveWildcardTemplateField(schema, prefix + name);
  const template = lookup(column.slice(prefix.length));
  const { field, ruleBindings, rowScope } = compiled;
  if (!template || field.precision !== template.precision || field.rule !== template.rule) return true;
  if (!ruleBindings || field.precision !== undefined) return false;
  return ruleBindings.names.some((name, i) => {
    // A partial wildcard can have a single shared concrete ancestor.
    if (name.startsWith('$')) {
      const target = canonicalizeSingleDependency(column, name, templateRows(column), undefined, schema);
      return target.includes(ROW_WILDCARD) || target !== ruleBindings.paths[i];
    }
    if (name.includes('[')) return ruleBindings.paths[i] !== name;
    const bound = ruleBindings.paths[i];
    if (!lookup(name)) return bound !== name;
    const local = rowScope?.itemPrefix + '.' + name;
    return bound !== local || !Object.hasOwn(schema, local);
  });
}

type DecimalResolution = { readonly value: boolean; readonly complete: boolean };

export class PrecisionResolver {
  constructor(
    private readonly model: Pick<
      EngineSchema,
      | 'schema'
      | 'defaultPrecision'
      | 'parser'
      | 'registry'
      | 'compiledFields'
      | 'dependencyGraph'
      | 'wildcardConcretePaths'
      | 'divergent'
      | 'positionBindings'
      | 'indexed'
    >,
    private readonly policy: PrecisionPolicy,
  ) {}

  private cache = new Map<string, boolean>();

  /** Structural rollback invalidates the working cache. Keep committed entries by reference. */
  beginPreview(): () => void {
    const committed = this.cache;
    this.cache = new Map();
    return () => {
      this.cache = committed;
    };
  }

  clear(): void {
    this.cache.clear();
  }

  private resolveEmptyWildcardDecimal(
    path: string,
    templateField: WtField | undefined,
    visiting: Set<string>,
  ): DecimalResolution {
    const standard = { value: false, complete: true };
    if (!templateField || templateField.precision === PrecisionMode.Standard) return standard;
    if (resolveFieldPrecision(templateField, this.model.defaultPrecision) === PrecisionMode.Decimal) {
      return { value: true, complete: true };
    }
    if (!this.policy.promotionEnabled || !templateField.rule) return standard;
    const parsed = this.model.parser.parse(templateField.rule);
    if (!parsed.ok) return standard;
    if (callsDecimal(parsed.node, this.model.registry)) return { value: true, complete: true };

    // A missing row has no compiled field. Bind its dependencies in the template's row scope.
    const indices = templateRows(path);
    const row = indices.at(-1);
    if (row === undefined) return standard;
    const prefix = path.slice(0, row.end);
    const schema = this.model.schema;
    let complete = true;
    for (const dep of extractDependencies(parsed.node)) {
      if (isRuntimeScopedBinding(dep, this.model.positionBindings)) continue;
      const base = splitCollectionRow(indexedArrayBase(dep) ?? trailingCollection(dep) ?? dep)[0];
      const local = resolveWildcardTemplateField(schema, `${prefix}.${base}`, {
        stopAtNearestAncestor: true,
      });
      const resolved = dep.startsWith('$')
        ? canonicalizeSingleDependency(path, dep, indices, undefined, schema)
        : local
          ? `${prefix}.${dep}`
          : dep;
      const outcome = this.evaluateEffectiveDecimalPath(indexedArrayBase(resolved) ?? resolved, visiting);
      if (outcome.value) return outcome;
      if (!outcome.complete) complete = false;
    }
    return { value: false, complete };
  }

  // Every non-exceptional row in the transitive sibling closure reads
  // identical root inputs and has identical precision metadata. Test one
  // such row and every exception that actually has the requested field.
  private representatives(column: string, paths: ReadonlySet<string>): Iterable<string> {
    const end = column.lastIndexOf('].') + 2;
    const prefix = column.slice(0, end);
    const name = column.slice(end);
    const candidates = new Set<string>();
    const columns = new Set([column]);
    for (const key of columns) {
      const exceptions = this.model.divergent.get(key);
      if (exceptions) {
        if (exceptions.size >= paths.size) return paths;
        for (const path of exceptions) {
          const candidate = path.slice(0, path.lastIndexOf('].') + 2) + name;
          if (paths.has(candidate)) candidates.add(candidate);
        }
      }
      const members = this.model.wildcardConcretePaths.get(key);
      if (!members) continue;
      for (const path of members) {
        if (exceptions?.has(path)) continue;
        const field = this.model.compiledFields.get(path);
        if (!field) return paths;
        const bindings = field.ruleBindings;
        if (bindings && field.field.precision === undefined) {
          for (const [i, dep] of bindings.names.entries()) {
            if (!dep.startsWith('$') && bindings.paths[i] !== dep) columns.add(prefix + dep);
          }
        }
        break;
      }
    }
    for (const path of paths) {
      if (candidates.has(path)) continue;
      candidates.add(path);
      break;
    }
    return candidates;
  }

  private resolveWildcardEffectiveDecimal(path: string, visiting: Set<string>): DecimalResolution {
    const key = wildcardColumn(path);
    const paths = this.model.wildcardConcretePaths.get(key);
    if (paths?.size) {
      const matcher = key === path ? undefined : wildcardMatcher(path);
      if (!matcher && paths.size > 1) {
        let complete = true;
        for (const candidate of this.representatives(key, paths)) {
          const outcome = this.evaluateEffectiveDecimalPath(candidate, visiting);
          if (outcome.value) return outcome;
          if (!outcome.complete) complete = false;
        }
        if (complete) return { value: false, complete: true };
      }
      let matched = false;
      let complete = true;
      for (const concrete of paths) {
        if (matcher && !matcher(concrete)) continue;
        matched = true;
        const outcome = this.evaluateEffectiveDecimalPath(concrete, visiting);
        if (outcome.value) return outcome;
        if (!outcome.complete) complete = false;
      }
      if (matched) return { value: false, complete };
    }
    return this.resolveEmptyWildcardDecimal(path, resolveWildcardTemplateField(this.model.schema, path), visiting);
  }

  private evaluateEffectiveDecimalPath(path: string, visiting: Set<string>): DecimalResolution {
    const cached = this.cache.get(path);
    if (cached !== undefined) {
      return { value: cached, complete: true };
    }
    if (visiting.has(path)) {
      return { value: false, complete: false };
    }
    visiting.add(path);
    try {
      if (path.includes(ROW_WILDCARD)) {
        const outcome = this.resolveWildcardEffectiveDecimal(path, visiting);
        if (outcome.complete) {
          this.cache.set(path, outcome.value);
        }
        return outcome;
      }

      const compiled = this.model.compiledFields.get(path);
      if (!compiled) {
        const base = indexedArrayBase(path);
        if (base !== undefined) {
          return this.evaluateEffectiveDecimalPath(base, visiting);
        }
        // A partial wildcard can reference an ancestor row before it is materialized.
        const template = resolveWildcardTemplateField(this.model.schema, path, {
          stopAtNearestAncestor: true,
        });
        const outcome = this.resolveEmptyWildcardDecimal(path, template, visiting);
        if (outcome.complete) this.cache.set(path, outcome.value);
        return outcome;
      }
      if (compiled.field.precision === PrecisionMode.Standard) {
        this.cache.set(path, false);
        return { value: false, complete: true };
      }
      if (
        resolveFieldPrecision(compiled.field, this.model.defaultPrecision) === PrecisionMode.Decimal ||
        (compiled.ruleAST?.ok && callsDecimal(compiled.ruleAST.node, this.model.registry))
      ) {
        this.cache.set(path, true);
        return { value: true, complete: true };
      }
      if (!this.policy.promotionEnabled || !compiled.ruleAST?.ok) {
        this.cache.set(path, false);
        return { value: false, complete: true };
      }
      const deps = compiled.ruleBindings?.paths ?? [];
      let complete = true;
      for (const dep of deps) {
        const outcome = this.evaluateEffectiveDecimalPath(dep, visiting);
        if (outcome.value) {
          this.cache.set(path, true);
          return { value: true, complete: true };
        }
        if (!outcome.complete) complete = false;
      }
      if (complete) {
        this.cache.set(path, false);
      }
      return { value: false, complete };
    } finally {
      visiting.delete(path);
    }
  }

  isEffectiveDecimalPath(path: string): boolean {
    const cached = this.cache.get(path);
    if (cached !== undefined) return cached;
    return this.evaluateEffectiveDecimalPath(path, new Set<string>()).value;
  }

  collectChanges(
    previous: Map<string, boolean>,
    target?: string,
    onWrite?: (path: string, previous: boolean | undefined) => void,
  ): string[] {
    const changed: string[] = [];
    if (target === undefined) {
      for (const [path, decimal] of previous) {
        if (this.isEffectiveDecimalPath(path) !== decimal) changed.push(path);
      }
      return changed;
    }

    // An empty template can change precision without dirtying its readers.
    // Follow the requested field's inputs, including clean intermediates and
    // concrete wildcard members. Leave unrelated baselines intact for commit.
    const inputs = new Set([target]);
    for (const path of inputs) {
      if (this.model.compiledFields.get(path)?.dependencies.length) {
        for (const dep of this.model.dependencyGraph.getDependencies(path)) inputs.add(dep);
      }
      const before = previous.get(path);
      if (before === undefined && !this.model.indexed.pending.has(path)) continue;
      const decimal = this.isEffectiveDecimalPath(path);
      if (before !== undefined && before !== decimal) changed.push(path);
      // Newly compiled readers need a baseline once their staged result is observed.
      if (before !== decimal) {
        onWrite?.(path, before);
        previous.set(path, decimal);
      }
    }
    return changed;
  }

  /**
   * Wildcards and missing concrete rows have no graph edges from a template's dependencies. A metadata edit or a row
   * change in another collection can still change their precision.
   */
  captureIndexedPrecision(observers: ReadonlySet<EngineLifecycleObserver>): Map<string, boolean> {
    const precisions = new Map<string, boolean>();
    const compiled = this.model.compiledFields;
    const capture = (dependencies: Iterable<string>) => {
      for (const dependency of dependencies) {
        if (compiled.has(dependency) || precisions.has(dependency)) continue;
        precisions.set(dependency, this.isEffectiveDecimalPath(dependency));
      }
    };
    capture(this.model.indexed.pending);
    for (const observer of Array.from(observers)) {
      if (observer.getValidationIndexedDependencies) capture(observer.getValidationIndexedDependencies());
    }
    return precisions;
  }
}
