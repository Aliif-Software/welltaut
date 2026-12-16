import {
  INDEXED_DEPENDENCIES,
  extractDependencies,
  wildcardPatternToRegex,
} from '../graph/dependency-graph';
import { PrecisionPolicy } from '../precision';
import { findWildcardTemplateField } from './collection-template';
import { type EngineLifecycleObserver } from './engine-internal';
import { EngineSchema } from './engine-schema';
import { WtSchema, WtField, PrecisionMode } from './model';
import { normalizeToWildcard, splitCollectionRow, templateRows, trailingCollection } from './path';
import {
  canonicalizeItemDependencies,
  canonicalizeSingleDependency,
  indexedArrayBase,
  isRuntimeScopedBinding,
} from './schema-validator';

export function resolveFieldPrecision(
  field: WtField | undefined,
  defaultPrecision: PrecisionMode | undefined,
): PrecisionMode | undefined {
  return field?.precision ?? defaultPrecision;
}

const WILDCARD_INDEX_TOKEN = '[*]';

export function resolveWildcardTemplateField(
  schema: Readonly<WtSchema>,
  path: string,
  options?: { readonly stopAtNearestAncestor?: boolean },
): WtField | undefined {
  return findWildcardTemplateField(schema, path, () => true, options?.stopAtNearestAncestor);
}

export function hasConcreteRowPrecisionOverride(
  schema: WtSchema,
  path: string,
  field: WtField,
): boolean {
  return (
    findWildcardTemplateField(
      schema,
      path,
      (templateField) =>
        field.precision !== templateField.precision || field.rule !== templateField.rule,
    ) !== undefined
  );
}

type DecimalResolution = { readonly value: boolean; readonly complete: boolean };

export class PrecisionResolver {
  constructor(
    private readonly model: Pick<
      EngineSchema,
      | 'schema'
      | 'defaultPrecision'
      | 'parser'
      | 'compiledFields'
      | 'wildcardConcretePaths'
      | 'overriddenWildcardPaths'
      | 'dependencyGraph'
    >,
    private readonly policy: PrecisionPolicy,
  ) {}

  private readonly cache = new Map<string, boolean>();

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
    if (
      resolveFieldPrecision(templateField, this.model.defaultPrecision) === PrecisionMode.Decimal
    ) {
      return { value: true, complete: true };
    }
    if (!this.policy.promotionEnabled || !templateField.rule) return standard;
    const parsed = this.model.parser.parse(templateField.rule);
    if (!parsed.ok) return standard;

    // A missing row has no compiled field. Bind its dependencies in the template's row scope.
    const indices = templateRows(path);
    const row = indices.at(-1);
    if (row === undefined) return standard;
    const prefix = path.slice(0, row.end);
    const schema = this.model.schema;
    let complete = true;
    for (const dep of extractDependencies(parsed.node)) {
      if (isRuntimeScopedBinding(dep)) continue;
      const base = splitCollectionRow(indexedArrayBase(dep) ?? trailingCollection(dep) ?? dep)[0];
      const local = resolveWildcardTemplateField(schema, `${prefix}.${base}`, {
        stopAtNearestAncestor: true,
      });
      const resolved = dep.startsWith('$')
        ? canonicalizeSingleDependency(path, dep, indices, undefined, schema)
        : local
          ? `${prefix}.${dep}`
          : dep;
      const outcome = this.evaluateEffectiveDecimalPath(
        indexedArrayBase(resolved) ?? resolved,
        visiting,
      );
      if (outcome.value) return outcome;
      if (!outcome.complete) complete = false;
    }
    return { value: false, complete };
  }

  private resolveWildcardEffectiveDecimal(path: string, visiting: Set<string>): DecimalResolution {
    const normalizedKey = normalizeToWildcard(path);
    const templateField = resolveWildcardTemplateField(this.model.schema, path);

    // Per-wildcard O(1) fast path applies only when no concrete row overrides this wildcard column
    // and the column's precision cannot vary across rows via transitive rule dependencies.
    if (templateField !== undefined && !this.model.overriddenWildcardPaths.has(normalizedKey)) {
      if (templateField.precision === PrecisionMode.Standard) {
        return { value: false, complete: true };
      }
      if (
        resolveFieldPrecision(templateField, this.model.defaultPrecision) === PrecisionMode.Decimal
      ) {
        return { value: true, complete: true };
      }
      if (!this.policy.promotionEnabled || templateField.rule === undefined) {
        return { value: false, complete: true };
      }
    }

    const concretePaths = this.model.wildcardConcretePaths.get(normalizedKey);
    if (!concretePaths || concretePaths.size === 0) {
      return this.resolveEmptyWildcardDecimal(path, templateField, visiting);
    }
    const matcher = path === normalizedKey ? null : wildcardPatternToRegex(path);
    let matchedAny = false;
    let complete = true;
    for (const concretePath of concretePaths) {
      if (matcher && !matcher.test(concretePath)) continue;
      matchedAny = true;
      const outcome = this.evaluateEffectiveDecimalPath(concretePath, visiting);
      if (outcome.value) return { value: true, complete: true };
      if (!outcome.complete) complete = false;
    }
    if (!matchedAny) {
      return this.resolveEmptyWildcardDecimal(path, templateField, visiting);
    }
    return { value: false, complete };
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
      if (path.includes(WILDCARD_INDEX_TOKEN)) {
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
        resolveFieldPrecision(compiled.field, this.model.defaultPrecision) === PrecisionMode.Decimal
      ) {
        this.cache.set(path, true);
        return { value: true, complete: true };
      }
      if (!this.policy.promotionEnabled || !compiled.ruleAST?.ok) {
        this.cache.set(path, false);
        return { value: false, complete: true };
      }
      const rawDeps = compiled.rawRuleDependencies ?? [];
      if (rawDeps.length === 0) {
        this.cache.set(path, false);
        return { value: false, complete: true };
      }
      const deps = canonicalizeItemDependencies(path, [...rawDeps], this.model.schema);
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

  /**
   * Wildcards and missing concrete rows have no graph edges from a template's dependencies. A
   * metadata edit or a row change in another collection can still change their precision.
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
    capture(this.model.dependencyGraph[INDEXED_DEPENDENCIES]());
    for (const observer of Array.from(observers)) {
      if (observer.getValidationIndexedDependencies)
        capture(observer.getValidationIndexedDependencies());
    }
    return precisions;
  }
}
