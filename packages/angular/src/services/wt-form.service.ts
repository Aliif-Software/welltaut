import {
  DestroyRef,
  EnvironmentInjector,
  Injectable,
  Injector,
  OnDestroy,
  Provider,
  Signal,
  WritableSignal,
  computed,
  inject,
  signal,
  untracked,
} from '@angular/core';
import {
  Field,
  FieldState,
  REQUIRED,
  ValidationError,
  applyEach,
  disabled,
  form,
  hidden,
  metadata,
  readonly,
  validate,
} from '@angular/forms/signals';
import {
  CommandType,
  InvalidNumericDraftMessage,
  ValidationRuleName,
  freezeSchemaSnapshot,
  parseNumericDraft,
  resolveAuthoringUiField,
  type EngineValue,
  type FieldDraft,
  type ValueNode,
} from '@welltaut/core';
import { hasDecimalSyntax } from '@welltaut/internal-focus';

import { WtDraftErrorKind, WtFieldType } from '../constants';
import { NgWtField, NgWtSchema, SchemaTransform, SchemaTransformOptions } from '../schema-transform';
import { tryInjectOptional } from '../try-inject';
import { canonicalDrafts } from './edit-reset';
import { READ_FIELD_DRAFT, WtEngineService } from './wt-engine.service';
import { WtFocusController, type FocusRequestResult } from './wt-focus-controller';
import { createFallbackInjector } from './wt-form-injector';
import { WtFormModelBuilder, isTextInput, toNumberOrNull } from './wt-form-model';
import { WtFormValidation } from './wt-form-validation';
import type { WtFormModel, WtFormStatus, WtFormValue, WtSignalField, WtSignalForm } from './wt-form.types';
import { provideWtHistory } from './wt-history.service';
import { WT_TEXT_RESOLVER } from './wt-text-resolver';

export type { FocusRequestResult } from './wt-focus-controller';
export type { WtFormModel, WtFormStatus, WtFormValue, WtSignalField, WtSignalForm } from './wt-form.types';

const READONLY_DISABLED_TYPES = new Set<string>([WtFieldType.Select, WtFieldType.Checkbox, WtFieldType.Radio]);

type FieldEdit = { kind: 'value'; value: EngineValue } | { kind: 'draft'; draft: FieldDraft; canonical?: boolean };
type ModelWrite = 'set' | 'update';

/** Form-scoped providers. Provide on the host component that declares `<wt-form>`. */
export function provideWtForm(): Provider[] {
  return [
    {
      provide: WtEngineService,
      useFactory: () => new WtEngineService(),
    },
    {
      provide: WtFormService,
      useFactory: () => new WtFormService(),
    },
    provideWtHistory(),
  ];
}

let nextFallbackFormInstanceId = 0;
const ENV_SCOPE_NAME = 'environment';
const envFallbackSequences = new WeakMap<object, number>();

interface InjectorWithHierarchy {
  readonly parent?: unknown;
  readonly scopes?: ReadonlySet<string>;
}

function isEnvironmentInjectorNode(candidate: unknown): candidate is InjectorWithHierarchy {
  if (typeof candidate !== 'object' || candidate === null || !('scopes' in candidate)) {
    return false;
  }
  const scopes = (candidate as InjectorWithHierarchy).scopes;
  return scopes instanceof Set && scopes.has(ENV_SCOPE_NAME);
}

function resolveFieldIdPrefix(idSequence: WtFormIdSequence | null, envInjector: EnvironmentInjector | null): string {
  if (idSequence) {
    return idSequence.nextPrefix();
  }
  if (isEnvironmentInjectorNode(envInjector)) {
    let rootEnv: InjectorWithHierarchy = envInjector;
    while (isEnvironmentInjectorNode(rootEnv.parent)) {
      rootEnv = rootEnv.parent;
    }
    const nextId = (envFallbackSequences.get(rootEnv) ?? 0) + 1;
    envFallbackSequences.set(rootEnv, nextId);
    return `wt-form-${nextId}`;
  }
  return `wt-form-${++nextFallbackFormInstanceId}`;
}

/**
 * Root-scoped sequence generating form DOM ID prefixes so each SSR request starts deterministically at `wt-form-1`
 * while sibling forms inside the same application get distinct prefixes.
 */
@Injectable({ providedIn: 'root' })
export class WtFormIdSequence {
  private nextId = 0;

  nextPrefix(): string {
    return `wt-form-${++this.nextId}`;
  }
}

/**
 * Bridges the WellTaut with Angular 22 Signal Forms (`@angular/forms/signals`).
 *
 * Uses a flat canonical path record (`WtFormModel`) as the `FieldTree` model signal, avoiding `FormGroup`
 * dot-splitting, control diffing, and manual `updateValueAndValidity` loops.
 */
@Injectable()
export class WtFormService implements OnDestroy {
  private readonly fieldIdPrefix = resolveFieldIdPrefix(
    tryInjectOptional(WtFormIdSequence),
    tryInjectOptional(EnvironmentInjector),
  );
  private readonly engineService = inject(WtEngineService);
  private readonly injector = inject(Injector);
  private readonly destroyRef = tryInjectOptional(DestroyRef);
  private readonly textResolver = tryInjectOptional(WT_TEXT_RESOLVER);
  private readonly model = new WtFormModelBuilder({
    getSchema: () => this.engineService.getCachedSchema(),
    getValue: (path) => this.engineService.getValue(path),
    getDecimalOptions: () => this.engineService.getEngine()?.getDecimalOptions(),
    resolveField: (path) => this.resolveField(path),
    isDecimalInput: (path) => this.engineService.getEngine()?.isDecimalInput(path) ?? false,
  });
  private readonly validation = new WtFormValidation({
    isCompiled: () => this.engineService.isCompiled(),
    resolveField: (path) => this.resolveField(path),
    isDecimalInput: (path) => this.engineService.getEngine()?.isDecimalInput(path) ?? false,
    getCoreField: (path) => {
      const schema = this.engineService.getCachedSchema();
      return Object.hasOwn(schema, path) ? schema[path] : undefined;
    },
    validateField: (path) => this.engineService.validateField(path),
    toNumberOrNull,
    getAsyncErrors: (path) => this.getAsyncErrorsForPath(path),
  });

  private rawSetModel: (value: WtFormModel) => void = () => {};
  private readonly modelSignal: WritableSignal<WtFormModel> = this.createSyncedModelSignal();
  private readonly formSignal = signal<WtSignalForm | null>(null);
  private readonly readonlySignal = signal(false);
  private readonly disabledSignal = signal(false);
  private readonly schemaVersionSignal = signal(0);
  /** Reactive counter bumped on every schema compile or form re-initialization. */
  public readonly schemaVersion: Signal<number> = this.schemaVersionSignal.asReadonly();

  private readonly readonlySource = signal<Signal<boolean> | null>(null);
  private readonly disabledSource = signal<Signal<boolean> | null>(null);

  private uiSchema: Readonly<NgWtSchema> | undefined = undefined;
  private compiledSchema: NgWtSchema | undefined = undefined;
  private isSyncing = false;
  private isCompilingFromForm = false;
  private syncedVersion = -1;
  private transformOptions: SchemaTransformOptions = {};
  private unsubState: (() => void) | null = null;
  private unsubCompile: (() => void) | null = null;
  private readonly modelSyncListeners = new Set<() => void>();
  private readonly destroyCallbacks: Array<() => void> = [];
  private readonly focusController = new WtFocusController(() => this.isDisabled());

  constructor() {
    this.destroyRef?.onDestroy(() => this.ngOnDestroy());
  }

  /** Computed signal of the current Signal Form model values. */
  public readonly value = computed<WtFormModel>(() => this.modelSignal());

  private readonly coreValidationStatus = this.engineService.selectValidationStatus();
  private readonly hasNonModelValidationOrEvalError = computed<boolean>(() => {
    const status = this.coreValidationStatus();
    if (status && Object.keys(status.evaluationErrors).length > 0) return true;
    this.schemaVersionSignal();
    const validations = status?.results ?? [];
    const schema = this.engineService.getCachedSchema();
    for (const result of validations) {
      if (result.valid) continue;
      if (result.errors.some(({ rule }) => rule === ValidationRuleName.Draft)) return true;
      const coreField = Object.hasOwn(schema, result.path) ? schema[result.path] : undefined;
      if (
        (coreField?.rule !== undefined || coreField?.collection !== undefined || coreField?.group === true) &&
        this.isFieldVisibleSafe(result.path)
      ) {
        return true;
      }
    }
    return false;
  });

  /** Computed signal of the aggregate Signal Form validation status. */
  public readonly status = computed<WtFormStatus>(() => {
    this.engineService.version();
    const f = this.formSignal();
    if (!f || !this.engineService.isCompiled()) return 'DISABLED';
    const state = f();
    if (state.disabled()) return 'DISABLED';
    if (state.pending() || this.coreValidationStatus()?.pendingPaths.length) return 'PENDING';
    if (state.invalid() || this.hasNonModelValidationOrEvalError()) return 'INVALID';
    return 'VALID';
  });

  /** Computed signal indicating whether the entire Signal Form is valid. */
  public readonly valid = computed<boolean>(() => {
    this.engineService.version();
    const f = this.formSignal();
    if (!f || !this.engineService.isCompiled()) return false;
    return f().valid() && !this.coreValidationStatus()?.pendingPaths.length && !this.hasNonModelValidationOrEvalError();
  });

  /** Computed signal indicating whether the Signal Form has any validation errors. */
  public readonly invalid = computed<boolean>(() => {
    this.engineService.version();
    const f = this.formSignal();
    if (!f || !this.engineService.isCompiled()) return false;
    const state = f();
    if (state.disabled()) return false;
    return state.invalid() || this.hasNonModelValidationOrEvalError();
  });

  /** Bind host component Signal inputs directly without imperative effect() calls. */
  public bindHostInputs(inputs: { readonly?: Signal<boolean>; disabled?: Signal<boolean> }): void {
    if (inputs.readonly) this.readonlySource.set(inputs.readonly);
    if (inputs.disabled) this.disabledSource.set(inputs.disabled);
  }

  /** Subscribe to model updates after Signal Form <-> engine synchronization completes. */
  public onModelSync(listener: () => void): () => void {
    this.modelSyncListeners.add(listener);
    return () => {
      this.modelSyncListeners.delete(listener);
    };
  }

  /** True while the form is compiling a schema or synchronizing the model. */
  public isSyncingModel(): boolean {
    return this.isSyncing || this.isCompilingFromForm;
  }

  /** Per-form unique DOM ID prefix so identical paths across multiple forms never collide. */
  public getFieldIdPrefix(): string {
    return this.fieldIdPrefix;
  }

  public getUiSchema(): Readonly<NgWtSchema> | undefined {
    return this.uiSchema;
  }

  public resolveField(canonicalPath: string): Readonly<NgWtField> | undefined {
    return resolveAuthoringUiField(this.uiSchema, canonicalPath);
  }

  public setReadonly(isReadonly: boolean): void {
    if (isReadonly === this.readonlySignal()) return;
    this.readonlySignal.set(isReadonly);
    this.notifyModelSync();
  }

  public isReadonly(): boolean {
    return this.readonlySignal() || (this.readonlySource()?.() ?? false);
  }

  public setDisabled(isDisabled: boolean): void {
    if (isDisabled === this.disabledSignal()) return;
    this.disabledSignal.set(isDisabled);
    if (isDisabled) this.focusController.revalidatePending();
    this.notifyModelSync();
  }

  public revalidateDisabled(): void {
    if (this.isDisabled()) this.focusController.revalidatePending();
  }

  public isDisabled(): boolean {
    return this.disabledSignal() || (this.disabledSource()?.() ?? false);
  }

  /** Optional registry for named collection item schemas. */
  public setTransformOptions(options: SchemaTransformOptions): void {
    this.transformOptions = options;
  }

  public createForm(schema: NgWtSchema): WtSignalForm {
    return untracked(() => {
      this.compileSchemaIfChanged(schema);
      this.syncFromEngine(true);
      return this.ensureFormInitialized();
    });
  }

  public getForm(): WtSignalForm | null {
    return this.formSignal();
  }

  /** Retrieve the Signal Form `FieldTree` for an editable canonical path. */
  public getField(canonicalPath: string): WtSignalField | null {
    this.engineService.version();
    this.schemaVersionSignal();
    const f = this.formSignal();
    if (!f) return null;
    const model = untracked(this.modelSignal);
    if (!Object.prototype.hasOwnProperty.call(model, canonicalPath)) {
      return null;
    }
    return f[canonicalPath] ?? null;
  }

  /** Typed accessor for string-valued controls. Decimal text editors can commit null. */
  public getStringField(canonicalPath: string): Field<string, string> | null {
    const field = this.getField(canonicalPath);
    if (field === null) return null;
    if (
      isTextInput(this.resolveField(canonicalPath)?.type) &&
      this.engineService.getEngine()?.isDecimalInput(canonicalPath)
    ) {
      return null;
    }
    return () => field() as FieldState<string, string>;
  }

  /** Typed accessor for native numeric controls using the Standard precision model. */
  public getNumberField(canonicalPath: string): Field<number | null, string> | null {
    if (this.engineService.getEngine()?.isDecimalInput(canonicalPath)) return null;
    const field = this.getField(canonicalPath);
    if (!field) return null;
    return () => field() as FieldState<number | null, string>;
  }

  /** Typed accessor for boolean controls (`checkbox`). */
  public getBooleanField(canonicalPath: string): Field<boolean, string> | null {
    const field = this.getField(canonicalPath);
    if (!field) return null;
    return () => field() as FieldState<boolean, string>;
  }

  /** Check whether an editable field exists in the Signal Form. */
  public hasField(canonicalPath: string): boolean {
    return this.getField(canonicalPath) !== null;
  }

  public getFieldValue(canonicalPath: string): unknown {
    return this.engineService.getValue(canonicalPath);
  }

  public setFieldValue(canonicalPath: string, value: WtFormValue): void {
    // Signal Forms skips same-value writes, including an explicit false or null
    // that matches a missing input's display placeholder.
    if (this.hasField(canonicalPath) === false) {
      this.engineService.setValue(canonicalPath, value);
      return;
    }
    const edit = this.prepareEdit(canonicalPath, value);
    if (edit.kind === 'draft') this.engineService.setDraft(canonicalPath, edit.draft, edit.canonical);
    else this.engineService.setValue(canonicalPath, edit.value);
  }

  private prepareEdit(path: string, value: WtFormValue): FieldEdit {
    const engine = this.engineService.getEngine();
    if (typeof value === 'string' && engine?.isDecimalInput(path)) {
      const field = this.resolveField(path);
      if (isTextInput(field?.type) || field?.type === WtFieldType.Number) {
        // Model writes include canonical engine values. Prefer decimal syntax
        // for these, while still accepting explicitly localized input.
        const normalize = this.textResolver?.numericInput;
        const canonical = Boolean(field && normalize && hasDecimalSyntax(value));
        const parsed = parseNumericDraft(value, {
          exact: true,
          decimal: engine.getDecimalOptions(),
          integer: field?.ui?.integer === true,
          ...(field && normalize && !hasDecimalSyntax(value)
            ? { normalize: (raw) => normalize.call(this.textResolver, raw, path, field) }
            : {}),
        });
        if (parsed.kind === 'value' || parsed.kind === 'empty') {
          return { kind: 'value', value: parsed.value };
        }
        return { kind: 'draft', draft: { text: value, message: InvalidNumericDraftMessage }, canonical };
      }
    }
    return { kind: 'value', value: this.validation.coerceEngineValue(path, value) };
  }

  public hasError(canonicalPath: string): boolean {
    const field = this.getField(canonicalPath);
    if (!field) {
      return this.getNonModelFieldErrors(canonicalPath).length > 0;
    }
    if (this.getVisibilityErrorForPath(canonicalPath)) return true;
    const state = field();
    if (this.getDraftErrorsForPath(canonicalPath, state).length > 0) return true;
    if (!state.invalid()) return false;
    if (this.getAsyncErrorsForPath(canonicalPath).length > 0) return true;
    return state.touched() || state.dirty();
  }

  /** Computed and other non-model fields have no Signal Forms field tree. */
  public getErrors(
    canonicalPath: string,
  ): readonly (ValidationError.WithFieldTree | ValidationError.WithoutFieldTree)[] {
    const field = this.getField(canonicalPath);
    if (!field) return this.getNonModelFieldErrors(canonicalPath);
    const visibilityError = this.getVisibilityErrorForPath(canonicalPath);
    if (visibilityError) return [{ ...visibilityError, fieldTree: field }];
    const state = field();
    const draftErrors = this.getDraftErrorsForPath(canonicalPath, state);
    return [
      ...draftErrors.map((message) => ({ kind: WtDraftErrorKind, message, fieldTree: field })),
      ...state.errors(),
    ];
  }

  private getVisibilityErrorForPath(canonicalPath: string): ValidationError.WithoutFieldTree | undefined {
    // A rule can fail or recover while the field stays hidden.
    this.engineService.version();
    const error = this.engineService.getEngine()?.getVisibilityError(canonicalPath);
    return error && { kind: 'wtEval', message: error.message };
  }

  private getDraftErrorsForPath(path: string, state: ReturnType<WtSignalField>): readonly string[] {
    if (state.touched() === false && state.dirty() === false) return [];
    const result = this.engineService.validations().find((entry) => entry.path === path);
    const issue = result?.errors.find(({ rule }) => rule === ValidationRuleName.Draft);
    if (issue === undefined) return [];
    if (state.touched()) return [issue.message];

    // Text can change between incomplete and invalid without a new validation message.
    const draft = this.engineService[READ_FIELD_DRAFT](path);
    if (draft === undefined) return [];
    const field = this.resolveField(path);
    const rawText = !canonicalDrafts.has(draft) && field && this.textResolver?.numericInput?.(draft.text, path, field);
    const text = typeof rawText === 'string' ? rawText : draft.text;
    if (draft.text.trim() !== '' && text.trim() === '') return [issue.message];
    const engine = this.engineService.getEngine();
    const exact = engine?.isDecimalInput(path) === true;
    const decimal = exact ? engine?.getDecimalOptions() : undefined;
    const parsed = parseNumericDraft(text, {
      exact,
      integer: field?.ui?.integer === true,
      ...(decimal ? { decimal } : {}),
    });
    return parsed.kind === 'invalid' ? [issue.message] : [];
  }

  private getAsyncErrorsForPath(canonicalPath: string): readonly string[] {
    const entry = this.engineService.validations().find((r) => r.path === canonicalPath);
    if (!entry || entry.valid) return [];
    return entry.errors.filter((e) => e.rule === ValidationRuleName.Async).map((e) => e.message);
  }

  private getNonModelFieldErrors(canonicalPath: string): readonly ValidationError.WithoutFieldTree[] {
    const visibilityError = this.getVisibilityErrorForPath(canonicalPath);
    if (visibilityError) return [visibilityError];
    if (!this.isFieldVisibleSafe(canonicalPath)) return [];
    const errors: ValidationError.WithoutFieldTree[] = [];
    const entry = this.engineService.validations().find((r) => r.path === canonicalPath);
    if (entry && !entry.valid) {
      for (const err of entry.errors) {
        errors.push({
          kind: err.rule === ValidationRuleName.Async ? 'wtAsync' : 'wt',
          message: err.message,
        });
      }
    }
    const snapshot = this.engineService.state();
    const rawNode = Object.hasOwn(snapshot, canonicalPath)
      ? (snapshot[canonicalPath] as ValueNode | undefined)
      : undefined;
    if (rawNode?.kind === 'error') {
      errors.push({ kind: 'wtEval', message: rawNode.error.message });
    }
    return errors;
  }

  public markAllTouched(): void {
    this.formSignal()?.().markAsTouched();
  }

  public getControlName(canonicalPath: string): string {
    return this.toSafeKey(canonicalPath);
  }

  /** Register a mounted field shell so mounted-without-target fields return `'unavailable'`. */
  public registerFieldMount(path: string): () => void {
    this.focusController.syncOwner(this.engineService.getEngine());
    return this.focusController.registerFieldMount(path);
  }

  /** Register a primary focusable target for `path` on this form owner. */
  public registerFocusTarget(path: string, element: HTMLElement | null): () => void {
    this.focusController.syncOwner(this.engineService.getEngine());
    return this.focusController.registerTarget(path, element);
  }

  /**
   * Focus the registered editable control at `path`, deferring once if eligible but unmounted. Returns `'unavailable'`
   * for unknown, hidden, disabled, computed-only, or unusable targets.
   */
  public requestFocus(path: string): FocusRequestResult {
    return this.focusController.requestFocus(path, this.engineService.getEngine());
  }

  /** Cancel any pending deferred focus request for this form owner (idempotent). */
  public cancelFocusRequest(): void {
    this.focusController.cancelFocusRequest();
  }

  public isFieldVisibleSafe(path: string): boolean {
    if (!this.engineService.isCompiled()) return true;
    try {
      return this.engineService.isFieldVisible(path);
    } catch {
      return true;
    }
  }

  private compileSchemaIfChanged(schema: NgWtSchema): void {
    const alreadyCompiledSameSchema =
      this.engineService.isCompiled() &&
      (this.compiledSchema === schema || this.engineService.getCompiledSourceSchema() === schema);
    if (!alreadyCompiledSameSchema) {
      this.isCompilingFromForm = true;
      try {
        this.engineService.compile(schema, this.transformOptions);
      } finally {
        this.isCompilingFromForm = false;
      }
    }
    this.compiledSchema = schema;
    this.uiSchema =
      this.engineService.getUiSchema() ??
      freezeSchemaSnapshot(new SchemaTransform(this.transformOptions).transform(schema).uiSchema);
  }

  private syncFromEngine(schemaChanged = false): void {
    // A service compile publishes both compile and state callbacks for the same version.
    const version = untracked(this.engineService.version);
    if (schemaChanged === false && this.syncedVersion === version) return;
    this.isSyncing = true;
    try {
      this.rawSetModel(this.model.buildModel());
      if (schemaChanged) this.schemaVersionSignal.update((v) => v + 1);
      this.syncedVersion = version;
    } finally {
      this.isSyncing = false;
    }
    this.notifyModelSync();
  }

  private ensureFormInitialized(): WtSignalForm {
    const existing = this.formSignal();
    if (existing) return existing;

    const fieldTree = this.createSignalForm();
    this.formSignal.set(fieldTree);

    this.focusController.syncOwner(this.engineService.getEngine());
    this.unsubState = this.engineService.onStateChange(() => {
      if (this.isSyncingModel() || this.engineService.isCompiled() === false) return;
      this.syncFromEngine();
    });
    this.unsubCompile = this.engineService.onCompile(() => {
      this.focusController.syncOwner(this.engineService.getEngine());
      if (this.isCompilingFromForm) return;
      const source = this.engineService.getCompiledSourceSchema();
      const nextUi = this.engineService.getUiSchema();
      this.uiSchema = nextUi;
      this.compiledSchema = nextUi ? (source as NgWtSchema | undefined) : undefined;
      this.syncFromEngine(true);
    });

    return fieldTree;
  }

  private createSignalForm(): WtSignalForm {
    return form<WtFormModel>(
      this.modelSignal,
      (rootPath) => {
        disabled(rootPath, { when: () => this.isDisabled() });
        readonly(rootPath, { when: () => this.isReadonly() });

        applyEach(rootPath, (fieldPath) => {
          disabled(fieldPath, {
            when: (ctx) => this.isDisabled() || (this.isReadonly() && this.requiresDisabledForReadonly(ctx.key())),
          });
          hidden(fieldPath, {
            when: (ctx) => {
              this.engineService.version();
              this.schemaVersionSignal();
              return !this.isFieldVisibleSafe(ctx.key());
            },
          });
          metadata(fieldPath, REQUIRED, (ctx) => {
            this.engineService.version();
            this.schemaVersionSignal();
            return this.validation.isFieldRequired(ctx.key());
          });
          validate(fieldPath, (ctx) => {
            this.engineService.version();
            this.engineService.validations();
            this.schemaVersionSignal();
            return this.validation.evaluateFieldErrors(ctx.key());
          });
        });
      },
      { injector: this.resolveFormInjector(), name: this.fieldIdPrefix },
    );
  }

  private createSyncedModelSignal(): WritableSignal<WtFormModel> {
    const base = signal<WtFormModel>({});
    const rawSet = base.set.bind(base);
    this.rawSetModel = rawSet;

    const writeModel = (nextModel: WtFormModel, write: ModelWrite) => {
      if (this.isSyncing || this.engineService.isCompiled() === false) {
        rawSet(nextModel);
        return;
      }
      this.syncToEngine(nextModel, write);
    };

    base.set = (nextModel) => writeModel(nextModel, 'set');
    base.update = (updateFn) => writeModel(updateFn(untracked(base)), 'update');

    return base;
  }

  private requiresDisabledForReadonly(path: string): boolean {
    this.schemaVersionSignal();
    const type = this.resolveField(path)?.type;
    return Boolean(type && READONLY_DISABLED_TYPES.has(type));
  }

  private syncToEngine(values: WtFormModel, write: ModelWrite): void {
    this.isSyncing = true;
    try {
      const drafts = new Map<string, { draft: FieldDraft | undefined; canonical?: boolean | undefined }>();
      this.engineService.batch((dispatch) => {
        let hasEdits = false;
        for (const [path, value] of Object.entries(values)) {
          if (Object.is(this.model.getDisplayValue(path), value)) continue;
          hasEdits = true;
          const edit = this.prepareEdit(path, value);
          if (edit.kind === 'draft') {
            drafts.set(path, { draft: edit.draft, canonical: edit.canonical });
            continue;
          }

          dispatch({
            type: CommandType.SetValue,
            path,
            payload: edit.value,
          });
        }
        // Angular uses update for changed child values. Preserve untouched siblings
        // unless the whole form was set or the update restored the committed model.
        if (write === 'set' || hasEdits === false) {
          for (const path of this.engineService.getValidation()?.getDrafts().keys() ?? []) {
            if (Object.hasOwn(values, path) && drafts.has(path) === false) drafts.set(path, { draft: undefined });
          }
        }
      });
      // Only a committed edit replaces the Signal Forms model. Drafts keep its identity.
      const version = untracked(this.engineService.version);
      if (this.syncedVersion !== version) {
        this.rawSetModel(this.model.buildModel());
        this.syncedVersion = version;
      }
      for (const [path, entry] of drafts) this.engineService.setDraft(path, entry.draft, entry.canonical);
    } finally {
      this.isSyncing = false;
    }
    this.notifyModelSync();
  }

  private notifyModelSync(): void {
    for (const listener of Array.from(this.modelSyncListeners)) {
      listener();
    }
  }

  private toSafeKey(canonicalPath: string): string {
    return canonicalPath.replace(/\./g, '__').replace(/\[/g, '_').replace(/\]/g, '_');
  }

  private resolveFormInjector(): Injector {
    return createFallbackInjector(this.injector, this.destroyCallbacks);
  }

  ngOnDestroy(): void {
    const callbacks = [
      () => this.focusController.dispose(),
      ...this.destroyCallbacks.splice(0),
      this.unsubState,
      this.unsubCompile,
    ];
    this.unsubState = null;
    this.unsubCompile = null;
    this.modelSyncListeners.clear();
    const errors: unknown[] = [];
    for (const callback of callbacks) {
      try {
        callback?.();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'Form cleanup failed');
  }
}
