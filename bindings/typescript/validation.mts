import type { ValidationContext } from './calculate.mjs';
import type { Input, ValidationQuery, ValidationResult, ValidationStatus } from './calculate.mjs';
import { Engine, type Commit, compileExtensions, type CompileExtensions } from './engine.mts';
import { WtProtocolError } from './errors.mts';
import { immutable, sameData } from './immutable.mts';
import { internalHost } from './lifecycle.mts';
import { request } from './request.mts';
import { ValidationDelivery } from './validation-delivery.mts';
import { checkQuery, selectedFields } from './validation-query.mts';
import { ValidationRules } from './validation-rules.mts';
import { Validators, type CustomValidator } from './validators.mts';

export interface AsyncValidationSource {
  readonly coreEvidence?: boolean;
  waitForPending(): Promise<readonly ValidationResult[]>;
  getResolvedResults(): readonly ValidationResult[];
  getPendingPaths?(): readonly string[];
  destroy?(): void;
  cancelAllPending?(): void;
  reconcile?(): boolean | void;
}
export interface FieldDraft {
  /** Numeric text already uses the engine's decimal separator. */
  readonly canonical?: boolean;
  readonly text: string;
  readonly message: string;
  readonly code?: string;
}
export interface FieldDraftChange {
  kind: 'edit' | 'reset';
  path?: string;
  paths?: ReadonlySet<string>;
  removedPaths?: readonly string[];
  schemaOnly?: boolean;
}
export const subscribeDrafts = Symbol.for('welltaut.adapter.drafts.v1');
export const subscribeReset = Symbol.for('welltaut.adapter.reset.v1');
const hasRule = Symbol.for('welltaut.adapter.rule.v1');

const stageAsync = Symbol.for('welltaut.validation.stageAsync.v1');
const notifyValidationStatus = Symbol.for('welltaut.validation.status.v1');
const hasImpure = Symbol.for('welltaut.validation.hasImpure.v1');

export class WtValidation {
  readonly engine: Engine;
  readonly #detach: () => void;
  readonly #validators: Validators;
  readonly #results = new Set<(results: readonly ValidationResult[]) => void>();
  readonly #statuses = new Set<() => void>();
  #source?: AsyncValidationSource;
  #disposed = false;
  private readonly rules: ValidationRules<ReturnType<WtValidation['readFieldSlice']>>;
  readonly #delivery: ValidationDelivery;
  readonly #drafts = new Map<string, FieldDraft>();
  private readonly listeners = {
    draft: new Set<(change: FieldDraftChange) => void>(),
    reset: new Set<(paths: readonly string[] | null) => void>(),
  };
  #revision = 0;
  #beforeRegistration?: Validators;

  constructor(engine: Engine) {
    this.engine = engine;
    engine.assertWritable();
    this.#validators = new Validators(engine);
    this.rules = new ValidationRules(engine, this.#validators);
    this.#delivery = new ValidationDelivery(engine, this, (notice) => {
      if (this.#disposed) return;
      if (notice.status) this.#revision++;
      if (notice.results) {
        try {
          this.notifyValidationListeners(false);
        } catch (error) {
          this.engine.logError('Validation notification error:', error);
        }
      }
      if (notice.status) this.#emit(this.#statuses, undefined);
      if (notice.draft?.kind === 'reset') {
        this.#emit(this.listeners.draft, notice.draft);
        this.#emit(this.listeners.reset, notice.draft.paths ? [...notice.draft.paths] : null);
      }
      for (const path of notice.edits) this.#emit(this.listeners.draft, { kind: 'edit', path });
    });
    const updates = engine.observeUpdates((commit) => this.#committed(commit));
    const rollback = engine.observeRollback(() => this.#validators.invalidate());
    const teardown = engine[internalHost].attachLifecycleObserver({ onDestroy: () => this.destroy() });
    const dispose = engine.session.onRevision((revision) => {
      if (revision === null) this.destroy();
    });
    this.#detach = () => {
      updates();
      rollback();
      teardown();
      dispose();
    };
  }

  #committed({ fields, imported, effective, schemaChanged, actions, pendingEffects }: Commit) {
    const invalidated = this.#source?.reconcile?.();
    const all = imported || !fields;
    const reset = new Set<string>();
    if (fields && !all) {
      for (const action of actions ?? []) {
        if ('type' in action && ['MOVE_ITEM', 'APPEND_ITEM', 'REMOVE_ITEM'].includes(action.type)) continue;
        reset.add(action.path);
        if ('type' in action && action.type === 'RESET' && action.payload?.scope === 'SUBTREE') {
          for (const path of Object.keys(this.engine.getSchema()))
            if (path.startsWith(action.path + '.') || path.startsWith(action.path + '[')) reset.add(path);
        }
      }
      for (const path of [
        ...Object.keys(fields.values),
        ...Object.keys(fields.errors),
        ...(fields.deletedPaths ?? []),
        ...(fields.replacedFields ?? []),
        ...(fields.writtenPaths ?? []),
        ...(fields.metadataChangedPaths ?? []),
      ])
        reset.add(path);
      for (const [path, visible] of Object.entries(fields.visibilityChanges ?? {})) if (!visible) reset.add(path);
    }
    const previous = this.#drafts.size;
    if (all) this.#drafts.clear();
    else for (const path of reset) this.#drafts.delete(path);
    const removed = previous !== this.#drafts.size;
    const change = all ? null : fields;
    this.#validators.refresh(change);
    const affected = this.rules.refresh(change);
    const draft: FieldDraftChange | undefined =
      all || reset.size
        ? {
            kind: 'reset',
            ...(!all && { paths: reset }),
            ...(fields?.removedFields?.length && { removedPaths: fields.removedFields }),
            ...(schemaChanged && !effective && { schemaOnly: true }),
          }
        : undefined;
    const status =
      !fields ||
      (!!imported && !!schemaChanged) ||
      !!fields.declarationsAdded ||
      !!effective ||
      removed ||
      !!affected?.size ||
      !!fields.removedFields?.length ||
      !!fields.membershipChangedPaths?.length ||
      !!invalidated;
    this.#delivery.publish(status, !!fields && status, affected, draft, pendingEffects);
  }

  get session() {
    return this.engine.session;
  }
  setAsyncValidationSource(source: AsyncValidationSource | null) {
    this.#assertWritable();
    if (this.engine.isInTransaction()) {
      this.engine.stageEffect(() => this.setAsyncValidationSource(source));
      return;
    }
    const next = source ?? undefined;
    if (this.#disposed) {
      this.#release(next);
      return;
    }
    if (this.#source === next) return;
    const previous = this.#source;
    this.#source = next;
    this.#release(previous);
    this.#delivery.publish(true, this.#results.size > 0);
  }
  clearAsyncValidationSource(source: AsyncValidationSource) {
    this.#assertWritable();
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
    if (!this.engine.isCompiled()) return false;
    const response = this.engine.readSession.execute({ schema: [path] });
    return response.ok && !!response.schema[path]?.validations?.some((rule) => rule.rule.trim() === name.trim());
  }
  [subscribeDrafts](listener: (change: FieldDraftChange) => void) {
    this.engine.assertWritable();
    if (this.#disposed) return () => {};
    this.listeners.draft.add(listener);
    return () => {
      this.engine.assertWritable();
      this.listeners.draft.delete(listener);
    };
  }
  [subscribeReset](path: string, reset: () => void) {
    this.engine.assertWritable();
    if (this.#disposed) return () => {};
    const listener = (paths: readonly string[] | null) => {
      if (!paths || paths.includes(path)) reset();
    };
    this.listeners.reset.add(listener);
    return () => {
      this.engine.assertWritable();
      this.listeners.reset.delete(listener);
    };
  }
  protected draftAt(path: string) {
    return this.#drafts.get(path);
  }
  getDrafts(): ReadonlyMap<string, FieldDraft> {
    return new Map(this.#drafts);
  }
  setDraft(path: string, draft: FieldDraft | undefined) {
    this.#assertWritable();
    if (this.#disposed) return;
    if (draft) {
      if (!this.engine.isCompiled()) return;
      const lookup = this.engine.readSession.execute({ lookup: path });
      if (!lookup.ok || !lookup.field?.visible) return;
    }
    if (this.engine.isInTransaction()) {
      const copy = draft && { ...draft };
      this.engine.stageEffect(() => this.setDraft(path, copy));
      return;
    }
    if (this.#delivery.resetting(path)) return;
    const previous = this.#drafts.get(path);
    const status = previous?.message !== draft?.message || previous?.code !== draft?.code;
    if (!status && previous?.text === draft?.text && previous?.canonical === draft?.canonical) return;
    if (draft)
      this.#drafts.set(
        path,
        Object.freeze({
          text: draft.text,
          ...(draft.canonical ? { canonical: true } : {}),
          message: draft.message,
          ...(draft.code === undefined ? {} : { code: draft.code }),
        }),
      );
    else this.#drafts.delete(path);
    this.#delivery.publish(status, status, [path], { kind: 'edit', path });
  }
  candidateContext(path: string, value: Input) {
    return this.#validators.context(path, value);
  }
  #context(query: ValidationQuery): ValidationContext {
    const selection = selectedFields(this.engine.readSession, query);
    const context = this.#validators.context(undefined, undefined, selection);
    if (!this.engine.isInTransaction() && !this.engine.inPreview()) {
      const cached: ValidationResult[] = [];
      for (const path of selection ?? this.rules.syncResultCache.keys()) {
        if (this.rules.impureValidationPaths.has(path) || this.#validators.impure.has(path)) continue;
        const result = this.rules.syncResultCache.get(path);
        if (result) cached.push(result);
      }
      if (cached.length) context.cached = cached;
    }
    const extra: ValidationResult[] = [];
    const paths = selection && selection.size < this.#drafts.size ? selection : this.#drafts.keys();
    for (const path of paths) {
      if (selection && !selection.has(path)) continue;
      const draft = this.#drafts.get(path);
      if (!draft) continue;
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
  [compileExtensions](
    schema: import('./calculate.mjs').Schema,
    {
      validators = [],
      ...options
    }: CompileExtensions & { validators?: readonly (readonly [string, CustomValidator])[] },
  ) {
    this.#assertWritable();
    const normalized = validators.map(([name, fn]) => {
      const key = name.trim();
      if (!key) throw new WtProtocolError('WT_INVALID_VALIDATOR_NAME', '', 'Validator name cannot be empty');
      return [key, fn] as const;
    });
    this.engine[compileExtensions](schema, options, () => this.#validators.register(normalized));
  }
  registerValidator(name: string, validator: CustomValidator) {
    this.registerValidators([[name, validator]]);
  }
  registerValidators(entries: readonly (readonly [string, CustomValidator])[]) {
    this.#assertWritable();
    if (!entries.length) return;
    const previous = this.#beforeRegistration ?? this.#validators.snapshot();
    this.#validators.register(entries);
    if (!this.engine.isCompiled() || this.#beforeRegistration) return;
    // Registrations survive rollback. Compare once against the restored or
    // committed values after the outer frame, including failed savepoints.
    this.#beforeRegistration = previous;
    const settle = () => {
      if (this.engine.isInTransaction()) {
        this.engine.stageEffect(settle, settle);
        return;
      }
      this.#beforeRegistration = undefined;
      if (this.#disposed) return;
      const changed: string[] = [];
      for (const path of this.#validators.affected(previous)) {
        this.rules.syncResultCache.delete(path);
        const before = request(this.engine.session, { validate: { path, context: previous.context(path) } }).result;
        if (!sameData(before, this.rules.read(path))) changed.push(path);
      }
      if (changed.length) this.#delivery.publish(true, true, changed);
    };
    this.engine.stageEffect(settle, settle);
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
    this.#assertReadable(true);
    checkQuery(selection);
    const query = selection ?? null;
    if (this.#disposed || !this.engine.isCompiled()) {
      const selected = Array.isArray(selection)
        ? new Set<string>(selection)
        : selection && 'scopes' in selection
          ? new Set<string>()
          : undefined;
      const results = this.#disposed
        ? []
        : (this.#source?.getResolvedResults() ?? []).filter((r) => !selected || selected.has(r.path));
      const pendingPaths: string[] = [];
      if (selected && !this.#disposed) {
        const present = new Set(results.map((result) => result.path));
        for (const path of selected)
          if (!present.has(path)) results.push({ path, valid: true, errors: [], warnings: [] });
      }
      const invalid = results.filter((r) => !r.valid);
      return immutable({
        valid: invalid.length === 0,
        ready: false,
        results,
        issues: invalid.map((r) => ({ path: r.path, kind: 'invalid' as const, messages: r.errors })),
        pendingPaths,
        evaluationErrors: {},
        errorsByPath: Object.fromEntries(invalid.map((r) => [r.path, r.errors.map((m) => m.message)])),
      });
    }
    const context = this.#context(query);
    const session = this.engine.inPreview() ? this.engine.session : this.engine.readSession;
    return immutable(request(session, { validationView: { query, context } }).status);
  }
  #assertReadable(legacy = false) {
    if (legacy ? this.engine.isProjectingValidation() : this.engine.inPreview()) {
      throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Use the validation preview view.', { reason: 'stagedRead' });
    }
  }
  protected get opaqueSource() {
    return !!this.#source && !this.#source.coreEvidence;
  }
  protected get disposed() {
    return this.#disposed;
  }
  protected previewCallback(name: string) {
    return this.#validators.callback(name);
  }
  getValidationResults() {
    this.#assertReadable();
    return this.getValidationStatus().results;
  }
  getValidationState(path: string) {
    this.#assertReadable();
    return this.getFieldSlice(path).validation;
  }
  getFieldSlice(path: string) {
    this.#assertReadable();
    const previous = this.rules.fieldSliceCache.get(path);
    const next = this.readFieldSlice(path);
    if (previous && previous.draft === next.draft && sameData(previous, next)) return previous;
    if (previous && sameData(previous.validation, next.validation)) next.validation = previous.validation;
    const slice = immutable(next);
    if (!this.engine.isInTransaction() && !this.#disposed) this.rules.fieldSliceCache.set(path, slice);
    return slice;
  }
  private readFieldSlice(path: string) {
    const status = this.getValidationStatus([path]);
    let validation = this.engine.isCompiled() ? status.results[0] : undefined;
    const active = this.engine.isCompiled() && !this.#disposed;
    const node = active ? this.engine[internalHost].getRawBlackboardNode(path) : undefined;
    const visible = !active || this.engine.isFieldVisible(path);
    const missing =
      active &&
      validation?.errors.some((message) => message.rule === 'unavailable') &&
      !request(this.engine.readSession, { lookup: path }).field;
    if (missing) validation = immutable({ path, valid: true, errors: [], warnings: [] });
    const evaluationError = missing ? undefined : status.evaluationErrors[path];
    const draft = visible ? this.#drafts.get(path) : undefined;
    return {
      path,
      value: node?.kind === 'value' ? node.value : undefined,
      visible: missing || visible,
      validation,
      isValid: (validation?.valid ?? true) && !evaluationError,
      error: draft?.message ?? validation?.errors[0]?.message ?? evaluationError?.message,
      ...(evaluationError ? { evaluationError } : {}),
      ...(draft ? { draft } : {}),
    };
  }
  validateField(path: string) {
    this.#assertReadable(true);
    if (this.#disposed || !this.engine.isCompiled()) return immutable({ path, valid: true, errors: [], warnings: [] });
    return this.rules.read(path);
  }
  validateFieldValue(path: string, value: Input) {
    this.#assertReadable();
    if (this.#disposed || !this.engine.isCompiled()) return immutable({ path, valid: true, errors: [], warnings: [] });
    if (!this.engine.isFieldVisible(path)) return immutable({ path, valid: true, errors: [], warnings: [] });
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return immutable({
        path,
        valid: false,
        errors: [{ rule: 'numeric', message: 'Expected a finite number' }],
        warnings: [],
      });
    }
    return immutable(
      request(this.engine.readSession, { validate: { path, value, context: this.#validators.context(path, value) } })
        .result,
    );
  }
  validateAll() {
    this.#assertReadable();
    if (this.#disposed || !this.engine.isCompiled()) return immutable([]);
    return immutable(this.rules.paths().map((path) => this.validateField(path)));
  }
  validatePaths(paths: readonly string[]) {
    this.#assertReadable();
    return immutable([...new Set(paths)].map((path) => this.validateField(path)));
  }
  validateSubtree(prefix: string) {
    this.#assertReadable();
    return immutable(
      this.validateAll().filter(
        ({ path }) => path === prefix || path.startsWith(prefix + '.') || path.startsWith(prefix + '['),
      ),
    );
  }
  getValidationSummary() {
    this.#assertReadable();
    return this.withValidationSummary((summary) => summary);
  }
  withValidationSummary<T>(
    consume: (
      summary: Pick<ValidationStatus, 'valid' | 'ready' | 'results' | 'errorsByPath' | 'evaluationErrors'>,
    ) => T,
  ) {
    this.#assertReadable();
    return this.#summary(consume);
  }
  async #summary<T>(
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
    this.engine.assertWritable();
    if (this.#disposed) return () => {};
    this.#results.add(listener);
    return () => {
      this.engine.assertWritable();
      this.#results.delete(listener);
    };
  }
  subscribeToValidationStatus(listener: () => void) {
    this.engine.assertWritable();
    if (this.#disposed) return () => {};
    this.#statuses.add(listener);
    return () => {
      this.engine.assertWritable();
      this.#statuses.delete(listener);
    };
  }
  #emit<T>(listeners: Set<(arg: T) => void>, arg: T) {
    const currentListeners = [...listeners];
    for (const listener of currentListeners) {
      try {
        listener(arg);
      } catch (error) {
        this.engine.logError('Validation listener error:', error);
      }
    }
  }
  #assertWritable() {
    this.engine.assertWritable();
    this.engine[internalHost].adapters?.assertWritable(this);
  }
  readonly [hasImpure] = () => {
    return this.#validators.impure.size > 0 || this.rules.impureValidationPaths.size > 0;
  };
  [stageAsync](commit: () => void, discard?: () => void) {
    if (this.#disposed) discard?.();
    else this.engine.stageEffect(commit, discard);
  }
  [notifyValidationStatus](paths: Iterable<string> = [], results = false) {
    this.#assertWritable();
    const selected = [...paths];
    this.engine.stageEffect(() => {
      if (!this.#disposed) this.#delivery.publish(true, results, selected);
    });
  }
  notifyValidationListeners(notifyStatus = true) {
    this.#assertWritable();
    if (this.#disposed) return;
    if (notifyStatus) this.#delivery.publish(true, true);
    else if (this.#results.size) this.#emit(this.#results, this.getValidationResults());
  }
  notifyStatus(results = false, paths?: Iterable<string>) {
    if (!this.#disposed) this.#delivery.publish(true, results, paths);
  }
  destroy() {
    if (this.#disposed) return;
    this.engine.assertWritable();
    this.#disposed = true;
    this.#detach();
    this.#delivery.destroy();
    this.rules.syncResultCache.clear();
    const source = this.#source;
    this.#source = undefined;
    this.#release(source);
    this.#results.clear();
    this.#revision++;
    this.#emit(this.#statuses, undefined);
    this.#statuses.clear();
    this.listeners.draft.clear();
    this.listeners.reset.clear();
    this.#drafts.clear();
    this.rules.fieldSliceCache.clear();
  }
}
