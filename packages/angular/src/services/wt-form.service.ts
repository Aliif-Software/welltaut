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
import { CommandType, freezeSchemaSnapshot, resolveAuthoringUiField } from '@welltaut/core';

import { WtFieldType } from '../constants';
import {
  NgWtField,
  NgWtSchema,
  SchemaTransform,
  SchemaTransformOptions,
} from '../schema-transform';
import { tryInjectOptional } from '../try-inject';
import { WtEngineService } from './wt-engine.service';
import { createFallbackInjector } from './wt-form-injector';
import { WtFormModelBuilder, toNumberOrNull } from './wt-form-model';
import { WtFormValidation } from './wt-form-validation';
import type {
  WtFormModel,
  WtFormStatus,
  WtFormValue,
  WtSignalField,
  WtSignalForm,
} from './wt-form.types';
import { provideWtHistory } from './wt-history.service';

export type {
  WtFormModel,
  WtFormStatus,
  WtFormValue,
  WtSignalField,
  WtSignalForm,
} from './wt-form.types';

const READONLY_DISABLED_TYPES = new Set<string>([
  WtFieldType.Select,
  WtFieldType.Checkbox,
  WtFieldType.Radio,
]);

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

function resolveFieldIdPrefix(
  idSequence: WtFormIdSequence | null,
  envInjector: EnvironmentInjector | null,
): string {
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
 * Root-scoped sequence generating form DOM ID prefixes so each SSR request starts deterministically
 * at `wt-form-1` while sibling forms inside the same application get distinct prefixes.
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
 * Uses a flat canonical path record (`WtFormModel`) as the `FieldTree` model signal, avoiding
 * `FormGroup` dot-splitting, control diffing, and manual `updateValueAndValidity` loops.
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
  private readonly model = new WtFormModelBuilder({
    getSchema: () => this.engineService.getCachedSchema(),
    getValue: (path) => this.engineService.getValue(path),
    resolveField: (path) => this.resolveField(path),
  });
  private readonly validation = new WtFormValidation({
    isCompiled: () => this.engineService.isCompiled(),
    resolveField: (path) => this.resolveField(path),
    getCoreField: (path) => this.engineService.getCachedSchema()[path],
    validateFieldValue: (path, value) => this.engineService.validateFieldValue(path, value),
    toNumberOrNull,
  });

  private rawSetModel!: (value: WtFormModel) => void;
  private readonly modelSignal: WritableSignal<WtFormModel> = this.createSyncedModelSignal();
  private readonly formSignal = signal<WtSignalForm | null>(null);
  private readonly readonlySignal = signal(false);
  private readonly disabledSignal = signal(false);
  private readonly schemaVersionSignal = signal(0);

  private readonlySource: Signal<boolean> | null = null;
  private disabledSource: Signal<boolean> | null = null;

  private uiSchema?: Readonly<NgWtSchema>;
  private compiledSchema?: NgWtSchema;
  private isSyncing = false;
  private transformOptions: SchemaTransformOptions = {};
  private unsubState: (() => void) | null = null;
  private readonly modelSyncListeners = new Set<() => void>();
  private readonly destroyCallbacks: Array<() => void> = [];

  constructor() {
    this.destroyRef?.onDestroy(() => this.ngOnDestroy());
  }

  /** Computed signal of the current Signal Form model values. */
  public readonly value = computed<WtFormModel>(() => this.modelSignal());

  /** Computed signal of the aggregate Signal Form validation status. */
  public readonly status = computed<WtFormStatus>(() => {
    const f = this.formSignal();
    if (!f) return 'DISABLED';
    const state = f();
    if (state.disabled()) return 'DISABLED';
    if (state.pending()) return 'PENDING';
    if (state.invalid()) return 'INVALID';
    return 'VALID';
  });

  /** Computed signal indicating whether the entire Signal Form is valid. */
  public readonly valid = computed<boolean>(() => this.formSignal()?.().valid() ?? false);

  /** Computed signal indicating whether the Signal Form has any validation errors. */
  public readonly invalid = computed<boolean>(() => this.formSignal()?.().invalid() ?? false);

  /** Bind host component Signal inputs directly without imperative effect() calls. */
  public bindHostInputs(inputs: { readonly?: Signal<boolean>; disabled?: Signal<boolean> }): void {
    if (inputs.readonly) this.readonlySource = inputs.readonly;
    if (inputs.disabled) this.disabledSource = inputs.disabled;
  }

  /** Subscribe to model updates after Signal Form <-> engine synchronization completes. */
  public onModelSync(listener: () => void): () => void {
    this.modelSyncListeners.add(listener);
    return () => {
      this.modelSyncListeners.delete(listener);
    };
  }

  /** True while `syncToEngine`, `syncFromEngine`, or `refreshModelFromEngine` is in progress. */
  public isSyncingModel(): boolean {
    return this.isSyncing;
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
    this.readonlySignal.set(isReadonly);
  }

  public isReadonly(): boolean {
    return this.readonlySignal() || (this.readonlySource?.() ?? false);
  }

  public setDisabled(isDisabled: boolean): void {
    this.disabledSignal.set(isDisabled);
  }

  public isDisabled(): boolean {
    return this.disabledSignal() || (this.disabledSource?.() ?? false);
  }

  /** Optional registry for named collection item schemas. */
  public setTransformOptions(options: SchemaTransformOptions): void {
    this.transformOptions = options;
  }

  public createForm(schema: NgWtSchema): WtSignalForm {
    return untracked(() => {
      this.compileSchemaIfChanged(schema);
      this.refreshModelFromEngine();
      return this.ensureFormInitialized();
    });
  }

  public getForm(): WtSignalForm | null {
    return this.formSignal();
  }

  /** Retrieve the Signal Form `FieldTree` for an editable canonical path. */
  public getField(canonicalPath: string): WtSignalField | null {
    const f = this.formSignal();
    if (!f) return null;
    const model = untracked(this.modelSignal);
    if (!Object.prototype.hasOwnProperty.call(model, canonicalPath)) {
      return null;
    }
    return f[canonicalPath] ?? null;
  }

  /**
   * Typed accessor for string-valued controls (`text`, `email`, `date`, `textarea`, `select`,
   * `radio`).
   */
  public getStringField(canonicalPath: string): Field<string, string> | null {
    const field = this.getField(canonicalPath);
    if (!field) return null;
    return () => field() as FieldState<string, string>;
  }

  /** Typed accessor for numeric controls (`number`). */
  public getNumberField(canonicalPath: string): Field<number | null, string> | null {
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
    const field = this.getField(canonicalPath);
    if (field) {
      field().value.set(value);
      return;
    }
    this.engineService.setValue(canonicalPath, value);
  }

  public hasError(canonicalPath: string): boolean {
    const field = this.getField(canonicalPath);
    if (!field) return false;
    const state = field();
    return state.invalid() && (state.touched() || state.dirty());
  }

  public getErrors(canonicalPath: string): readonly ValidationError.WithFieldTree[] {
    return this.getField(canonicalPath)?.().errors() ?? [];
  }

  public markAllTouched(): void {
    this.formSignal()?.().markAsTouched();
  }

  public getControlName(canonicalPath: string): string {
    return this.toSafeKey(canonicalPath);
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
    const schemaChanged = !this.engineService.isCompiled() || this.compiledSchema !== schema;
    if (schemaChanged) {
      this.engineService.compile(schema, this.transformOptions);
      this.compiledSchema = schema;
    }
    this.uiSchema =
      this.engineService.getUiSchema() ??
      freezeSchemaSnapshot(new SchemaTransform(this.transformOptions).transform(schema).uiSchema);
  }

  private refreshModelFromEngine(): void {
    this.isSyncing = true;
    let synced = false;
    try {
      this.rawSetModel(this.model.buildModel());
      this.schemaVersionSignal.update((v) => v + 1);
      synced = true;
    } finally {
      this.isSyncing = false;
    }
    if (synced) {
      this.notifyModelSync();
    }
  }

  private ensureFormInitialized(): WtSignalForm {
    const existing = this.formSignal();
    if (existing) return existing;

    const fieldTree = this.createSignalForm();
    this.formSignal.set(fieldTree);

    this.unsubState = this.engineService.onStateChange(() => {
      if (this.isSyncing || !this.uiSchema) return;
      this.syncFromEngine();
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
            when: (ctx) =>
              this.isDisabled() ||
              (this.isReadonly() && this.requiresDisabledForReadonly(ctx.key())),
          });
          hidden(fieldPath, {
            when: (ctx) => {
              this.engineService.version();
              this.schemaVersionSignal();
              return !this.isFieldVisibleSafe(ctx.key());
            },
          });
          metadata(fieldPath, REQUIRED, (ctx) => {
            this.schemaVersionSignal();
            return this.validation.isFieldRequired(ctx.key());
          });
          validate(fieldPath, (ctx) => {
            this.engineService.version();
            this.schemaVersionSignal();
            return this.validation.evaluateFieldErrors(ctx.key(), ctx.value());
          });
        });
      },
      { injector: this.resolveFormInjector(), name: 'wt' },
    );
  }

  private createSyncedModelSignal(): WritableSignal<WtFormModel> {
    const base = signal<WtFormModel>({});
    const rawSet = base.set.bind(base);
    this.rawSetModel = rawSet;

    base.set = (nextModel: WtFormModel) => {
      rawSet(nextModel);
      if (this.isSyncing) return;
      this.syncToEngine(nextModel);
    };

    base.update = (updateFn: (current: WtFormModel) => WtFormModel) => {
      base.set(updateFn(untracked(base)));
    };

    return base;
  }

  private requiresDisabledForReadonly(path: string): boolean {
    const type = this.resolveField(path)?.type;
    return Boolean(type && READONLY_DISABLED_TYPES.has(type));
  }

  private syncToEngine(values: WtFormModel): void {
    if (!this.engineService.isCompiled()) return;
    this.isSyncing = true;
    let synced = false;
    try {
      this.engineService.batch((dispatch) => {
        for (const [path, value] of Object.entries(values)) {
          const currentEffective = this.model.getEffectiveValue(path);
          const nextEffective = this.model.normalizeValue(path, value);
          if (Object.is(currentEffective, nextEffective)) continue;

          dispatch({
            type: CommandType.SetValue,
            path,
            payload: this.validation.coerceEngineValue(path, value),
          });
        }
      });
      this.rawSetModel(this.model.buildModel());
      synced = true;
    } finally {
      this.isSyncing = false;
    }
    if (synced) {
      this.notifyModelSync();
    }
  }

  private syncFromEngine(): void {
    if (!this.uiSchema) return;
    this.isSyncing = true;
    let synced = false;
    try {
      this.rawSetModel(this.model.buildModel());
      synced = true;
    } finally {
      this.isSyncing = false;
    }
    if (synced) {
      this.notifyModelSync();
    }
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
    for (const cb of this.destroyCallbacks.splice(0)) {
      cb();
    }
    this.modelSyncListeners.clear();
    this.unsubState?.();
    this.unsubState = null;
  }
}
