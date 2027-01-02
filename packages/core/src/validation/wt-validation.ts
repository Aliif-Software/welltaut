import type { AdapterCompileOptions } from '../adapter';
import { COMPILE_WITH_EXTENSIONS, HAS_RULE, SUBSCRIBE_DRAFTS, SUBSCRIBE_RESET } from '../adapter-internal';
import { ValidationRuleName } from '../constants';
import type { WtEngine } from '../core/engine';
import { type EngineInternalHost, getEngineInternalHost, safeLogError } from '../core/engine-internal';
import { assertNotPreview } from '../core/errors';
import type { ActionCommand, ChangeSet, WtSchema, EngineValue } from '../core/model';
import { evalErrorsEqual, freezeEngineValue, valuesEqual } from '../core/transaction-values';
import { DecimalError } from '../precision/big-decimal';
import { canonicalDecimal } from '../precision/decimal-input';
import { ValidationBatch } from './validation-batch';
import {
  ATTACH_ASYNC_INDEX,
  type AsyncIndex,
  DESTROY_ASYNC,
  NOTIFY_VALIDATION_STATUS,
  STAGE_ASYNC,
} from './validation-internal';
import {
  createValidationListeners,
  emitValidationResults,
  isValidEmailAddress,
  normalizeValidators,
  notifyValidationStatus,
  publishDraftChange,
} from './validation-notifications';
import { type ValidationPreviewCallback } from './validation-preview';
import { ValidationInputs, ValidationReader } from './validation-reader';
import {
  type CustomValidatorFn,
  type FieldDraft,
  type FieldDraftChange,
  type FieldSlice,
  type ValidationResult,
  type ValidationSummary,
  type ValidationStatus,
  type AsyncValidationSource,
  createValidResult,
  type DraftReset,
  withIssue,
  draftResetPaths,
  freezeEvalError,
  mergeResults,
  validationResultEqual,
} from './validation-results';
import { ValidationRules, type ValidationRule } from './validation-rules';
import { subtree, type ValidationQuery } from './validation-scope';
export {
  type CustomValidatorFn,
  type FieldDraft,
  type FieldDraftChange,
  type FieldSlice,
  type ValidationMessage,
  type ValidationResult,
  type ValidationSummary,
  type ValidationStatus,
  type ValidationIssue,
  type AsyncValidationSource,
  createValidResult,
  freezeValidationResult,
} from './validation-results';
/**
 * Composed validation runtime that attaches to any `WtEngine` via its internal lifecycle seam. Evaluates synchronous
 * validation rules, merges async validation results, and exposes cached per-field slices without subclassing
 * `WtEngine`.
 */
const HAS_IMPURE_VALIDATIONS = Symbol.for('welltaut.validation.hasImpure.v1');
export class WtValidation {
  readonly [HAS_IMPURE_VALIDATIONS] = (): boolean => this.rules.impureValidationPaths.size > 0;
  readonly engine: WtEngine;
  private readonly host: EngineInternalHost;

  private readonly batch = new ValidationBatch();
  private readonly inputs = new ValidationInputs();
  private readonly listeners = createValidationListeners();
  private readonly rules: ValidationRules;
  readonly #reader: ValidationReader;
  #statusRevision = 0;
  #suppressed = false;
  #applyingAsync = false;
  #importedDraftReset = false;
  #detachObserver: (() => void) | null = null;

  constructor(engine: WtEngine) {
    this.engine = engine;
    this.host = getEngineInternalHost(engine);

    this.rules = new ValidationRules(engine, this.host, this.batch);
    this.#reader = new ValidationReader(this, this.host, this.rules, this.inputs);

    this.registerValidator(
      ValidationRuleName.Required,
      (value) => value !== undefined && value !== null && value !== '',
    );
    this.registerValidator(ValidationRuleName.RequiredTrue, (value) => value === true);
    this.registerValidator(ValidationRuleName.Email, (value) => {
      if (value === undefined || value === null || value === '') return true;
      if (typeof value !== 'string') return false;
      return isValidEmailAddress(value);
    });

    this.#detachObserver = this.host.attachLifecycleObserver({
      onCompile: (schema) => {
        this.#withoutValidationNotifications(() => this.inputs.asyncValidationSource?.cancelAllPending?.());
        this.rules.fieldSliceCache.clear();
        this.batch.hasPendingValidationChange = false;
        this.rules.initializeValidationRules(schema);
        this.inputs.drafts.clear();
        this.#publish(false, true, { kind: 'reset' });
      },

      ...this.rules.schemaObserver(),
      beginNestedTransaction: () => this.batch.beginNested(),
      onRollback: () => {
        this.batch.rollbackOuter();
        const previous = this.batch.validatorsBeforeBatch;
        this.batch.validatorsBeforeBatch = undefined;
        const changed = !!previous && this.#validatorResultsChanged(previous);
        this.#publish(changed, changed);
      },
      onAfterImportCommit: () => {
        const hadDrafts = this.inputs.drafts.size > 0;
        const source = this.inputs.asyncValidationSource;
        const hadResolvedResults = (source?.getResolvedResults().length ?? 0) > 0;
        const hadPending = (source?.getPendingPaths?.().length ?? 0) > 0;
        this.inputs.drafts.clear();
        this.#importedDraftReset = true;
        this.batch.hasPendingValidationChange ||= hadDrafts || hadResolvedResults || hadPending;
        this.#withoutValidationNotifications(() => source?.cancelAllPending?.());
      },
      onBeforeEmit: (changeSet, resetPaths, unchangedWrites, valueOnly, details) => {
        if (details?.positionValidations)
          for (const path of details.positionValidations) this.batch.pendingDirtyPaths.add(path);
        const replaced = this.batch.validatorsBeforeBatch !== undefined;
        this.batch.validatorsBeforeBatch = undefined;
        this.batch.hasPendingValidationChange = false;
        const { reset } = this.#clearCommittedDrafts(changeSet, resetPaths, unchangedWrites);
        this.#withoutValidationNotifications(() =>
          this.inputs.asyncValidationSource?.invalidateForChangeSet?.(changeSet),
        );
        if (valueOnly !== true) this.rules.invalidateCollectionMembership();
        const paths = this.rules.refreshDirtyValidations(
          changeSet,
          valueOnly === true && !details?.positionValidations && !this.listeners.validation.size,
        );
        this.#publish(
          true,
          true,
          reset,
          replaced || (this.inputs.asyncValidationSource && !this.inputs.asyncIndex) ? undefined : paths,
        );
      },
      onAfterSilentCommit: (changeSet, resetPaths, unchangedWrites, schemaChanged) => {
        const previous = this.batch.validatorsBeforeBatch;
        this.batch.validatorsBeforeBatch = undefined;
        const restoredSchema = schemaChanged && this.#importedDraftReset;
        const { reset, removedDraft } = this.#clearCommittedDrafts(changeSet, resetPaths, unchangedWrites);
        const paths = this.rules.refreshDirtyValidations(changeSet);
        const resultsChanged =
          this.batch.hasPendingValidationChange ||
          removedDraft ||
          paths.size > 0 ||
          (!!previous && this.#validatorResultsChanged(previous));
        this.batch.hasPendingValidationChange = false;
        this.#publish(
          resultsChanged,
          resultsChanged || !!restoredSchema,
          reset && schemaChanged ? { ...reset, schemaOnly: true } : reset,
          previous ? undefined : paths,
        );
      },
      onDestroy: () => {
        this.#disposeInternal();
      },
    });

    this.host.adapters.attach(this);
    if (engine.isCompiled()) {
      this.rules.initializeValidationRules(this.host.getReadonlySchema());
    }
  }

  #assertWritable(): void {
    assertNotPreview(this.host.isInPreview?.());
  }

  #assertCanMutate(): void {
    this.#assertWritable();
    this.host.adapters.assertWritable(this);
  }

  [COMPILE_WITH_EXTENSIONS](schema: WtSchema, options: AdapterCompileOptions): void {
    this.#assertWritable();
    const replacements = normalizeValidators(options.validators ?? []);
    // onCompile rebuilds the validation rules. Never run new callbacks against the old schema.
    this.host.compileWithExtensions(schema, options, () => {
      for (const [name, validate] of replacements) this.rules.customValidators.set(name, validate);
    });
  }

  /** Register a named pluggable validator (e.g. 'phone', 'iban', 'uuid'). */
  registerValidator(name: string, validate: CustomValidatorFn): void {
    this.registerValidators([[name, validate]]);
  }

  /**
   * Register named validators atomically. Names are trimmed and the last entry wins for a repeated name. A blank name
   * rejects the entire group before installation. Observers receive at most one update for changed results at the
   * transaction boundary.
   */
  registerValidators(entries: readonly (readonly [string, CustomValidatorFn])[]): void {
    this.#assertCanMutate();
    if (entries.length === 0) return;
    const replacements = normalizeValidators(entries);
    if (!this.engine.isCompiled() || this.inputs.disposed) {
      for (const [key, validate] of replacements) this.rules.customValidators.set(key, validate);
      return;
    }
    const schema = this.host.getReadonlySchema();
    const defer = this.engine.isInTransaction();
    // Keep registrations separate from structural changes that always require a refresh.
    if (defer) this.batch.validatorsBeforeBatch ??= new Map(this.rules.customValidators);
    const previous = new Map<string, ValidationResult | undefined>();
    for (const [path, field] of Object.entries(schema)) {
      if (field.validations?.some((rule) => replacements.has(rule.rule.trim()))) {
        previous.set(path, defer ? undefined : this.validateField(path));
      }
    }
    for (const [key, validate] of replacements) this.rules.customValidators.set(key, validate);
    let changed = false;
    for (const [path, before] of previous) {
      const field = schema[path];
      if (!field) continue;
      this.rules.updateValidationRulesForPath(path, field, schema);
      this.rules.syncResultCache.delete(path);
      if (!defer && !validationResultEqual(before, this.validateField(path))) changed = true;
    }
    if (changed) this.#publish(true, true, undefined, previous.keys());
  }

  #validatorResultsChanged(previous: ReadonlyMap<string, CustomValidatorFn>): boolean {
    // Registrations survive nested rollbacks. Compare both registries on the final state.
    for (const [path, rules] of this.rules.validationRules) {
      const replaced = rules.some(({ rule }) => {
        const key = rule.trim();
        return this.rules.customValidators.get(key) !== previous.get(key);
      });
      if (!replaced) continue;
      const before = this.rules.computeSyncValidation(path, rules, previous);
      if (!validationResultEqual(before, this.validateField(path))) return true;
    }
    return false;
  }

  hasValidator(name: string): boolean {
    return this.rules.customValidators.has(name.trim());
  }

  /** Read live rule membership without cloning the schema or evaluating the field. */
  [HAS_RULE](path: string, name: string): boolean {
    const key = name.trim();
    return this.rules.validationRules.get(path)?.some((rule) => rule.rule.trim() === key) ?? false;
  }

  validateField(path: string): ValidationResult {
    this.#reader.assertCommittedRead(true);
    const rules = this.rules.validationRules.get(path);
    if (!rules || rules.length === 0) {
      return createValidResult(path);
    }
    if (!this.rules.impureValidationPaths.has(path) && !this.engine.isInTransaction()) {
      const cached = this.rules.syncResultCache.get(path);
      if (cached) {
        return cached;
      }
    }

    const result = this.rules.computeSyncValidation(path, rules);
    if (this.engine.isCompiled() && !this.engine.isInTransaction() && !this.rules.impureValidationPaths.has(path)) {
      this.rules.syncResultCache.set(path, result);
    }
    return result;
  }

  validateFieldValue(path: string, value: EngineValue): ValidationResult {
    if (this.inputs.disposed || !this.engine.isCompiled() || !this.engine.isFieldVisible(path))
      return createValidResult(path);
    this.#reader.assertCommittedRead();
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return withIssue(createValidResult(path), ValidationRuleName.Numeric, 'Expected a finite number');
    }
    if (value !== null && this.engine.isDecimalInput(path)) {
      if (typeof value !== 'string') {
        return withIssue(
          createValidResult(path),
          ValidationRuleName.Numeric,
          'Decimal inputs require a decimal string or null',
        );
      }
      try {
        value = canonicalDecimal(value, this.engine.getDecimalOptions());
      } catch (error) {
        if (!(error instanceof DecimalError)) throw error;
        return withIssue(createValidResult(path), ValidationRuleName.Numeric, error.message);
      }
    }
    const rules = this.rules.validationRules.get(path);
    if (!rules || rules.length === 0) {
      return createValidResult(path);
    }

    return this.rules.evaluateRules(path, value, rules);
  }

  validateAll(): readonly ValidationResult[] {
    this.#reader.assertCommittedRead(true);
    const results: ValidationResult[] = [];
    for (const path of this.rules.validationRules.keys()) {
      results.push(this.validateField(path));
    }
    return Object.freeze(results);
  }

  validatePaths(paths: readonly string[]): readonly ValidationResult[] {
    this.#reader.assertCommittedRead(true);
    const seen = new Set<string>();
    const results: ValidationResult[] = [];
    for (const path of paths) {
      if (seen.has(path)) continue;
      seen.add(path);
      results.push(this.validateField(path));
    }
    return Object.freeze(results);
  }

  validateSubtree(prefix: string): readonly ValidationResult[] {
    this.#reader.assertCommittedRead();
    // The legacy API uses rule insertion order, including after a move.
    const matches: ValidationRule[] = [];
    for (const { path } of subtree(this.host.validationIndex, prefix)) {
      const rule = this.rules.validationRules.get(path)?.[0];
      if (rule) matches.push(rule);
    }
    matches.sort((a, b) => a.order - b.order);
    return Object.freeze(matches.map(({ path }) => this.validateField(path)));
  }

  setAsyncValidationSource(source: AsyncValidationSource | null): void {
    this.#replaceAsyncSource(source);
  }

  [ATTACH_ASYNC_INDEX](source: AsyncValidationSource, index: AsyncIndex): void {
    this.#replaceAsyncSource(source, index);
  }

  [STAGE_ASYNC](commit: () => void, discard?: () => void): void {
    if (this.inputs.disposed) discard?.();
    else this.batch.stagedAsync.push({ commit, discard });
  }

  #replaceAsyncSource(source: AsyncValidationSource | null, index?: AsyncIndex): void {
    this.#assertCanMutate();
    if (this.inputs.disposed) {
      this.#destroyAsyncSource(source);
      return;
    }
    if (this.engine.isInTransaction()) {
      this[STAGE_ASYNC](
        () => this.#replaceAsyncSource(source, index),
        index ? () => this.#destroyAsyncSource(source) : undefined,
      );
      return;
    }
    if (this.inputs.asyncValidationSource === source) return;
    const previous = this.inputs.asyncValidationSource;
    this.inputs.asyncValidationSource = source;
    this.inputs.asyncIndex = index;
    this.#destroyAsyncSource(previous);
    this.#publish(this.listeners.validation.size > 0, true);
  }

  clearAsyncValidationSource(source: AsyncValidationSource): void {
    this.#assertWritable();
    if (this.inputs.asyncValidationSource === source) {
      this.setAsyncValidationSource(null);
    }
  }

  getValidationResults(): readonly ValidationResult[] {
    this.#reader.assertCommittedRead();
    return this.#reader.collectValidationResults();
  }

  getValidationSummary(): Promise<ValidationSummary> {
    return this.withValidationSummary((summary) => summary);
  }

  /** Deliver the current summary in the same turn it is read, after pending validation settles. */
  withValidationSummary<T>(consume: (summary: ValidationSummary) => T): Promise<T> {
    this.#reader.assertCommittedRead();
    return this.#reader.consumeSummary(consume);
  }

  /** Query declarations by scope, or retain the original exact-path summary. */
  getValidationStatus(query: ValidationQuery): ValidationStatus;
  getValidationStatus(paths?: readonly string[]): ValidationStatus;
  getValidationStatus(query?: ValidationQuery | readonly string[]): ValidationStatus {
    return this.#reader.getValidationStatus(query);
  }

  /** Project synchronous validation in the engine's existing preview frame. */
  withPreview<Result>(commands: ActionCommand[], project: ValidationPreviewCallback<Result>): Result {
    return this.#reader.withPreview(commands, project);
  }

  #clearCommittedDrafts(
    changeSet: ChangeSet,
    resetPaths?: ReadonlySet<string>,
    unchangedWrites?: ReadonlySet<string>,
  ): { readonly reset?: DraftReset; readonly removedDraft: boolean } {
    const schema = this.host.getReadonlySchema();
    const removedPaths = changeSet.deletedPaths.filter((path) => !Object.hasOwn(schema, path));
    const removed = removedPaths.length > 0 ? { removedPaths } : {};
    if (this.#importedDraftReset) {
      this.#importedDraftReset = false;
      this.inputs.drafts.clear();
      return { reset: { kind: 'reset', ...removed }, removedDraft: false };
    }

    const paths = draftResetPaths(changeSet, this.batch.pendingCandidatePaths, resetPaths, unchangedWrites);
    let removedDraft = false;
    for (const path of paths) {
      if (this.inputs.drafts.delete(path)) removedDraft = true;
    }
    return {
      ...(paths.size > 0 ? { reset: { kind: 'reset', paths, ...removed } } : {}),
      removedDraft,
    };
  }

  #withoutValidationNotifications<T>(action: () => T): T {
    const previous = this.#suppressed;
    this.#suppressed = true;
    try {
      return action();
    } finally {
      this.#suppressed = previous;
    }
  }

  /** Store rejected edit text and its issue without changing committed engine state. */
  setDraft(path: string, draft: FieldDraft | undefined): void {
    this.#assertCanMutate();
    if (this.inputs.disposed) return;
    if (
      draft &&
      (!this.engine.isCompiled() ||
        !Object.hasOwn(this.host.getReadonlySchema(), path) ||
        !this.engine.isFieldVisible(path))
    )
      return;
    const next =
      draft &&
      Object.freeze({
        text: draft.text,
        ...(draft.canonical ? { canonical: true } : {}),
        message: draft.message,
        ...(draft.code === undefined ? {} : { code: draft.code }),
      });
    if (this.engine.isInTransaction()) {
      this.batch.stageDraft(path, next);
      return;
    }
    const changed = this.#applyDraft(path, next);
    if (changed !== undefined) this.#publish(changed, changed, { kind: 'edit', path }, []);
  }

  /** Undefined means no edit. A text-only edit leaves the visible issue intact. */
  #applyDraft(path: string, draft: FieldDraft | undefined): boolean | undefined {
    const previous = this.inputs.drafts.get(path);
    const status = previous?.message !== draft?.message || previous?.code !== draft?.code;
    if (!status && previous?.text === draft?.text && previous?.canonical === draft?.canonical) return;
    if (draft) this.inputs.drafts.set(path, draft);
    else this.inputs.drafts.delete(path);
    return status;
  }

  /** Snapshot rejected edits for adapters that temporarily tear down validation. */
  getDrafts(): ReadonlyMap<string, FieldDraft> {
    return new Map(this.inputs.drafts);
  }

  /** Subscribe to editor updates and committed edit resets. */
  [SUBSCRIBE_DRAFTS](listener: (change: FieldDraftChange) => void): () => void {
    this.#assertWritable();
    if (this.inputs.disposed) return () => {};
    this.listeners.draft.add(listener);
    return () => {
      this.#assertWritable();
      this.listeners.draft.delete(listener);
    };
  }

  /** Observe committed resets for a single editor. */
  [SUBSCRIBE_RESET](path: string, listener: () => void): () => void {
    this.#assertWritable();
    if (this.inputs.disposed) return () => {};
    const group = this.listeners.reset.get(path) ?? new Set<() => void>();
    this.listeners.reset.set(path, group);
    group.add(listener);
    return () => {
      this.#assertWritable();
      if (group.delete(listener) && group.size === 0) this.listeners.reset.delete(path);
    };
  }

  getValidationStatusRevision(): number {
    return this.#statusRevision;
  }

  /** Subscribe to changes to committed validation, evaluation, or pending async work. */
  subscribeToValidationStatus(listener: () => void): () => void {
    this.#assertWritable();
    if (this.inputs.disposed) return () => {};
    this.listeners.status.add(listener);
    return () => {
      this.#assertWritable();
      this.listeners.status.delete(listener);
    };
  }

  /** Notifies status consumers without emitting a state ChangeSet. */
  [NOTIFY_VALIDATION_STATUS](paths: Iterable<string> = [], results = false): void {
    this.#assertCanMutate();
    this.#publish(results, true, undefined, paths);
  }

  /** Merge the committed validation, status and editor deltas before any listener runs. */
  #publish(results: boolean, status: boolean, draft?: FieldDraftChange, paths?: Iterable<string>): void {
    if (this.#suppressed || this.inputs.disposed) return;
    if (this.engine.isInTransaction() || this.#applyingAsync) {
      this.batch.stagePendingValidation(status, results, paths);
      return;
    }
    if (this.batch.stagedAsync.length) {
      this.#applyingAsync = true;
      try {
        for (const edit of this.batch.stagedAsync.splice(0)) edit.commit();
      } finally {
        this.#applyingAsync = false;
      }
    }
    const pending = this.batch.pendingValidation;
    if (pending) {
      this.batch.pendingValidation = undefined;
      status ||= pending.status;
      results ||= pending.results;
      if (pending.allPaths) paths = undefined;
      else if (paths && pending.paths.size) paths = [...paths, ...pending.paths];
    }
    const edits = this.batch.stagedDrafts;
    this.batch.stagedDrafts = undefined;
    if (edits) {
      const schema = this.host.getReadonlySchema();
      for (const [path, next] of edits) {
        if (
          (draft?.kind === 'reset' && (!draft.paths || draft.paths.has(path))) ||
          (next !== undefined &&
            (!this.engine.isCompiled() || !Object.hasOwn(schema, path) || !this.engine.isFieldVisible(path)))
        ) {
          edits.delete(path);
          continue;
        }
        const changed = this.#applyDraft(path, next);
        if (changed === undefined) edits.delete(path);
        else if (changed) status = results = true;
      }
    }
    const legacyReset = draft;
    const draftUpdated = Boolean(edits?.size);
    if (edits?.size) {
      if (!draft && edits.size === 1) {
        const [path] = edits.keys();
        if (path !== undefined) draft = { kind: 'edit', path };
      }
      if (paths) paths = [...paths, ...edits.keys()];
    }
    if (!status && !draft && !results && !draftUpdated) return;
    if (status) this.#statusRevision++;
    // Engine-reading custom validators do not have a static dependency list.
    if (results && paths && this.rules.impureValidationPaths.size)
      paths = [...paths, ...this.rules.impureValidationPaths];
    this.host.adapters.validation(this, {
      status,
      draft,
      draftUpdated,
      paths,
      notify: () => {
        if (results) {
          try {
            this.notifyValidationListeners(false);
          } catch (error) {
            safeLogError(this.host.getLogger(), 'Validation notification error:', error);
          }
        }
        if (status) notifyValidationStatus(this.host, this.listeners.status);
        if (legacyReset) publishDraftChange(this.host, this.listeners, legacyReset);
        if (edits)
          for (const path of edits.keys()) publishDraftChange(this.host, this.listeners, { kind: 'edit', path });
      },
    });
  }

  getValidationState(path: string): ValidationResult | undefined {
    this.#reader.assertCommittedRead();
    return this.#getMergedFieldValidation(path);
  }

  subscribeToValidations(listener: (results: readonly ValidationResult[]) => void): () => void {
    this.#assertWritable();
    if (this.inputs.disposed) return () => {};
    this.listeners.validation.add(listener);
    return () => {
      this.#assertWritable();
      this.listeners.validation.delete(listener);
    };
  }

  /**
   * Field-scoped, referentially stable slice for fine-grained UI subscriptions. Compares only this field's value,
   * visibility, and merged sync+async validation state.
   */
  getFieldSlice(path: string): FieldSlice {
    this.#reader.assertCommittedRead();
    const compiled = !this.inputs.disposed && this.engine.isCompiled();
    const node = this.inputs.disposed ? undefined : this.host.getRawBlackboardNode(path);
    const value = node?.kind === 'value' ? node.value : undefined;
    const visible = compiled ? this.engine.isFieldVisible(path) : true;
    const validation = compiled ? this.#getMergedFieldValidation(path) : undefined;
    const evaluationError = compiled ? this.#reader.getEvaluationError(path) : undefined;
    const draft = compiled && visible ? this.inputs.drafts.get(path) : undefined;
    const error = draft?.message ?? validation?.errors[0]?.message ?? evaluationError?.message;
    const isValid = (validation?.valid ?? true) && evaluationError === undefined;

    const cached = this.rules.fieldSliceCache.get(path);
    const sameValidation = cached !== undefined && validationResultEqual(cached.validation, validation);
    if (
      cached &&
      cached.visible === visible &&
      cached.isValid === isValid &&
      cached.error === error &&
      evalErrorsEqual(cached.evaluationError, evaluationError) &&
      valuesEqual(cached.value, value) &&
      cached.draft === draft &&
      sameValidation
    ) {
      return cached;
    }

    const slice: FieldSlice = Object.freeze({
      path,
      value: value !== undefined ? freezeEngineValue(value) : undefined,
      visible,
      validation: sameValidation ? cached?.validation : validation,
      isValid,
      error,
      ...(evaluationError ? { evaluationError: freezeEvalError(evaluationError) } : {}),
      ...(draft ? { draft } : {}),
    });
    if (!this.engine.isInTransaction()) this.rules.fieldSliceCache.set(path, slice);
    return slice;
  }

  /** Pushes merged validation results to subscribers without emitting a state ChangeSet (I5). */
  notifyValidationListeners(notifyStatus = true): void {
    this.#assertCanMutate();
    if (this.#suppressed || this.inputs.disposed) return;
    if (notifyStatus) this.#publish(true, true);
    else this.#runValidations();
  }

  destroy(): void {
    this.#assertWritable();
    this.#disposeInternal();
  }

  #destroyAsyncSource(source: AsyncValidationSource | null): void {
    try {
      const immediate =
        source && this.engine.isInTransaction()
          ? (source as { [DESTROY_ASYNC]?: () => void })[DESTROY_ASYNC]
          : undefined;
      if (immediate) immediate.call(source);
      else if (source?.destroy) source.destroy();
      else if (this.inputs.disposed) source?.cancelAllPending?.();
    } catch (error) {
      safeLogError(this.host.getLogger(), 'Async validation source destroy error:', error);
    }
  }

  #disposeInternal(): void {
    if (this.inputs.disposed) return;
    this.inputs.disposed = true;
    this.host.adapters.detach(this);
    this.batch.discard();
    this.#detachObserver?.();
    this.#detachObserver = null;
    const asyncSource = this.inputs.asyncValidationSource;
    this.inputs.asyncValidationSource = null;
    this.inputs.asyncIndex = undefined;
    this.#withoutValidationNotifications(() => this.#destroyAsyncSource(asyncSource));
    this.rules.clear();
    this.inputs.drafts.clear();
    this.batch.validatorsBeforeBatch = undefined;
    this.listeners.draft.clear();
    this.listeners.reset.clear();
    this.listeners.validation.clear();
    this.#statusRevision++;
    notifyValidationStatus(this.host, this.listeners.status);
    this.listeners.status.clear();
  }

  #getMergedFieldValidation(path: string): ValidationResult {
    const fieldResult = this.validateField(path);
    if (this.engine.isCompiled() && !this.engine.isFieldVisible(path)) return fieldResult;
    const draft = this.inputs.drafts.get(path);
    let result = fieldResult;
    const resolved = this.inputs.asyncIndex?.resolved;
    if (resolved) {
      const entry = resolved.get(path);
      if (entry) result = mergeResults(result, entry);
    } else
      for (const entry of this.inputs.asyncValidationSource?.getResolvedResults() ?? []) {
        if (entry.path === path) result = mergeResults(result, entry);
      }
    return draft === undefined ? result : withIssue(result, ValidationRuleName.Draft, draft.message, draft.code);
  }

  #runValidations(): void {
    if (!this.listeners.validation.size) return;
    emitValidationResults(this.host, this.listeners.validation, this.getValidationResults());
  }
}
