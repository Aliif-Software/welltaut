import type { AsyncValidationService } from './async-validation.mjs';
import type { Input, ValidationQuery, ValidationResult, ValidationStatus } from './calculate.mjs';
import { Engine, request } from './engine.mts';
import { Validators, type CustomValidator } from './validators.mts';

export class WtValidation {
  readonly engine: Engine;
  readonly #detach: () => void;
  readonly #validators: Validators;
  readonly #results = new Set<(results: readonly ValidationResult[]) => void>();
  readonly #statuses = new Set<() => void>();
  #source?: AsyncValidationService;
  #revision = 0;

  constructor(engine: Engine) {
    this.engine = engine;
    this.#validators = new Validators(engine);
    this.#detach = engine.observeUpdates((change) => {
      this.#validators.refresh(change);
      this.#notify();
    });
  }

  get session() {
    return this.engine.session;
  }
  setAsyncValidationSource(source: AsyncValidationService) {
    this.#source = source;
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
  getValidationStatus(query: ValidationQuery = null): ValidationStatus {
    if (!this.engine.isCompiled())
      return {
        valid: true,
        ready: false,
        results: [],
        issues: [],
        pendingPaths: [],
        evaluationErrors: {},
        errorsByPath: {},
      };
    const context = this.#validators.context(Array.isArray(query) && query.length === 1 ? query[0] : undefined);
    return request(this.session, { validationView: { query, context } }).status;
  }
  getValidationResults() {
    return this.getValidationStatus().results;
  }
  getValidationState(path: string) {
    return this.getValidationStatus([path]).results[0];
  }
  getFieldSlice(path: string) {
    const status = this.getValidationStatus([path]);
    const validation = status.results[0];
    const explanation = this.engine.explain(path);
    return {
      path,
      value: explanation.value,
      visible: explanation.visible,
      validation,
      isValid: validation?.valid ?? true,
      error: validation?.errors[0]?.message,
      ...(status.evaluationErrors[path] ? { evaluationError: status.evaluationErrors[path] } : {}),
    };
  }
  validateField(path: string) {
    return request(this.session, { validate: { path, context: this.#validators.context(path) } }).result;
  }
  validateFieldValue(path: string, value: Input) {
    return request(this.session, { validate: { path, value, context: this.#validators.context(path, value) } }).result;
  }
  validateAll() {
    return this.getValidationResults().map((result) => this.validateField(result.path));
  }
  validatePaths(paths: readonly string[]) {
    return [...new Set(paths)].map((path) => this.validateField(path));
  }
  validateSubtree(prefix: string) {
    return this.validateAll().filter(
      ({ path }) => path === prefix || path.startsWith(prefix + '.') || path.startsWith(prefix + '['),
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
    } while (source !== this.#source || source?.getPendingPaths().length);
    const { valid, ready, results, errorsByPath, evaluationErrors } = this.getValidationStatus();
    return consume({ valid, ready, results, errorsByPath, evaluationErrors });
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
  #notify() {
    this.#revision++;
    if (this.#results.size) {
      const results = this.getValidationResults();
      for (const listener of [...this.#results]) listener(results);
    }
    for (const listener of [...this.#statuses]) listener();
  }
  destroy() {
    this.#detach();
    this.#source?.destroy();
    this.#source = undefined;
    this.#results.clear();
    this.#statuses.clear();
  }
}
