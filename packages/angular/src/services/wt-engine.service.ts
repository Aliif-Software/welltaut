import {
  DestroyRef,
  Injectable,
  InjectionToken,
  OnDestroy,
  Provider,
  Signal,
  WritableSignal,
  computed,
  signal,
} from '@angular/core';
import {
  ActionCommand,
  AuthoringField,
  AuthoringSchema,
  type BatchCallback,
  ChangeSet,
  CommandOrigin,
  CommandType,
  CompileOptions,
  CustomValidatorFn,
  WtEngine,
  WtFunctionRegistration,
  WtPlugin,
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
  FunctionName,
  FunctionRegistrationOptions,
  ImportStateOptions,
  ReadonlyBlackboard,
  SchemaTransform,
  SchemaTransformOptions,
  ValidationResult,
  ValidationSummary,
  ValidationStatus,
  freezeSchemaSnapshot,
  isAuthoringSchema,
  resolveAuthoringUiField,
} from '@welltaut/core';
import { subscribeToDraftChanges, type FieldDraftChange } from '@welltaut/core/adapter';
import { BehaviorSubject, Subject } from 'rxjs';

import { tryInjectOptional } from '../try-inject';
import { OBSERVE_EDIT_RESET } from './edit-reset';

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

/** Multi-provider token for engine plugins or plugin factories registered before `compile()`. */
export const WT_PLUGINS = new InjectionToken<readonly (readonly WtPluginInput[])[]>('WT_PLUGINS');

function resolvePluginInput(entry: WtPluginInput): WtPlugin {
  return typeof entry === 'function' ? entry() : entry;
}

/** A literal engine path, a path signal, or a lazy path getter. */
export type WtPathSource = string | Signal<string> | (() => string);

interface DraftSignals {
  readonly textVersion: WritableSignal<number>;
  readonly resetVersion: WritableSignal<number>;
}

export const READ_FIELD_DRAFT = Symbol.for('welltaut.angular.readFieldDraft.v1');

const EMPTY_SCHEMA: Readonly<WtSchema> = Object.freeze({});
const EMPTY_STATE: Readonly<Record<string, unknown>> = Object.freeze({});

/**
 * Injectable service wrapping the WellTaut engine for Angular with Signal and Observable state
 * streams. Scope per form host via `providers: provideWtForm()` or `provideWtEngine()`.
 */
const BUILTIN_FUNCTION_NAMES = new Set<string>(Object.values(FunctionName));

function normalizeValidatorName(name: string): string {
  const key = name.trim();
  if (!key) {
    throw new WtProtocolError(ErrorCode.InvalidValidatorName, 'Validator name cannot be empty');
  }
  return key;
}

@Injectable()
export class WtEngineService implements OnDestroy {
  private engine: WtEngine | null = null;
  private validation: WtValidation | null = null;
  private uiSchema: Readonly<AuthoringSchema> | undefined;
  private compiledSourceSchema: WtSchema | AuthoringSchema | undefined;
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
  private readonly validationStatusVersion = signal(0);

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
  private readonly pendingPlugins: WtPluginInput[] = [];
  private readonly rowKeySignals = new Map<string, Signal<readonly string[]>>();
  private readonly emptyFieldSlices = new Map<string, FieldSlice>();
  private readonly draftSignals = new Map<string, DraftSignals>();
  private readonly defaultEngineOptions = tryInjectOptional(WT_ENGINE_OPTIONS) ?? undefined;
  private readonly destroyRef = tryInjectOptional(DestroyRef);
  private destroyed = false;
  private activeEngineOptions: EngineOptions | undefined = this.defaultEngineOptions;
  private activeLogger: EngineOptions['logger'] | undefined = this.defaultEngineOptions?.logger;
  private readonly destroyedRawPlugins = new WeakSet<WtPlugin>();

  constructor() {
    const functionGroups = tryInjectOptional(WT_FUNCTIONS);
    if (functionGroups) {
      for (const group of functionGroups) {
        for (const fn of group) {
          this.stagePendingFunction(fn);
        }
      }
    }

    const validatorGroups = tryInjectOptional(WT_VALIDATORS);
    if (validatorGroups) {
      for (const group of validatorGroups) {
        for (const [name, validate] of Object.entries(group)) {
          this.pendingValidators.set(normalizeValidatorName(name), validate);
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

  private assertRegistrationAllowed(extension: 'function' | 'validator' | 'plugin'): void {
    if (this.destroyed) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        `Cannot register ${extension} on a destroyed WtEngineService.`,
      );
    }
  }

  private stagePendingFunction(fn: WtFunctionRegistration): void {
    const hasCustomRegistry = this.defaultEngineOptions?.registry !== undefined;
    if (
      this.pendingFunctions.has(fn.name) ||
      (!hasCustomRegistry && BUILTIN_FUNCTION_NAMES.has(fn.name))
    ) {
      throw new WtProtocolError(
        ErrorCode.DuplicateFunction,
        `Function "${fn.name}" is already registered.`,
      );
    }
    this.pendingFunctions.set(fn.name, {
      name: fn.name,
      arity: { ...fn.arity },
      evaluate: fn.evaluate,
      ...(fn.pure !== undefined ? { pure: fn.pure } : {}),
    });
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
    this.assertRegistrationAllowed('function');
    if (this.engine) {
      this.engine.registerFunction(name, arity, evaluate, options);
      this.pendingFunctions.set(name, {
        name,
        arity: { ...arity },
        evaluate,
        ...(options?.pure !== undefined ? { pure: options.pure } : {}),
      });
      return;
    }
    this.stagePendingFunction({
      name,
      arity,
      evaluate,
      ...(options?.pure !== undefined ? { pure: options.pure } : {}),
    });
  }

  /** Register a named custom validator (can be called before or after compile). */
  public registerValidator(name: string, validate: CustomValidatorFn): void {
    this.assertRegistrationAllowed('validator');
    const key = normalizeValidatorName(name);
    this.validation?.registerValidator(key, validate);
    this.pendingValidators.set(key, validate);
  }

  /**
   * Register an engine plugin instance or per-engine plugin factory (`() => WtPlugin`). Use a
   * factory when replacing `engineOptions` on a live service so each engine owns fresh state.
   */
  public registerPlugin(plugin: WtPluginInput): void {
    this.assertRegistrationAllowed('plugin');
    if (this.engine) {
      this.engine.registerPlugin(resolvePluginInput(plugin));
    }
    this.pendingPlugins.push(plugin);
  }

  /** Returns the exact schema reference last compiled through this service. */
  public getCompiledSourceSchema(): WtSchema | AuthoringSchema | undefined {
    return this.compiledSourceSchema;
  }

  /** Initialize or recompile the engine with a flat WtSchema or versioned AuthoringSchema. */
  public compile(schema: WtSchema | AuthoringSchema, options?: WtCompileOptions): void {
    if (this.destroyed) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        'Cannot call compile() on a destroyed WtEngineService.',
      );
    }
    const { engineOptions: callEngineOptions, ...compileOptions } = options ?? {};

    // Reuse existing engine when engineOptions are unchanged so live WtPlugin instances keep
    // their lifecycle intact (atomic compile rollback on failure, no inverted onDestroy()).
    if (this.engine && this.validation && callEngineOptions === undefined) {
      let nextUiSchema: Readonly<AuthoringSchema> | undefined;
      let coreSchema: WtSchema;
      let nextOptions: CompileOptions | undefined;
      if (isAuthoringSchema(schema)) {
        const result = new SchemaTransform(compileOptions).transform(schema);
        nextUiSchema = freezeSchemaSnapshot(result.uiSchema);
        coreSchema = result.coreSchema;
        nextOptions = {
          ...compileOptions,
          schemaVersion: compileOptions.schemaVersion ?? result.schemaVersion,
        };
      } else {
        nextUiSchema = undefined;
        coreSchema = schema;
        nextOptions = options ? compileOptions : undefined;
      }
      const prevUiSchema = this.uiSchema;
      const prevCompiledSourceSchema = this.compiledSourceSchema;
      this.cachedSchema = null;
      this.cachedSchemaRevision = -1;
      this.uiSchema = nextUiSchema;
      this.compiledSourceSchema = schema;
      try {
        this.engine.compile(coreSchema, nextOptions);
      } catch (error) {
        this.uiSchema = prevUiSchema;
        this.compiledSourceSchema = prevCompiledSourceSchema;
        this.cachedSchema = null;
        this.cachedSchemaRevision = -1;
        throw error;
      }
      this.draftSignals.clear();
      this.rowKeySignals.clear();
      this.publishCompiledState(this.validation);
      return;
    }

    const engineOptions: EngineOptions | undefined =
      this.defaultEngineOptions || callEngineOptions
        ? {
            ...this.defaultEngineOptions,
            ...callEngineOptions,
            ...(this.defaultEngineOptions?.decimal || callEngineOptions?.decimal
              ? {
                  decimal: { ...this.defaultEngineOptions?.decimal, ...callEngineOptions?.decimal },
                }
              : {}),
          }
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

    if (this.engine?.isEmitting()) {
      throw new WtProtocolError(
        ErrorCode.ReentrantTransaction,
        'Cannot call compile() while inside emit().',
      );
    }
    if (this.engine?.isInTransaction()) {
      throw new WtProtocolError(
        ErrorCode.RecompileInsideBatch,
        'Cannot call compile() while a batch() transaction is active.',
      );
    }

    if (this.engine) {
      if (
        engineOptions?.blackboard !== undefined &&
        engineOptions.blackboard === this.activeEngineOptions?.blackboard
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace live engineOptions while reusing the same custom blackboard instance.',
        );
      }
      if (
        engineOptions?.registry !== undefined &&
        engineOptions.registry === this.activeEngineOptions?.registry
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace live engineOptions while reusing the same custom function registry instance.',
        );
      }
    }

    // Require plugin factories when replacing a live engine's engineOptions so candidate creation
    // and compilation can run losslessly without mutating or destroying surviving plugin state.
    if (this.engine && this.pendingPlugins.some((entry) => typeof entry !== 'function')) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        'Cannot replace live engineOptions while raw WtPlugin instances are registered; register plugin factories (() => WtPlugin) instead.',
      );
    }
    if (
      this.pendingPlugins.some(
        (entry) => typeof entry !== 'function' && this.destroyedRawPlugins.has(entry),
      )
    ) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        'Cannot reuse a raw WtPlugin instance that was destroyed after a failed compile; register plugin factories (() => WtPlugin) instead.',
      );
    }

    const candidateEngine = new WtEngine(engineOptions);
    const candidateValidation = new WtValidation(candidateEngine);
    const initializedRawPlugins: WtPlugin[] = [];
    let candidateUiSchema: Readonly<AuthoringSchema> | undefined;
    try {
      registerFunctionsAndValidators(candidateEngine, candidateValidation);
      for (const entry of this.pendingPlugins) {
        const instance = resolvePluginInput(entry);
        candidateEngine.registerPlugin(instance);
        if (typeof entry !== 'function') {
          initializedRawPlugins.push(instance);
        }
      }
      candidateUiSchema = compileSchemaOnTarget(candidateEngine, schema, nextCompileOptions);
    } catch (error) {
      candidateValidation.destroy();
      candidateEngine.destroy();
      for (const rawPlugin of initializedRawPlugins) {
        this.destroyedRawPlugins.add(rawPlugin);
      }
      throw error;
    }

    const prevEngine = this.engine;
    const prevValidation = this.validation;
    const prevUnsubValidation = this.unsubValidation;

    this.draftSignals.clear();
    this.rowKeySignals.clear();
    this.cachedSchema = null;
    this.cachedSchemaRevision = -1;
    this.uiSchema = candidateUiSchema;
    this.compiledSourceSchema = schema;
    this.activeEngineOptions = engineOptions;
    this.activeLogger = engineOptions?.logger;

    candidateEngine.subscribe((changeSet: ChangeSet) => {
      this.changeSubject.next(changeSet);
      this.updateState();
    });

    const unsubResults = candidateValidation.subscribeToValidations((results) => {
      this.validations.set(results);
      this.validationSubject.next(results);
    });
    const unsubStatus = candidateValidation.subscribeToValidationStatus(() => {
      this.validationStatusVersion.update((version) => version + 1);
    });
    const unsubDrafts = subscribeToDraftChanges(candidateValidation, (change) =>
      this.publishDraftChange(change),
    );
    this.unsubValidation = () => {
      unsubResults();
      unsubStatus();
      unsubDrafts();
    };

    this.engine = candidateEngine;
    this.validation = candidateValidation;

    if (prevEngine) {
      this.disposeEnginePair(prevEngine, prevValidation, prevUnsubValidation);
    }

    this.publishCompiledState(candidateValidation);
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
        this.validationStatusVersion();
        const resolvedPath = this.readPath(path);
        this.getDraftSignals(resolvedPath).textVersion();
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

  public batch<Result>(fn: BatchCallback<Result>): void {
    this.requireEngine().batch<Result>(fn);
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

  /** Observe validation and pending async work for the current engine and optional scope. */
  public selectValidationStatus(
    paths?: readonly string[] | (() => readonly string[]),
  ): Signal<ValidationStatus | null> {
    return computed(() => {
      this.version();
      this.validationStatusVersion();
      return this.getValidationStatus(typeof paths === 'function' ? paths() : paths);
    });
  }

  public getValidationStatus(paths?: readonly string[]): ValidationStatus | null {
    return this.validation?.getValidationStatus(paths) ?? null;
  }

  public setDraft(path: string, draft: FieldDraft | undefined): void {
    this.validation?.setDraft(path, draft);
  }

  /** Track draft edits directly in the caller's reactive context. */
  [READ_FIELD_DRAFT](path: string): FieldDraft | undefined {
    this.getDraftSignals(path).textVersion();
    return this.validation?.getFieldSlice(path).draft;
  }

  /** Used by the numeric editor to discard local formatting on committed resets. */
  [OBSERVE_EDIT_RESET](path: string): void {
    this.getDraftSignals(path).resetVersion();
  }

  private getDraftSignals(path: string): DraftSignals {
    let events = this.draftSignals.get(path);
    if (!events) {
      events = { textVersion: signal(0), resetVersion: signal(0) };
      this.draftSignals.set(path, events);
    }
    return events;
  }

  private publishDraftChange(change: FieldDraftChange): void {
    if (change.kind === 'edit') {
      this.draftSignals.get(change.path)?.textVersion.update((version) => version + 1);
      return;
    }
    for (const path of change.paths ?? Array.from(this.draftSignals.keys())) {
      const events = this.draftSignals.get(path);
      if (!events) continue;
      events.textVersion.update((version) => version + 1);
      events.resetVersion.update((version) => version + 1);
    }
    for (const path of change.removedPaths ?? []) this.draftSignals.delete(path);
    if (change.schemaOnly) {
      this.version.update((version) => version + 1);
      this.notifyListeners(this.stateListeners, 'State listener error:');
    }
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

  private disposeEnginePair(
    engine: WtEngine,
    validation: WtValidation | null,
    unsubValidation: (() => void) | null,
  ): void {
    try {
      unsubValidation?.();
      validation?.destroy();
    } finally {
      engine.destroy();
    }
  }

  private disposeCurrentEngine(): void {
    this.cachedSchema = null;
    this.cachedSchemaRevision = -1;
    const engine = this.engine;
    if (!engine) return;
    const validation = this.validation;
    const unsubValidation = this.unsubValidation;
    this.unsubValidation = null;
    this.validation = null;
    this.engine = null;
    this.disposeEnginePair(engine, validation, unsubValidation);
  }

  private notifyListeners(listeners: ReadonlySet<() => void>, label: string): void {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch (error) {
        try {
          (this.activeLogger ?? console).error?.(label, error);
        } catch {
          // Never allow a throwing logger to abort remaining compile or state listeners.
        }
      }
    }
  }

  private publishCompiledState(validation: WtValidation): void {
    const nextValidations = validation.getValidationResults();
    const nextSnapshot = this.getState();
    this.validations.set(nextValidations);
    this.state.set(nextSnapshot);
    this.version.update((v) => v + 1);
    this.notifyListeners(this.compileListeners, 'Compile listener error:');
    this.validationSubject.next(nextValidations);
    this.stateSubject.next(nextSnapshot);
    this.notifyListeners(this.stateListeners, 'State listener error:');
  }

  private updateState(): void {
    const nextSnapshot = this.getState();
    this.state.set(nextSnapshot);
    this.version.update((v) => v + 1);
    this.stateSubject.next(nextSnapshot);
    this.notifyListeners(this.stateListeners, 'State listener error:');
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
    this.draftSignals.clear();
    this.pendingFunctions.clear();
    this.pendingValidators.clear();
    this.pendingPlugins.length = 0;
    this.disposeCurrentEngine();
    this.version.update((version) => version + 1);
    this.validationStatusVersion.update((version) => version + 1);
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

/** Composable multi-provider for registering engine plugins or factories before `compile()`. */
export function provideWtPlugins(plugins: readonly WtPluginInput[]): Provider {
  return {
    provide: WT_PLUGINS,
    useValue: plugins,
    multi: true,
  };
}
