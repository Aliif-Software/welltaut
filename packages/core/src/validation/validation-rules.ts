import { ErrorCode, FieldMetadataKey } from '../constants';
import type { WtEngine } from '../core/engine';
import { type EngineInternalHost, safeLogError } from '../core/engine-internal';
import type { EngineLifecycleObserver } from '../core/engine-internal';
import { previewMutation, WtProtocolError } from '../core/errors';
import { IndexedDependencies } from '../core/indexed-dependencies';
import type { ChangeSet, WtField, WtSchema, EngineValue } from '../core/model';
import { wildcardMatcher } from '../core/path';
import { normalizeToWildcard, PartialWildcards, rowSegments, rowScopeForPath, ROW_WILDCARD } from '../core/path';
import { RelativeBindingIndex } from '../core/relative-binding-index';
import { RowMap } from '../core/row-index';
import {
  bindsValidationValue,
  bindExpression,
  indexedArrayBase,
  indexedDependencySource,
  isRuntimeScopedBinding,
} from '../core/schema-validator';
import { cloneValue } from '../core/transaction';
import { extractCalledFunctions, extractDependencies } from '../graph/dependency-graph';
import type { ParseResult } from '../parser/ast';
import type { ValidationBatch } from './validation-batch';
import { previewValidator } from './validation-preview';
import {
  type CustomValidatorFn,
  type FieldSlice,
  type ValidationMessage,
  type ValidationResult,
  createValidResult,
  freezeValidationResult,
} from './validation-results';
export interface ValidationRule {
  order: number;
  path: string;
  rule: string;
  message: string;
  severity: 'error' | 'warning';
  ast?: ParseResult;
  rawDependencies?: string[];
}

/** Indexes declarations and caches synchronous results for one validation owner. */
export class ValidationRules {
  private ruleOrder = 0;
  readonly validationRules = new RowMap<string, ValidationRule[]>();
  readonly customValidators: Map<string, CustomValidatorFn> = new Map();
  readonly fieldSliceCache = new Map<string, FieldSlice>();
  readonly syncResultCache = new Map<string, ValidationResult>();
  readonly impureValidationPaths = new Set<string>();
  private readonly visibilityRuleTexts = new Map<string, string | undefined>();
  private readonly relativeBindings = new RelativeBindingIndex();
  private readonly indexed = new IndexedDependencies();
  private readonly validationReverseDeps = new RowMap<string, Set<string>>();
  private readonly validationWildcardReverseDeps = new RowMap<string, Set<string>>();
  private readonly partials = new PartialWildcards();
  private readonly validationDepsByTarget = new RowMap<string, ReadonlySet<string>>();

  constructor(
    private readonly engine: WtEngine,
    private readonly host: EngineInternalHost,
    private readonly batch: ValidationBatch,
  ) {
    this.batch.setImpureRestorer((undo) => {
      for (const [path, wasImpure] of undo) {
        if (wasImpure && this.hasCustomValidator(path)) {
          this.impureValidationPaths.add(path);
          this.syncResultCache.delete(path);
        }
      }
    });
  }

  private hasCustomValidator(path: string): boolean {
    return this.validationRules.get(path)?.some(({ rule }) => this.customValidators.has(rule.trim())) === true;
  }

  schemaObserver(): EngineLifecycleObserver {
    return {
      onFieldCompiled: (path, field) => {
        this.indexed.materialize(path);
        const hadRules = this.validationRules.has(path);
        this.batch.recordImpure(path, this.impureValidationPaths.has(path));
        this.updateValidationRulesForPath(path, field, this.host.getReadonlySchema(), true);
        const hasRules = this.validationRules.has(path);
        // Keep committed results until the frame is accepted. A rollback can
        // rebuild rule membership without losing unaffected cached values.
        this.batch.addPendingCandidate(path);
        if (hadRules || hasRules) {
          this.batch.addPendingDirty(path);
          this.batch.hasPendingValidationChange = true;
        }
      },
      onFieldsDeclared: (affected) => {
        // A scoped status can now resolve this field, even without a value or validators.
        this.batch.hasPendingValidationChange = true;
        const schema = this.host.getReadonlySchema();
        for (const [path, rules] of this.relativeBindings.affected(
          this.validationRules,
          affected,
          (path) => this.validationReverseDeps.get(path) ?? [],
        )) {
          const field = schema[path];
          if (field && this.updateValidationDependenciesForField(path, field, schema, rules)) {
            this.batch.addPendingDirty(path);
          }
        }
      },
      getValidationIndexedDependencies: () => this.indexed.pending,
      onPrecisionChanged: (paths) => {
        for (const path of paths) {
          if (!path.includes(ROW_WILDCARD)) {
            this.collectAffectedValidationPaths(path, this.batch.pendingDirtyPaths, (target) =>
              this.batch.addPendingDirty(target),
            );
            continue;
          }
          for (const target of this.validationWildcardReverseDeps.get(path) ?? []) this.batch.addPendingDirty(target);
        }
      },
      onFieldRemoved: (path) => {
        this.indexed.dematerialize(path);
        const hadRules = this.validationRules.has(path);
        this.relativeBindings.delete(path);
        this.validationRules.delete(path);
        this.visibilityRuleTexts.delete(path);
        this.unregisterValidationDependencies(path);
        this.batch.recordImpure(path, this.impureValidationPaths.has(path));
        this.impureValidationPaths.delete(path);
        if (hadRules || this.fieldSliceCache.has(path)) this.batch.addPendingDirty(path);
        this.batch.deletePendingCandidate(path);
        if (hadRules) {
          this.batch.hasPendingValidationChange = true;
        }
      },
      onSchemaRestored: (schema, rollback) => {
        this.initializeValidationRules(schema, rollback === true);
        if (rollback !== true) {
          this.batch.hasPendingValidationChange = false;
        }
      },
    };
  }

  clear(): void {
    this.validationRules.clear();
    this.ruleOrder = 0;
    this.fieldSliceCache.clear();
    this.syncResultCache.clear();
    this.impureValidationPaths.clear();
    this.visibilityRuleTexts.clear();
    this.relativeBindings.clear();
    this.validationReverseDeps.clear();
    this.indexed.clear();
    this.validationWildcardReverseDeps.clear();
    this.partials.clear();
    this.validationDepsByTarget.clear();
  }

  computeSyncValidation(
    path: string,
    rules: readonly ValidationRule[],
    validators: ReadonlyMap<string, CustomValidatorFn> = this.customValidators,
  ): ValidationResult {
    if (this.engine.isCompiled() && !this.engine.isFieldVisible(path)) {
      return createValidResult(path);
    }
    const node = this.host.getRawBlackboardNode(path);
    if (node?.kind === 'error') {
      // A failed calculation has no value to check. Keep independent
      // constraints, including predicates on other fields.
      const schema = this.host.getReadonlySchema();
      const scope = rowScopeForPath(path);
      const alias = bindsValidationValue(path, schema);
      rules = rules.filter((rule) => {
        if (validators.has(rule.rule.trim())) return false;
        const parsed = rule.ast ?? this.host.parseExpression(rule.rule);
        const deps = rule.rawDependencies ?? (parsed.ok ? extractDependencies(parsed.node) : []);
        if (alias && deps.some((dep) => dep === 'value' || indexedArrayBase(dep) === 'value')) return false;
        return !bindExpression(path, deps, schema, scope).paths.some(
          (dep) =>
            dep === path || indexedArrayBase(dep) === path || (dep.includes('[*]') && wildcardMatcher(dep)(path)),
        );
      });
    }
    const value = node?.kind === 'value' ? node.value : undefined;
    return this.evaluateRules(path, value, rules, validators);
  }

  initializeValidationRules(schema: Readonly<WtSchema>, skipEvaluation = false): void {
    this.validationRules.clear();
    this.ruleOrder = 0;
    this.visibilityRuleTexts.clear();
    this.relativeBindings.clear();
    this.validationReverseDeps.clear();
    this.indexed.clear();
    this.validationWildcardReverseDeps.clear();
    this.partials.clear();
    this.validationDepsByTarget.clear();
    if (!skipEvaluation) {
      this.syncResultCache.clear();
      this.fieldSliceCache.clear();
      this.batch.clearImpureUndo();
    }
    let previousImpure: Set<string> | undefined;
    if (skipEvaluation) {
      previousImpure = this.impureValidationPaths.size > 0 ? new Set(this.impureValidationPaths) : undefined;
      const impureUndo = this.batch.getImpureUndo();
      if (impureUndo?.size) {
        previousImpure ??= new Set();
        for (const [path, wasImpure] of impureUndo) {
          if (wasImpure) previousImpure.add(path);
          else previousImpure.delete(path);
        }
      }
    }
    this.impureValidationPaths.clear();
    if (!skipEvaluation) {
      this.batch.pendingDirtyPaths.clear();
      this.batch.pendingCandidatePaths.clear();
    }
    for (const [path, field] of Object.entries(schema)) {
      this.updateValidationRulesForPath(path, field, schema);
      // Opaque validators can depend on declarations outside their field.
      // Keep the established lazy refresh and impurity flag after a full schema rollback.
      if (skipEvaluation && field.validations?.some(({ rule }) => this.customValidators.has(rule.trim()))) {
        this.syncResultCache.delete(path);
        if (previousImpure?.has(path)) this.impureValidationPaths.add(path);
      }
    }
    if (!skipEvaluation && this.engine.isCompiled() && !this.engine.isInTransaction()) {
      for (const [path, rules] of this.validationRules) {
        if (this.impureValidationPaths.has(path)) continue;
        const result = this.computeSyncValidation(path, rules);
        if (!this.impureValidationPaths.has(path)) {
          this.syncResultCache.set(path, result);
        }
      }
    }
  }

  private hasImpureCall(parseResult: ParseResult): boolean {
    if (!parseResult.ok) return false;
    const registry = this.engine.getFunctionRegistry();
    for (const callee of extractCalledFunctions(parseResult.node)) {
      if (registry.get(callee)?.pure === false) return true;
    }
    return false;
  }

  updateValidationRulesForPath(
    path: string,
    field: WtField,
    schema: Readonly<WtSchema>,
    preserveRuntimeImpure = false,
  ): void {
    const wasImpure = preserveRuntimeImpure && this.impureValidationPaths.has(path);
    const previousRules = this.validationRules.get(path);
    const previousVisibilityRule = this.visibilityRuleTexts.get(path);
    this.relativeBindings.delete(path);
    this.impureValidationPaths.delete(path);
    if (!field.validations || field.validations.length === 0) {
      this.validationRules.delete(path);
      this.visibilityRuleTexts.delete(path);
      this.unregisterValidationDependencies(path);
      return;
    }

    const nextVisibilityRule = field.visibility?.rule;
    const sameRules =
      previousRules !== undefined &&
      previousRules.length === field.validations.length &&
      previousRules.every((entry, index) => entry.rule === field.validations?.[index]?.rule) &&
      previousVisibilityRule === nextVisibilityRule;
    const order = previousRules?.[0]?.order ?? this.ruleOrder++;
    let isImpure = wasImpure && sameRules;
    const rules: ValidationRule[] = field.validations.map((v) => {
      const isNamedValidator = this.customValidators.has(v.rule.trim());
      if (isNamedValidator) {
        return {
          order,
          path,
          rule: v.rule,
          message: v.message,
          severity: v.severity ?? 'error',
        };
      }
      const ast = this.host.parseExpression(v.rule);
      if (this.hasImpureCall(ast)) {
        isImpure = true;
      }
      return {
        order,
        path,
        rule: v.rule,
        message: v.message,
        severity: v.severity ?? 'error',
        ast,
        ...(ast.ok ? { rawDependencies: extractDependencies(ast.node) } : {}),
      };
    });
    if (!isImpure && field.visibility?.rule) {
      isImpure = this.hasImpureCall(this.host.parseExpression(field.visibility.rule));
    }
    if (isImpure) {
      this.impureValidationPaths.add(path);
    }
    this.visibilityRuleTexts.set(path, nextVisibilityRule);
    this.validationRules.set(path, rules);
    this.updateValidationDependenciesForField(path, field, schema, rules);
  }

  private updateValidationDependenciesForField(
    path: string,
    field: WtField,
    schema: Readonly<WtSchema>,
    rules: readonly ValidationRule[],
  ): boolean {
    const positionBindings = this.host.positionBindingsEnabled?.() === true;
    const bindValueAlias = bindsValidationValue(path, schema);
    const alias = FieldMetadataKey.Value;
    const scope = rowScopeForPath(path);
    const rawDeps: string[] = [];
    for (const rule of rules) {
      if (!rule.rawDependencies) continue;
      for (const dep of rule.rawDependencies) {
        if (bindValueAlias && (dep === alias || indexedArrayBase(dep) === alias)) {
          // Validation aliases have no field edge until a root or sibling shadows them.
          this.relativeBindings.watch(path, alias);
          if (scope.itemPrefix) this.relativeBindings.watch(path, `${scope.itemPrefix}.${alias}`);
          continue;
        }
        if (isRuntimeScopedBinding(dep, positionBindings)) continue;
        rawDeps.push(dep);
      }
    }
    if (field.visibility?.rule) {
      const visAst = this.host.parseExpression(field.visibility.rule);
      if (visAst.ok) {
        for (const dep of extractDependencies(visAst.node)) {
          if (isRuntimeScopedBinding(dep, positionBindings)) continue;
          rawDeps.push(dep);
        }
      }
    }

    this.relativeBindings.add(path, scope.itemPrefix, rawDeps, schema);
    const dependencies = new Set([path]);
    for (const resolved of bindExpression(path, rawDeps, schema, scope).paths) {
      dependencies.add(resolved);
      const source = indexedDependencySource(resolved, schema);
      if (source !== undefined) dependencies.add(source);
    }
    const previous = this.validationDepsByTarget.get(path);
    if (previous?.size === dependencies.size && [...previous].every((dep) => dependencies.has(dep))) {
      return false;
    }
    this.unregisterValidationDependencies(path);
    this.validationDepsByTarget.set(path, dependencies);
    this.indexed.add(dependencies, schema);
    for (const dep of dependencies) this.addValidationReverseDep(path, dep);
    return true;
  }

  private addValidationReverseDep(targetPath: string, dep: string): void {
    const wildcard = dep.includes(ROW_WILDCARD);
    const index = wildcard ? this.validationWildcardReverseDeps : this.validationReverseDeps;
    let targets = index.get(dep);
    if (!targets) {
      targets = new Set();
      index.set(dep, targets);
      if (wildcard) this.partials.update(dep, true);
    }
    targets.add(targetPath);
  }

  private unregisterValidationDependencies(targetPath: string): void {
    const tracked = this.validationDepsByTarget.get(targetPath);
    if (!tracked) return;

    this.indexed.remove(tracked);
    for (const dependency of tracked) {
      const wildcard = dependency.includes(ROW_WILDCARD);
      const index = wildcard ? this.validationWildcardReverseDeps : this.validationReverseDeps;
      const targets = index.get(dependency);
      if (targets?.delete(targetPath) && targets.size === 0) {
        index.delete(dependency);
        if (wildcard) this.partials.update(dependency, false);
      }
    }
    this.validationDepsByTarget.delete(targetPath);
  }

  private collectAffectedValidationPaths(
    candidatePath: string,
    affected: Set<string>,
    record?: (path: string) => void,
  ): void {
    const direct = this.validationReverseDeps.get(candidatePath);
    if (direct) {
      for (const target of direct) {
        if (record) record(target);
        else affected.add(target);
      }
    }

    if (this.validationWildcardReverseDeps.size === 0 || !candidatePath.includes('[')) {
      return;
    }

    const collect = (key: string) => {
      for (const target of this.validationWildcardReverseDeps.get(key) ?? []) {
        if (record) record(target);
        else affected.add(target);
      }
    };
    const match = (path: string) => {
      const normalized = normalizeToWildcard(path);
      collect(normalized);
      for (const key of this.partials.matches(normalized, path)) collect(key);
    };
    match(candidatePath);
    for (const row of rowSegments(candidatePath)) match(row.collectionPath + ROW_WILDCARD);
  }

  invalidateCollectionMembership(): void {
    // An empty row template can change membership without changing a single field.
    for (const [pattern, targets] of this.validationWildcardReverseDeps) {
      if (pattern.endsWith(ROW_WILDCARD)) {
        for (const target of targets.keys()) this.batch.pendingDirtyPaths.add(target);
      }
    }
  }

  refreshDirtyValidations(changeSet: ChangeSet, deferBulk = false): Set<string> {
    this.batch.clearImpureUndo();
    const affected = new Set<string>(this.batch.pendingDirtyPaths);
    this.batch.pendingDirtyPaths.clear();

    for (const candidatePath of this.batch.pendingCandidatePaths) {
      this.collectAffectedValidationPaths(candidatePath, affected);
    }
    this.batch.pendingCandidatePaths.clear();

    for (const path of Object.keys(changeSet.changes)) {
      this.collectAffectedValidationPaths(path, affected);
    }
    for (const path of changeSet.deletedPaths) {
      this.collectAffectedValidationPaths(path, affected);
      if (!this.validationRules.has(path)) {
        this.syncResultCache.delete(path);
        this.fieldSliceCache.delete(path);
      }
    }
    for (const path of Object.keys(changeSet.errors)) {
      this.collectAffectedValidationPaths(path, affected);
    }
    for (const path of Object.keys(changeSet.visibilityChanges)) {
      this.collectAffectedValidationPaths(path, affected);
    }

    // With no full-result consumer, bulk edits only invalidate cache entries.
    // A missing result is the dirty bit until a reader asks for that path.
    const defer = deferBulk && affected.size > 1;
    for (const path of affected) {
      if (this.impureValidationPaths.has(path)) continue;
      if (defer) {
        this.syncResultCache.delete(path);
        continue;
      }
      const rules = this.validationRules.get(path);
      if (!rules || rules.length === 0) {
        this.syncResultCache.delete(path);
        if (!Object.hasOwn(this.host.getReadonlySchema(), path)) this.fieldSliceCache.delete(path);
        continue;
      }
      const result = this.computeSyncValidation(path, rules);
      if (this.impureValidationPaths.has(path)) {
        this.syncResultCache.delete(path);
      } else {
        this.syncResultCache.set(path, result);
      }
    }
    return affected;
  }

  evaluateRules(
    path: string,
    value: EngineValue | undefined,
    rules: readonly ValidationRule[],
    validators: ReadonlyMap<string, CustomValidatorFn> = this.customValidators,
  ): ValidationResult {
    const errors: ValidationMessage[] = [];
    const warnings: ValidationMessage[] = [];

    for (const rule of rules) {
      const outcome = this.evaluateValidationRule(rule, value, validators);
      if (outcome === 'exception') {
        errors.push({
          message: `Validation rule "${rule.rule}" threw an unexpected error`,
          rule: rule.rule,
        });
      } else if (outcome !== 'valid') {
        const message: ValidationMessage = outcome === 'failed' ? { message: rule.message, rule: rule.rule } : outcome;
        if (rule.severity === 'warning' && message.code !== ErrorCode.PreviewValidator) warnings.push(message);
        else errors.push(message);
      }
    }

    return freezeValidationResult({
      path,
      valid: errors.length === 0,
      errors,
      warnings,
    });
  }

  private evaluateValidationRule(
    rule: ValidationRule,
    value: EngineValue | undefined,
    validators: ReadonlyMap<string, CustomValidatorFn>,
  ): 'valid' | 'failed' | 'exception' | ValidationMessage {
    const customValidator = validators.get(rule.rule.trim());
    if (customValidator) {
      let validatorValue: EngineValue | undefined;
      try {
        validatorValue = Array.isArray(value) ? cloneValue(value) : value;
      } catch (error) {
        if (error instanceof WtProtocolError && error.details?.reason === previewMutation) throw error;
        if (this.host.isProjectingValidation()) {
          return {
            rule: rule.rule,
            code: ErrorCode.PreviewValidator,
            message: `Cannot evaluate validator "${rule.rule}" in a preview`,
          };
        }
        safeLogError(
          this.host.getLogger(),
          `Custom validator "${rule.rule}" input clone failed at path "${rule.path}":`,
          error,
        );
        return 'exception';
      }
      if (this.host.isProjectingValidation()) {
        return previewValidator(customValidator, rule.rule, rule.path, validatorValue);
      }
      let accessedEngine = false;
      try {
        const engine = this.engine;
        const validatorContext = {
          path: rule.path,
          get engine(): WtEngine {
            accessedEngine = true;
            return engine;
          },
        };
        const passed = customValidator(validatorValue, validatorContext) === true;
        return passed ? 'valid' : 'failed';
      } catch (error) {
        if (error instanceof WtProtocolError && error.details?.reason === previewMutation) throw error;
        safeLogError(this.host.getLogger(), `Custom validator "${rule.rule}" threw at path "${rule.path}":`, error);
        return 'exception';
      } finally {
        if (accessedEngine && validators === this.customValidators && !this.host.isInPreview?.()) {
          this.impureValidationPaths.add(rule.path);
          this.syncResultCache.delete(rule.path);
        }
      }
    }

    const parseResult = rule.ast ?? this.host.parseExpression(rule.rule);
    if (!parseResult.ok) {
      return 'failed';
    }

    const rawDeps = rule.rawDependencies ?? extractDependencies(parseResult.node);
    let result: ReturnType<EngineInternalHost['evaluateFieldExpression']>;
    try {
      result = this.host.evaluateFieldExpression(rule.path, parseResult.node, rawDeps, value);
    } catch (error) {
      if (error instanceof WtProtocolError && error.details?.reason === previewMutation) throw error;
      safeLogError(this.host.getLogger(), `Validation rule "${rule.rule}" threw at path "${rule.path}":`, error);
      return 'exception';
    }
    if (!result.ok) {
      if (result.error.patternProblem !== undefined)
        return {
          code: ErrorCode.EvalInvalidArgument,
          message: result.error.message,
          rule: rule.rule,
        };
      return 'failed';
    }

    return result.value === true ? 'valid' : 'failed';
  }
}
