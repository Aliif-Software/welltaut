import {
  DestroyRef,
  Injectable,
  InjectionToken,
  OnDestroy,
  Provider,
  Signal,
  computed,
  signal,
} from '@angular/core';
import {
  ActionCommand,
  AuthoringField,
  AuthoringSchema,
  ChangeSet,
  CommandOrigin,
  CommandType,
  CompileOptions,
  CustomValidatorFn,
  WtEngine,
  WtFunctionRegistration,
  WtPlugin,
  WtProtocolError,
  WtSchema,
  WtValidation,
  EngineOptions,
  EngineValue,
  ErrorCode,
  ExportedEngineState,
  FieldExplanation,
  FieldSlice,
  FunctionArity,
  FunctionCallback,
  FunctionRegistrationOptions,
  ImportStateOptions,
  ReadonlyBlackboard,
  SchemaTransform,
  SchemaTransformOptions,
  ValidationResult,
  ValidationSummary,
  freezeSchemaSnapshot,
  isAuthoringSchema,
  resolveAuthoringUiField,
} from '@welltaut/core';
import { BehaviorSubject, Subject } from 'rxjs';

import { tryInjectOptional } from '../try-inject';

export type { WtFunctionRegistration } from '@welltaut/core';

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

/**
 * Multi-provider token for custom domain functions registered before `compile()` freezes the
 * registry.
 */
export const WT_FUNCTIONS = new InjectionToken<readonly (readonly WtFunctionRegistration[])[]>(
  'WT_FUNCTIONS',
);

/** Multi-provider token for custom named validators registered before `compile()`. */
export const WT_VALIDATORS = new InjectionToken<
  readonly Readonly<Record<string, CustomValidatorFn>>[]
>('WT_VALIDATORS');

/** Multi-provider token for engine plugins registered before `compile()`. */
export const WT_PLUGINS = new InjectionToken<readonly (readonly WtPlugin[])[]>('WT_PLUGINS');

/** A literal engine path, a path signal, or a lazy path getter. */
export type WtPathSource = string | Signal<string> | (() => string);

const EMPTY_SCHEMA: Readonly<WtSchema> = Object.freeze({});
const EMPTY_STATE: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * Injectable service wrapping the WellTaut engine for Angular with Signal and Observable state
 * streams. Scope per form host via `providers: provideWtForm()` or `provideWtEngine()`.
 */
@Injectable()
export class WtEngineService implements OnDestroy {
  private engine: WtEngine | null = null;
  private validation: WtValidation | null = null;
  private uiSchema: Readonly<AuthoringSchema> | undefined;
  private compiledSourceSchema: WtSchema | AuthoringSchema | undefined;
  private activeEngineOptions: EngineOptions | undefined;
  private activeCompileOptions: (CompileOptions & SchemaTransformOptions) | undefined;
  private cachedSchema: Readonly<WtSchema> | null = null;
  private cachedSchemaRevision = -1;
  private readonly stateSubject = new BehaviorSubject<Readonly<Record<string, unknown>>>(
    EMPTY_STATE,
  );
  private readonly validationSubject = new BehaviorSubject<readonly ValidationResult[]>(
    Object.freeze([]),
  );
  private readonly changeSubject = new Subject<ChangeSet>();
  private readonly stateListeners = new Set<() => void>();
  private readonly compileListeners = new Set<() => void>();
  private unsubValidation: (() => void) | null = null;

  /** Signal of the current engine blackboard snapshot */
  public readonly state = signal<Readonly<Record<string, unknown>>>(EMPTY_STATE);

  /** Signal of the current validation results */
  public readonly validations = signal<readonly ValidationResult[]>(Object.freeze([]));

  /** Monotonically increasing signal version bumped on every state update */
  public readonly version = signal(0);

  /** Observable of the current form state */
  public readonly state$ = this.stateSubject.asObservable();

  /** Observable of change sets from the engine */
  public readonly changes$ = this.changeSubject.asObservable();

  /** Observable of validation results after each mutation */
  public readonly validations$ = this.validationSubject.asObservable();

  private readonly pendingFunctions = new Map<string, WtFunctionRegistration>();
  private readonly pendingValidators = new Map<string, CustomValidatorFn>();
  private readonly pendingPlugins: WtPlugin[] = [];
  private readonly rowKeySignals = new Map<string, Signal<readonly string[]>>();
  private readonly emptyFieldSlices = new Map<string, FieldSlice>();
  private readonly defaultEngineOptions = tryInjectOptional(WT_ENGINE_OPTIONS) ?? undefined;
  private readonly destroyRef = tryInjectOptional(DestroyRef);
  private destroyed = false;

  constructor() {
    const functionGroups = tryInjectOptional(WT_FUNCTIONS);
    if (functionGroups) {
      for (const group of functionGroups) {
        for (const fn of group) {
          this.pendingFunctions.set(fn.name, fn);
        }
      }
    }

    const validatorGroups = tryInjectOptional(WT_VALIDATORS);
    if (validatorGroups) {
      for (const group of validatorGroups) {
        for (const [name, validate] of Object.entries(group)) {
          this.pendingValidators.set(name, validate);
        }
      }
    }

    const pluginGroups = tryInjectOptional(WT_PLUGINS);
    if (pluginGroups) {
      for (const group of pluginGroups) {
        for (const plugin of group) {
          this.pendingPlugins.push(plugin);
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
   * Register a custom domain function. Must be called before `compile()` freezes the engine's
   * function registry; calling after compile surfaces core's `RegistryFrozen` error.
   */
  public registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void {
    if (this.engine?.isCompiled()) {
      this.engine.registerFunction(name, arity, evaluate, options);
      return;
    }
    this.pendingFunctions.set(name, {
      name,
      arity,
      evaluate,
      ...(options?.pure !== undefined ? { pure: options.pure } : {}),
    });
    this.engine?.registerFunction(name, arity, evaluate, options);
  }

  /** Register a named custom validator (can be called before or after compile). */
  public registerValidator(name: string, validate: CustomValidatorFn): void {
    this.validation?.registerValidator(name, validate);
    this.pendingValidators.set(name, validate);
  }

  /** Register an engine plugin (can be called before or after compile). */
  public registerPlugin(plugin: WtPlugin): void {
    this.engine?.registerPlugin(plugin);
    this.pendingPlugins.push(plugin);
  }

  /** Returns the exact schema reference last compiled through this service. */
  public getCompiledSourceSchema(): WtSchema | AuthoringSchema | undefined {
    return this.compiledSourceSchema;
  }

  /** Initialize or recompile the engine with a flat WtSchema or versioned AuthoringSchema. */
  public compile(schema: WtSchema | AuthoringSchema, options?: WtCompileOptions): void {
    const { engineOptions: callEngineOptions, ...compileOptions } = options ?? {};

    // Reuse existing engine when engineOptions are unchanged so live WtPlugin instances keep
    // their lifecycle intact (atomic compile rollback on failure, no inverted onDestroy()).
    if (this.engine && this.validation && callEngineOptions === undefined) {
      let nextUiSchema: Readonly<AuthoringSchema> | undefined;
      if (isAuthoringSchema(schema)) {
        const result = new SchemaTransform(compileOptions).transform(schema);
        nextUiSchema = freezeSchemaSnapshot(result.uiSchema);
        this.engine.compile(result.coreSchema, {
          ...compileOptions,
          schemaVersion: compileOptions.schemaVersion ?? result.schemaVersion,
        });
      } else {
        nextUiSchema = undefined;
        this.engine.compile(schema, options ? compileOptions : undefined);
      }
      this.rowKeySignals.clear();
      this.cachedSchema = null;
      this.cachedSchemaRevision = -1;
      this.uiSchema = nextUiSchema;
      this.compiledSourceSchema = schema;
      this.activeCompileOptions = options ? compileOptions : undefined;
      const nextValidations = this.validation.getValidationResults();
      this.validations.set(nextValidations);
      this.validationSubject.next(nextValidations);
      this.updateState();
      for (const listener of this.compileListeners) listener();
      return;
    }

    const engineOptions: EngineOptions | undefined =
      this.defaultEngineOptions || callEngineOptions
        ? { ...this.defaultEngineOptions, ...callEngineOptions }
        : undefined;

    const compileSchemaOnTarget = (
      target: WtEngine,
      targetSchema: WtSchema | AuthoringSchema,
      targetCompileOptions: (CompileOptions & SchemaTransformOptions) | undefined,
    ): Readonly<AuthoringSchema> | undefined => {
      if (isAuthoringSchema(targetSchema)) {
        const result = new SchemaTransform(targetCompileOptions).transform(targetSchema);
        target.compile(result.coreSchema, {
          ...targetCompileOptions,
          schemaVersion: targetCompileOptions?.schemaVersion ?? result.schemaVersion,
        });
        return freezeSchemaSnapshot(result.uiSchema);
      }
      target.compile(targetSchema, targetCompileOptions);
      return undefined;
    };

    const nextCompileOptions = options ? compileOptions : undefined;

    const registerFunctionsAndValidators = (
      targetEngine: WtEngine,
      targetValidation: WtValidation,
    ): void => {
      for (const fn of this.pendingFunctions.values()) {
        targetEngine.registerFunction(
          fn.name,
          fn.arity,
          fn.evaluate,
          fn.pure !== undefined ? { pure: fn.pure } : undefined,
        );
      }
      for (const [name, fn] of this.pendingValidators) {
        targetValidation.registerValidator(name, fn);
      }
    };

    const attachEngineInstance = (
      nextEngine: WtEngine,
      nextValidation: WtValidation,
      nextUi: Readonly<AuthoringSchema> | undefined,
      sourceSchema: WtSchema | AuthoringSchema,
      appliedEngineOptions: EngineOptions | undefined,
      appliedCompileOptions: (CompileOptions & SchemaTransformOptions) | undefined,
    ): void => {
      this.rowKeySignals.clear();
      this.cachedSchema = null;
      this.cachedSchemaRevision = -1;
      this.uiSchema = nextUi;
      this.compiledSourceSchema = sourceSchema;
      this.activeEngineOptions = appliedEngineOptions;
      this.activeCompileOptions = appliedCompileOptions;

      nextEngine.subscribe((changeSet: ChangeSet) => {
        this.changeSubject.next(changeSet);
        this.updateState();
      });

      this.unsubValidation = nextValidation.subscribeToValidations((results) => {
        this.validations.set(results);
        this.validationSubject.next(results);
      });

      this.engine = nextEngine;
      this.validation = nextValidation;

      const initialValidations = nextValidation.getValidationResults();
      this.validations.set(initialValidations);
      this.validationSubject.next(initialValidations);
      this.updateState();
    };

    // If replacing a live engine (different engineOptions), probe without attaching live plugins
    // first so a failed schema compile never calls plugin.onDestroy() on surviving plugins, and
    // snapshot prior schema/state so a throwing plugin.init() never leaves this.engine === null.
    const hadLiveEngine = this.engine !== null;
    const prevSchema = this.compiledSourceSchema;
    const prevEngineOptions = this.activeEngineOptions;
    const prevCompileOptions = this.activeCompileOptions;
    const prevExport: ExportedEngineState | null =
      this.engine && this.engine.isCompiled() ? this.engine.exportState() : null;

    if (this.engine) {
      const probeEngine = new WtEngine(engineOptions);
      const probeValidation = new WtValidation(probeEngine);
      try {
        registerFunctionsAndValidators(probeEngine, probeValidation);
        compileSchemaOnTarget(probeEngine, schema, nextCompileOptions);
      } finally {
        probeValidation.destroy();
        probeEngine.destroy();
      }
      this.disposeCurrentEngine();
    }

    const candidateEngine = new WtEngine(engineOptions);
    const candidateValidation = new WtValidation(candidateEngine);
    let candidateUiSchema: Readonly<AuthoringSchema> | undefined;
    try {
      registerFunctionsAndValidators(candidateEngine, candidateValidation);
      for (const plugin of this.pendingPlugins) {
        candidateEngine.registerPlugin(plugin);
      }
      candidateUiSchema = compileSchemaOnTarget(candidateEngine, schema, nextCompileOptions);
    } catch (error) {
      candidateValidation.destroy();
      candidateEngine.destroy();
      if (hadLiveEngine && prevSchema !== undefined) {
        const recoveredEngine = new WtEngine(prevEngineOptions);
        const recoveredValidation = new WtValidation(recoveredEngine);
        registerFunctionsAndValidators(recoveredEngine, recoveredValidation);
        for (const plugin of this.pendingPlugins) {
          try {
            recoveredEngine.registerPlugin(plugin);
          } catch (recoveryError) {
            prevEngineOptions?.logger?.error?.(
              'Plugin init error during engine recovery:',
              recoveryError,
            );
          }
        }
        const recoveredUi = compileSchemaOnTarget(recoveredEngine, prevSchema, prevCompileOptions);
        if (prevExport) {
          recoveredEngine.importState(prevExport, { allowSchemaVersionMismatch: true });
        }
        attachEngineInstance(
          recoveredEngine,
          recoveredValidation,
          recoveredUi,
          prevSchema,
          prevEngineOptions,
          prevCompileOptions,
        );
      }
      throw error;
    }

    attachEngineInstance(
      candidateEngine,
      candidateValidation,
      candidateUiSchema,
      schema,
      engineOptions,
      nextCompileOptions,
    );
    for (const listener of this.compileListeners) listener();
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
   * Cached read-only snapshot of the compiled schema, refreshed only when compiled schema structure
   * changes. Avoids cloning on form hot paths.
   */
  public getCachedSchema(): Readonly<WtSchema> {
    if (!this.engine) return EMPTY_SCHEMA;
    const revision = this.engine.getSchemaRevision();
    if (this.cachedSchema !== null && this.cachedSchemaRevision === revision) {
      return this.cachedSchema;
    }
    this.cachedSchema = freezeSchemaSnapshot(this.engine.getSchema());
    this.cachedSchemaRevision = revision;
    return this.cachedSchema;
  }

  public getSchemaVersion(): string | undefined {
    return this.engine?.getSchemaVersion();
  }

  /** Resolved authoring UI schema when compiled from an `AuthoringSchema`, otherwise undefined. */
  public getUiSchema(): Readonly<AuthoringSchema> | undefined {
    return this.uiSchema;
  }

  /** Resolve authoring field metadata by canonical path (normalizing concrete collection indices). */
  public resolveUiField(path: string): Readonly<AuthoringField> | undefined {
    return resolveAuthoringUiField(this.uiSchema, path);
  }

  public getValue(path: string): unknown {
    const node = this.state()[path] as { kind?: string; value?: unknown } | undefined;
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
      return value === undefined || value === null ? fallback : String(value);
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
   * Field-scoped reactive selector backed by core's cached `getFieldSlice(path)` with `Object.is`
   * equality so unrelated field edits or async validations trigger zero downstream recomputations.
   */
  public selectFieldSlice(path: WtPathSource): Signal<FieldSlice> {
    return computed(
      () => {
        this.version();
        this.validations();
        const resolvedPath = this.readPath(path);
        return (
          this.validation?.getFieldSlice(resolvedPath) ?? this.getEmptyFieldSlice(resolvedPath)
        );
      },
      { equal: Object.is },
    );
  }

  /**
   * Concrete indices present in a collection, highest first (matching engine removal order). Reads
   * the reactive engine version so callers can wrap it in `computed()`.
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
   * Stable row keys owned by the core engine, cached per collection path with structural equality
   * so repeated template reads reuse one signal and unrelated edits avoid downstream
   * recomputation.
   */
  public collectionRowKeys(collectionPath: string): Signal<readonly string[]> {
    let cached = this.rowKeySignals.get(collectionPath);
    if (!cached) {
      cached = computed(
        () => {
          this.version();
          return (this.engine?.getCollectionRows(collectionPath) ?? []).map((row) => row.key);
        },
        {
          equal: (a, b) => a.length === b.length && a.every((key, idx) => key === b[idx]),
        },
      );
      this.rowKeySignals.set(collectionPath, cached);
    }
    return cached;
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
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  /** Register a listener fired after each completed compile. */
  public onCompile(listener: () => void): () => void {
    this.compileListeners.add(listener);
    return () => this.compileListeners.delete(listener);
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

  public batch(fn: (dispatch: (cmd: ActionCommand) => void) => void): void {
    this.requireEngine().batch(fn);
  }

  public isCompiled(): boolean {
    return Boolean(this.engine?.isCompiled());
  }

  public appendItem(collectionPath: string, overrides?: Record<string, EngineValue>): void {
    this.requireEngine().appendItem(collectionPath, overrides);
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

  /** Await pending async validations and return the complete submit summary. */
  public getValidationSummary(): Promise<ValidationSummary> | null {
    return this.validation?.getValidationSummary() ?? null;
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

  private getEmptyFieldSlice(path: string): FieldSlice {
    let slice = this.emptyFieldSlices.get(path);
    if (!slice) {
      slice = Object.freeze({
        path,
        value: undefined,
        visible: true,
        validation: undefined,
        isValid: true,
        error: undefined,
      });
      this.emptyFieldSlices.set(path, slice);
    }
    return slice;
  }

  private requireEngine(): WtEngine {
    if (!this.engine) {
      throw new WtProtocolError(
        ErrorCode.EngineNotCompiled,
        'Engine not compiled. Call compile() first.',
      );
    }
    return this.engine;
  }

  private disposeCurrentEngine(): void {
    this.cachedSchema = null;
    this.cachedSchemaRevision = -1;
    if (!this.engine) return;
    this.unsubValidation?.();
    this.unsubValidation = null;
    this.validation?.destroy();
    this.validation = null;
    this.engine.destroy();
    this.engine = null;
  }

  private updateState(): void {
    const nextSnapshot = this.getState();
    this.state.set(nextSnapshot);
    this.version.update((v) => v + 1);
    this.stateSubject.next(nextSnapshot);
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  ngOnDestroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.uiSchema = undefined;
    this.compiledSourceSchema = undefined;
    this.cachedSchema = null;
    this.cachedSchemaRevision = -1;
    this.stateListeners.clear();
    this.compileListeners.clear();
    this.rowKeySignals.clear();
    this.emptyFieldSlices.clear();
    this.disposeCurrentEngine();
    this.stateSubject.complete();
    this.validationSubject.complete();
    this.changeSubject.complete();
  }
}

/** Providers for a form-scoped engine (+ optional initial schema and compile options). */
export function provideWtEngine(
  schema?: WtSchema | AuthoringSchema,
  options?: WtCompileOptions,
): Provider[] {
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
export function provideWtValidators(
  validators: Readonly<Record<string, CustomValidatorFn>>,
): Provider {
  return {
    provide: WT_VALIDATORS,
    useValue: validators,
    multi: true,
  };
}

/** Composable multi-provider for registering engine plugins before `compile()`. */
export function provideWtPlugins(plugins: readonly WtPlugin[]): Provider {
  return {
    provide: WT_PLUGINS,
    useValue: plugins,
    multi: true,
  };
}
