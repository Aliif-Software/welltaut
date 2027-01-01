import { DestroyRef, Injectable, InjectionToken, OnDestroy, Provider, Signal, computed } from '@angular/core';
import {
  ActionCommand,
  AuthoringField,
  AuthoringSchema,
  type BatchCallback,
  CommandOrigin,
  CommandType,
  CompileOptions,
  CustomValidatorFn,
  WtEngine,
  WtFunctionRegistration,
  WtPluginInput,
  WtProtocolError,
  WtSchema,
  WtValidation,
  EngineOptions,
  EngineValue,
  ErrorCode,
  ExportedEngineState,
  FieldExplanation,
  FieldDraft,
  FieldSlice,
  FunctionArity,
  FunctionCallback,
  FunctionRegistrationOptions,
  ImportStateOptions,
  type PreviewCallback,
  ReadonlyBlackboard,
  SchemaTransformOptions,
  ValidationResult,
  ValidationSummary,
  ValidationStatus,
  resolveAuthoringUiField,
} from '@welltaut/core';

import { formatDisplayValue } from '../format-display-value';
import { tryInjectOptional } from '../try-inject';
import { canonicalDrafts, OBSERVE_EDIT_RESET } from './edit-reset';
import { EngineOwner } from './engine-owner';
import { EngineSignals, EMPTY_STATE, type WtCollectionOrder, type WtCollectionRow } from './engine-signals';

export type { WtCollectionOrder, WtCollectionRow } from './engine-signals';

export type { WtFunctionRegistration, WtPluginFactory, WtPluginInput } from '@welltaut/core';

/** Typed provider for the optional initial schema (flat `WtSchema` or versioned `AuthoringSchema`). */
export const WT_SCHEMA = new InjectionToken<WtSchema | AuthoringSchema | null>('WT_SCHEMA');

/** Compile, schema-transform, and engine construction options for `WtEngineService`. */
export type WtCompileOptions = CompileOptions &
  SchemaTransformOptions & {
    readonly engineOptions?: EngineOptions;
  };

/** Typed provider for optional `EngineOptions` forwarded to `new WtEngine(...)`. */
export const WT_ENGINE_OPTIONS = new InjectionToken<EngineOptions | null>('WT_ENGINE_OPTIONS');

/** Typed provider for optional compile and schema-transform options used with `WT_SCHEMA`. */
export const WT_COMPILE_OPTIONS = new InjectionToken<WtCompileOptions | null>('WT_COMPILE_OPTIONS');

/** Multi-provider token for custom domain functions registered before `compile()` freezes the registry. */
export const WT_FUNCTIONS = new InjectionToken<readonly (readonly WtFunctionRegistration[])[]>('WT_FUNCTIONS');

/** Multi-provider token for custom named validators registered before `compile()`. */
export const WT_VALIDATORS = new InjectionToken<readonly Readonly<Record<string, CustomValidatorFn>>[]>(
  'WT_VALIDATORS',
);

/** Multi-provider token for engine plugins or plugin factories registered before `compile()`. */
export const WT_PLUGINS = new InjectionToken<readonly (readonly WtPluginInput[])[]>('WT_PLUGINS');

/** A literal engine path, a path signal, or a lazy path getter. */
export type WtPathSource = string | Signal<string> | (() => string);

export const READ_FIELD_DRAFT = Symbol.for('welltaut.angular.readFieldDraft.v1');

/**
 * Injectable service wrapping the WellTaut engine for Angular with Signal and Observable state streams. Scope per form
 * host via `providers: provideWtForm()` or `provideWtEngine()`.
 */
@Injectable()
export class WtEngineService implements OnDestroy {
  private readonly signals: EngineSignals = new EngineSignals(
    () => this.engine,
    () => this.validation,
    () => this.owner.activeLogger,
  );
  private readonly owner = new EngineOwner(tryInjectOptional(WT_ENGINE_OPTIONS) ?? undefined, this.signals);
  private readonly destroyRef = tryInjectOptional(DestroyRef);

  private get engine(): WtEngine | null {
    return this.owner.engine;
  }
  private get validation(): WtValidation | null {
    return this.owner.validation;
  }

  /** Signal of the current engine blackboard snapshot */
  public readonly state = this.signals.state;

  /** Signal of the current validation results */
  public readonly validations = this.signals.validations;

  /** Monotonically increasing signal version bumped on every state update */
  public readonly version = this.signals.version;

  /** Observable of the current form state */
  public readonly state$ = this.signals.state$;

  /** Observable of change sets from the engine */
  public readonly changes$ = this.signals.changes$;

  /** Observable of validation results after each mutation */
  public readonly validations$ = this.signals.validations$;

  constructor() {
    const functionGroups = tryInjectOptional(WT_FUNCTIONS);
    if (functionGroups) {
      for (const group of functionGroups) {
        for (const fn of group) {
          this.registerFunction(fn.name, fn.arity, fn.evaluate, fn.pure === undefined ? undefined : { pure: fn.pure });
        }
      }
    }

    const validatorGroups = tryInjectOptional(WT_VALIDATORS);
    if (validatorGroups) {
      for (const group of validatorGroups) {
        for (const [name, validate] of Object.entries(group)) {
          this.registerValidator(name, validate);
        }
      }
    }

    const pluginGroups = tryInjectOptional(WT_PLUGINS);
    if (pluginGroups) {
      for (const group of pluginGroups) {
        for (const plugin of group) {
          this.registerPlugin(plugin);
        }
      }
    }

    const initialSchema = tryInjectOptional(WT_SCHEMA);
    const initialOptions = tryInjectOptional(WT_COMPILE_OPTIONS);
    if (initialSchema) {
      this.compile(initialSchema, initialOptions ?? undefined);
    }
    this.destroyRef?.onDestroy(() => this.ngOnDestroy());
  }

  /**
   * Register a custom domain function. Must be called before `compile()` freezes the engine's function registry;
   * calling after compile surfaces core's `RegistryFrozen` error.
   */
  public registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void {
    this.owner.registerFunction(name, arity, evaluate, options);
  }

  /** Register a named custom validator (can be called before or after compile). */
  public registerValidator(name: string, validate: CustomValidatorFn): void {
    this.owner.registerValidator(name, validate);
  }

  /**
   * Register an engine plugin instance or per-engine plugin factory (`() => WtPlugin`). Use a factory when replacing
   * `engineOptions` on a live service so each engine owns fresh state.
   */
  public registerPlugin(plugin: WtPluginInput): void {
    this.owner.registerPlugin(plugin);
  }

  /** Returns the exact schema reference last compiled through this service. */
  public getCompiledSourceSchema(): WtSchema | AuthoringSchema | undefined {
    return this.owner.compiledSourceSchema;
  }

  /** Initialize or recompile the engine with a flat WtSchema or versioned AuthoringSchema. */
  public compile(schema: WtSchema | AuthoringSchema, options?: WtCompileOptions): void {
    this.owner.compile(schema, options);
  }

  public getBlackboard(): ReadonlyBlackboard | null {
    return this.engine?.getBlackboard() ?? null;
  }

  public getState(): Readonly<Record<string, unknown>> {
    return this.engine?.getBlackboard().snapshot() ?? EMPTY_STATE;
  }

  public getSchema(): WtSchema {
    return this.engine?.getSchema() ?? {};
  }

  /**
   * Cached read-only snapshot of the compiled schema, refreshed only when compiled schema structure changes. Avoids
   * cloning on form hot paths.
   */
  public getCachedSchema(): Readonly<WtSchema> {
    return this.owner.getCachedSchema();
  }

  public getSchemaVersion(): string | undefined {
    return this.engine?.getSchemaVersion();
  }

  /** Resolved authoring UI schema when compiled from an `AuthoringSchema`, otherwise undefined. */
  public getUiSchema(): Readonly<AuthoringSchema> | undefined {
    return this.owner.uiSchema;
  }

  /** Resolve authoring field metadata by canonical path (normalizing concrete collection indices). */
  public resolveUiField(path: string): Readonly<AuthoringField> | undefined {
    return resolveAuthoringUiField(this.owner.uiSchema, path);
  }

  public getValue(path: string): unknown {
    this.signals.field(path).revision();
    const node = this.engine?.getBlackboard().get(path);
    if (node?.kind !== 'value') return undefined;
    return node.value;
  }

  /** Reactive selector for a raw engine value. */
  public selectValue(path: WtPathSource): Signal<EngineValue | undefined> {
    return computed(() => this.getValue(this.readPath(path)) as EngineValue | undefined);
  }

  /** Reactive selector for a numeric engine value with a fallback. */
  public selectNumber(path: WtPathSource, fallback = 0): Signal<number> {
    return computed(() => {
      const value = this.getValue(this.readPath(path));
      return typeof value === 'number' ? value : fallback;
    });
  }

  /** Reactive selector for a string engine value with a fallback. */
  public selectString(path: WtPathSource, fallback = ''): Signal<string> {
    return computed(() => {
      const value = this.getValue(this.readPath(path));
      return value === undefined || value === null ? fallback : formatDisplayValue(value);
    });
  }

  /** Reactive selector for a boolean engine value with a fallback. */
  public selectBoolean(path: WtPathSource, fallback = false): Signal<boolean> {
    return computed(() => {
      const value = this.getValue(this.readPath(path));
      return typeof value === 'boolean' ? value : fallback;
    });
  }

  /**
   * Field-scoped reactive selector backed by core's cached `getFieldSlice(path)` with `Object.is` equality so unrelated
   * field edits or async validations trigger zero downstream recomputations.
   */
  public selectFieldSlice(path: WtPathSource): Signal<FieldSlice> {
    return this.signals.committed(
      computed(
        () => {
          const resolvedPath = this.readPath(path);
          this.signals.field(resolvedPath).revision();
          return this.validation?.getFieldSlice(resolvedPath) ?? this.signals.getEmptyFieldSlice(resolvedPath);
        },
        { equal: Object.is },
      ),
      () => this.readPath(path),
    );
  }

  /**
   * Concrete indices present in a collection, highest first (matching engine removal order). Reads the reactive engine
   * version so callers can wrap it in `computed()`.
   */
  public collectionIndices(collectionPath: string): number[] {
    this.version();
    const rows = this.engine?.getCollectionRows(collectionPath) ?? [];
    return rows.map((row) => row.index).reverse();
  }

  /** Remove every item of a collection in one engine transaction. */
  public clearCollection(collectionPath: string): void {
    const indices = this.collectionIndices(collectionPath);
    if (indices.length === 0) return;
    this.batch((dispatch) => {
      for (const index of indices) {
        dispatch({ type: CommandType.RemoveItem, path: collectionPath, index });
      }
    });
  }

  /**
   * Stable row keys owned by the core engine, cached per collection path with structural equality so repeated template
   * reads reuse one signal and unrelated edits avoid downstream recomputation.
   */
  public collectionRowKeys(collectionPath: string, order: WtCollectionOrder = 'numeric'): Signal<readonly string[]> {
    return this.signals.collectionRowKeys(collectionPath, order === 'presentation' ? 'presentation' : 'numeric');
  }

  /**
   * Frozen collection row descriptors owned by the core engine, cached per collection path and order. Local field edits
   * leave row descriptors and array references unchanged.
   */
  public collectionRows(
    collectionPath: string,
    order: WtCollectionOrder = 'numeric',
  ): Signal<readonly WtCollectionRow[]> {
    return this.signals.collectionRows(collectionPath, order === 'presentation' ? 'presentation' : 'numeric');
  }

  /** Returns the stable key assigned to a concrete engine row index, or undefined if absent. */
  public rowKeyAt(collectionPath: string, index: number): string | undefined {
    return this.engine?.getCollectionRowKey(collectionPath, index);
  }

  /** Builds an item field path from a row key, or '' when the row key was deleted. */
  public fieldPathForRowKey(collectionPath: string, rowKey: string, prop: string): string {
    return this.engine?.resolveCollectionPath(collectionPath, rowKey, prop) ?? '';
  }

  /** Removes a collection row by its stable row key (no-op if already deleted). */
  public removeByKey(collectionPath: string, rowKey: string): void {
    this.requireEngine().removeItemByKey(collectionPath, rowKey);
  }

  /** Register a lightweight state-change callback and return its unsubscribe function. */
  public onStateChange(listener: () => void): () => void {
    return this.signals.onStateChange(listener);
  }

  /** Register a listener fired after each completed compile. */
  public onCompile(listener: () => void): () => void {
    return this.signals.onCompile(listener);
  }

  public dispatch(command: ActionCommand): void {
    this.requireEngine().dispatch(command);
  }

  public setValue(path: string, value: EngineValue): void {
    this.dispatch({
      path,
      type: CommandType.SetValue,
      payload: value,
      origin: CommandOrigin.User,
    });
  }

  public batch<Result>(fn: BatchCallback<Result>): void {
    const outer = this.pendingCanonical === null;
    if (outer) this.pendingCanonical = new Map();
    try {
      this.requireEngine().batch<Result>(fn);
      if (outer && this.pendingCanonical) {
        for (const [path, canonical] of this.pendingCanonical) {
          const stored = this.validation?.getFieldSlice(path).draft;
          if (stored) {
            if (canonical) canonicalDrafts.add(stored);
            else canonicalDrafts.delete(stored);
          }
        }
      }
    } finally {
      if (outer) this.pendingCanonical = null;
    }
  }

  public withPreview<Result>(commands: ActionCommand[], project: PreviewCallback<Result>): Result {
    return this.requireEngine().withPreview<Result>(commands, project);
  }

  public isCompiled(): boolean {
    return Boolean(this.engine?.isCompiled());
  }

  public appendItem(collectionPath: string, overrides?: Record<string, EngineValue>): void {
    this.requireEngine().appendItem(collectionPath, overrides);
  }

  /** Move a stable key in presentation order without changing its concrete index. */
  public moveItemByKey(collectionPath: string, rowKey: string, toPosition: number): void {
    this.requireEngine().moveItemByKey(collectionPath, rowKey, toPosition);
  }

  public removeItem(collectionPath: string, index: number): void {
    this.requireEngine().removeItem(collectionPath, index);
  }

  public evaluateVisibility(): Record<string, boolean> {
    return this.requireEngine().evaluateVisibility();
  }

  public isFieldVisible(path: string): boolean {
    return this.requireEngine().isFieldVisible(path);
  }

  public validateAll(): readonly ValidationResult[] {
    return this.validation?.validateAll() ?? Object.freeze([]);
  }

  public validateField(path: string): ValidationResult | undefined {
    return this.validation?.validateField(path);
  }

  public validateFieldValue(path: string, value: EngineValue): ValidationResult {
    if (!this.validation) {
      return Object.freeze({
        path,
        valid: true,
        errors: Object.freeze([]),
        warnings: Object.freeze([]),
      });
    }
    return this.validation.validateFieldValue(path, value);
  }

  /** Merged synchronous and resolved asynchronous validation results. */
  public getValidationResults(): readonly ValidationResult[] {
    return this.validation?.getValidationResults() ?? Object.freeze([]);
  }

  /** Observe validation and pending async work for the current engine and optional scope. */
  public selectValidationStatus(
    paths?: readonly string[] | (() => readonly string[]),
  ): Signal<ValidationStatus | null> {
    return this.signals.committed(
      computed(() => {
        this.version();
        this.signals.validationStatusVersion();
        return this.getValidationStatus(typeof paths === 'function' ? paths() : paths);
      }),
      typeof paths === 'function' ? paths : undefined,
      (a, b) =>
        a === b ||
        (Array.isArray(a) &&
          Array.isArray(b) &&
          a.length === b.length &&
          a.every((entry, index) => entry === b[index])),
    );
  }

  public getValidationStatus(paths?: readonly string[]): ValidationStatus | null {
    return this.validation?.getValidationStatus(paths) ?? null;
  }

  private pendingCanonical: Map<string, boolean> | null = null;

  public setDraft(path: string, draft: FieldDraft | undefined, canonical = false): void {
    this.validation?.setDraft(path, draft);
    if (this.engine?.isInTransaction()) {
      if (this.pendingCanonical) {
        if (draft) this.pendingCanonical.set(path, canonical);
        else this.pendingCanonical.delete(path);
      }
      return;
    }
    if (draft) {
      const stored = this.validation?.getFieldSlice(path).draft;
      if (stored) {
        if (canonical) canonicalDrafts.add(stored);
        else canonicalDrafts.delete(stored);
      }
    }
  }

  /** Track draft edits directly in the caller's reactive context. */
  [READ_FIELD_DRAFT](path: string): FieldDraft | undefined {
    this.signals.field(path).revision();
    return this.validation?.getFieldSlice(path).draft;
  }

  /** Used by the numeric editor to discard local formatting on committed resets. */
  [OBSERVE_EDIT_RESET](path: string): void {
    this.signals.field(path).reset();
  }

  /** Await pending async validations and return the complete submit summary. */
  public getValidationSummary(): Promise<ValidationSummary> | null {
    return this.validation?.getValidationSummary() ?? null;
  }

  /** Deliver the submit summary after validation settles, in the same turn it is read. */
  public withValidationSummary<T>(consume: (summary: ValidationSummary) => T): Promise<T> | null {
    return this.validation?.withValidationSummary(consume) ?? null;
  }

  public explain(path: string): FieldExplanation | null {
    return this.engine?.explain(path) ?? null;
  }

  public exportState(): ExportedEngineState | null {
    return this.engine?.exportState() ?? null;
  }

  public importState(state: ExportedEngineState, options?: ImportStateOptions): void {
    this.requireEngine().importState(state, options);
  }

  /** Underlying engine for advanced integrations (read-only access preferred). */
  public getEngine(): WtEngine | null {
    return this.engine;
  }

  /** Composed validation runtime attached to the active engine. */
  public getValidation(): WtValidation | null {
    return this.validation;
  }

  private readPath(path: WtPathSource): string {
    return typeof path === 'string' ? path : path();
  }

  private requireEngine(): WtEngine {
    if (!this.engine) {
      throw new WtProtocolError(ErrorCode.EngineNotCompiled, 'Engine not compiled. Call compile() first.');
    }
    return this.engine;
  }

  ngOnDestroy(): void {
    this.owner.destroy();
  }
}

/** Providers for a form-scoped engine (+ optional initial schema and compile options). */
export function provideWtEngine(schema?: WtSchema | AuthoringSchema, options?: WtCompileOptions): Provider[] {
  const providers: Provider[] = [
    {
      provide: WtEngineService,
      useFactory: () => new WtEngineService(),
    },
    {
      provide: WT_SCHEMA,
      useValue: schema ?? null,
    },
  ];
  if (options !== undefined) {
    providers.push({
      provide: WT_COMPILE_OPTIONS,
      useValue: options,
    });
  }
  return providers;
}

/** Provider for default `EngineOptions` forwarded to `new WtEngine(...)`. */
export function provideWtEngineOptions(options: EngineOptions): Provider {
  return {
    provide: WT_ENGINE_OPTIONS,
    useValue: options,
  };
}

/** Composable multi-provider for registering custom domain functions before `compile()`. */
export function provideWtFunctions(functions: readonly WtFunctionRegistration[]): Provider {
  return {
    provide: WT_FUNCTIONS,
    useValue: functions,
    multi: true,
  };
}

/** Composable multi-provider for registering custom named validators before `compile()`. */
export function provideWtValidators(validators: Readonly<Record<string, CustomValidatorFn>>): Provider {
  return {
    provide: WT_VALIDATORS,
    useValue: validators,
    multi: true,
  };
}

/** Composable multi-provider for registering engine plugins or factories before `compile()`. */
export function provideWtPlugins(plugins: readonly WtPluginInput[]): Provider {
  return {
    provide: WT_PLUGINS,
    useValue: plugins,
    multi: true,
  };
}
