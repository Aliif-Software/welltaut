import type { ValidationContext } from './calculate.mjs';
import type { Input, ValidationQuery, ValidationResult, ValidationStatus } from './calculate.mjs';
import { Engine, request } from './engine.mts';
import { WtProtocolError } from './errors.mts';
import { immutable, sameData } from './immutable.mts';
import { checkQuery, selectedFields } from './validation-query.mts';
import { Validators, type CustomValidator } from './validators.mts';

export interface AsyncValidationSource {
  readonly coreEvidence?: boolean;
  waitForPending(): Promise<readonly ValidationResult[]>;
  getResolvedResults(): readonly ValidationResult[];
  getPendingPaths?(): readonly string[];
  destroy?(): void;
  cancelAllPending?(): void;
  reconcile?(): void;
}
export interface FieldDraft {
  readonly text: string;
  readonly message: string;
  readonly code?: string;
}
export interface FieldDraftChange {
  kind: 'edit' | 'reset';
  path?: string;
  paths?: readonly string[];
}
export const subscribeDrafts = Symbol.for('welltaut.adapter.drafts.v1');
export const subscribeReset = Symbol.for('welltaut.adapter.reset.v1');
const hasRule = Symbol.for('welltaut.adapter.rule.v1');

export class WtValidation {
  readonly engine: Engine;
  readonly #detach: () => void;
  readonly #validators: Validators;
  readonly #results = new Set<(results: readonly ValidationResult[]) => void>();
  readonly #statuses = new Set<() => void>();
  #source?: AsyncValidationSource;
  #disposed = false;
  readonly #slices = new Map<string, ReturnType<WtValidation['readFieldSlice']>>();
  readonly #drafts = new Map<string, FieldDraft>();
  readonly #editListeners = new Set<(change: FieldDraftChange) => void>();
  readonly #resetListeners = new Set<(paths: readonly string[] | null) => void>();
  #revision = 0;

  constructor(engine: Engine) {
    this.engine = engine;
    this.#validators = new Validators(engine);
    const updates = engine.observeUpdates((change, unchangedImport) => {
      if (unchangedImport && !this.#source && !this.#drafts.size) return;
      this.#source?.reconcile?.();
      const touched = change
        ? [
            ...new Set([
              ...Object.keys(change.values),
              ...Object.keys(change.errors),
              ...Object.keys(change.visibilityChanges ?? {}),
              ...(change.deletedPaths ?? []),
            ]),
          ]
        : null;
      let removed = false;
      if (touched === null) {
        removed = this.#drafts.size > 0;
        this.#drafts.clear();
      } else {
        for (const path of touched) if (this.#drafts.delete(path)) removed = true;
      }
      if (!change) this.#slices.clear();
      else for (const path of change.deletedPaths ?? []) this.#slices.delete(path);
      this.#validators.refresh(change);
      this.notifyValidationListeners();
      if (removed) this.#emit(this.#editListeners, { kind: 'reset', ...(touched ? { paths: touched } : {}) });
      this.#emit(this.#resetListeners, touched);
    });
    const rollback = engine.observeRollback(() => this.#validators.invalidate());
    const dispose = engine.session.onRevision((revision) => {
      if (revision === null) this.destroy();
    });
    this.#detach = () => {
      updates();
      rollback();
      dispose();
    };
  }

  get session() {
    return this.engine.session;
  }
  setAsyncValidationSource(source: AsyncValidationSource | null) {
    const next = source ?? undefined;
    if (this.#disposed) {
      this.#release(next);
      return;
    }
    if (this.#source === next) return;
    const previous = this.#source;
    this.#source = next;
    this.#release(previous);
    this.#notify();
  }
  clearAsyncValidationSource(source: AsyncValidationSource) {
    if (this.#source === source) this.setAsyncValidationSource(null);
  }
  #release(source?: AsyncValidationSource) {
    try {
      if (source?.destroy) source.destroy();
      else if (this.#disposed) source?.cancelAllPending?.();
    } catch (error) {
      this.engine.logError('Async validation source destroy error:', error);
    }
  }
  [hasRule](path: string, name: string) {
    return (
      this.engine.isCompiled() &&
      !!this.engine.explain(path).validations?.some((rule) => rule.rule.trim() === name.trim())
    );
  }
  [subscribeDrafts](listener: (change: FieldDraftChange) => void) {
    this.#editListeners.add(listener);
    return () => {
      this.#editListeners.delete(listener);
    };
  }
  [subscribeReset](listener: (paths: readonly string[] | null) => void) {
    this.#resetListeners.add(listener);
    return () => {
      this.#resetListeners.delete(listener);
    };
  }
  getDrafts(): ReadonlyMap<string, FieldDraft> {
    return new Map(this.#drafts);
  }
  setDraft(path: string, draft: FieldDraft | undefined) {
    if (this.#disposed) return;
    if (
      draft &&
      (!this.engine.isCompiled() || !Object.hasOwn(this.engine.getSchema(), path) || !this.engine.isFieldVisible(path))
    )
      return;
    const previous = this.#drafts.get(path);
    const status = previous?.message !== draft?.message || previous?.code !== draft?.code;
    if (!status && previous?.text === draft?.text) return;
    if (draft)
      this.#drafts.set(
        path,
        Object.freeze({
          text: draft.text,
          message: draft.message,
          ...(draft.code === undefined ? {} : { code: draft.code }),
        }),
      );
    else this.#drafts.delete(path);
    if (status) this.#notify();
    this.#emit(this.#editListeners, { kind: 'edit', path });
  }
  candidateContext(path: string, value: Input) {
    return this.#validators.context(path, value);
  }
  #context(query: ValidationQuery): ValidationContext {
    const selection = selectedFields(this.engine.readSession, query);
    const context = this.#validators.context(undefined, undefined, selection);
    const extra: ValidationResult[] = [];
    for (const [path, draft] of this.#drafts) {
      if (selection && !selection.has(path)) continue;
      const error = {
        rule: 'draft',
        message: draft.message,
        ...(draft.code === undefined ? {} : { code: draft.code }),
      };
      extra.push({ path, valid: false, errors: [error], warnings: [] });
    }
    if (this.#source && !this.#source.coreEvidence) {
      if (query && !Array.isArray(query)) context.opaque = true;
      else {
        extra.push(...this.#source.getResolvedResults());
        context.pending = this.#source.getPendingPaths?.() ?? [];
      }
    }
    if (extra.length) context.supplemental = extra;
    return context;
  }
  registerValidator(name: string, validator: CustomValidator) {
    this.registerValidators([[name, validator]]);
  }
  registerValidators(entries: readonly (readonly [string, CustomValidator])[]) {
    this.#validators.register(entries);
    if (this.engine.isCompiled()) this.#notify();
  }
  hasValidator(name: string) {
    return this.#validators.has(name);
  }
  getValidationStatusRevision() {
    return this.#revision;
  }
  getValidationStatus(selection?: ValidationQuery): ValidationStatus {
    if (this.engine.isInTransaction() && selection && !Array.isArray(selection))
      throw new WtProtocolError(
        'WT_TRANSACTION_ALREADY_ACTIVE',
        '',
        'Scoped validation queries require committed state.',
        { operation: 'getValidationStatus' },
      );
    checkQuery(selection);
    const query = selection ?? null;
    if (this.#disposed || !this.engine.isCompiled())
      return {
        valid: true,
        ready: false,
        results: [],
        issues: [],
        pendingPaths: [],
        evaluationErrors: {},
        errorsByPath: {},
      };
    const context = this.#context(query);
    return immutable(request(this.engine.readSession, { validationView: { query, context } }).status);
  }
  getValidationResults() {
    return this.getValidationStatus().results;
  }
  getValidationState(path: string) {
    return this.getValidationStatus([path]).results[0];
  }
  getFieldSlice(path: string) {
    const previous = this.#slices.get(path);
    const next = this.readFieldSlice(path);
    if (previous && previous.draft === next.draft && sameData(previous, next)) return previous;
    if (previous && sameData(previous.validation, next.validation)) next.validation = previous.validation;
    const slice = immutable(next);
    if (!this.engine.isInTransaction() && !this.#disposed) this.#slices.set(path, slice);
    return slice;
  }
  private readFieldSlice(path: string) {
    const status = this.getValidationStatus([path]);
    const validation = status.results[0];
    const explanation =
      this.engine.isCompiled() && !this.#disposed ? this.engine.explain(path) : { value: undefined, visible: true };
    const evaluationError = status.evaluationErrors[path];
    const draft = explanation.visible ? this.#drafts.get(path) : undefined;
    return {
      path,
      value: explanation.value,
      visible: explanation.visible,
      validation,
      isValid: (validation?.valid ?? true) && !evaluationError,
      error: draft?.message ?? validation?.errors[0]?.message ?? evaluationError?.message,
      ...(evaluationError ? { evaluationError } : {}),
      ...(draft ? { draft } : {}),
    };
  }
  validateField(path: string) {
    return immutable(
      request(this.engine.readSession, { validate: { path, context: this.#validators.context(path) } }).result,
    );
  }
  validateFieldValue(path: string, value: Input) {
    return immutable(
      request(this.engine.readSession, { validate: { path, value, context: this.#validators.context(path, value) } })
        .result,
    );
  }
  validateAll() {
    return immutable(this.getValidationResults().map((result) => this.validateField(result.path)));
  }
  validatePaths(paths: readonly string[]) {
    return immutable([...new Set(paths)].map((path) => this.validateField(path)));
  }
  validateSubtree(prefix: string) {
    return immutable(
      this.validateAll().filter(
        ({ path }) => path === prefix || path.startsWith(prefix + '.') || path.startsWith(prefix + '['),
      ),
    );
  }
  getValidationSummary() {
    return this.withValidationSummary((summary) => summary);
  }
  async withValidationSummary<T>(
    consume: (
      summary: Pick<ValidationStatus, 'valid' | 'ready' | 'results' | 'errorsByPath' | 'evaluationErrors'>,
    ) => T,
  ) {
    let source;
    do {
      source = this.#source;
      await source?.waitForPending();
    } while (source !== this.#source || source?.getPendingPaths?.().length);
    const { valid, ready, results, errorsByPath, evaluationErrors } = this.getValidationStatus();
    return consume(immutable({ valid, ready, results, errorsByPath, evaluationErrors }));
  }
  subscribeToValidations(listener: (results: readonly ValidationResult[]) => void) {
    this.#results.add(listener);
    return () => {
      this.#results.delete(listener);
    };
  }
  subscribeToValidationStatus(listener: () => void) {
    this.#statuses.add(listener);
    return () => {
      this.#statuses.delete(listener);
    };
  }
  #emit<T>(listeners: Set<(arg: T) => void>, arg: T) {
    for (const listener of [...listeners]) {
      try {
        listener(arg);
      } catch (error) {
        this.engine.logError('Validation listener failed', error);
      }
    }
  }
  notifyValidationListeners(notifyStatus = true) {
    if (this.#disposed) return;
    if (this.#results.size) this.#emit(this.#results, this.getValidationResults());
    if (notifyStatus) this.notifyStatus();
  }
  notifyStatus() {
    if (this.#disposed) return;
    this.#revision++;
    this.#emit(this.#statuses, undefined);
  }
  #notify() {
    if (this.#results.size) this.#emit(this.#results, this.getValidationResults());
    this.notifyStatus();
  }
  destroy() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#detach();
    const source = this.#source;
    this.#source = undefined;
    this.#release(source);
    this.#results.clear();
    this.#statuses.clear();
    this.#editListeners.clear();
    this.#resetListeners.clear();
    this.#drafts.clear();
    this.#slices.clear();
  }
}
