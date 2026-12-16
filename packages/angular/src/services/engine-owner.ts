import {
  AuthoringSchema,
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
  ErrorCode,
  FunctionArity,
  FunctionCallback,
  FunctionRegistrationOptions,
  SchemaTransform,
  freezeSchemaSnapshot,
  isAuthoringSchema,
} from '@welltaut/core';
import { compileWithExtensions } from '@welltaut/core/adapter';

import type { EngineSignals } from './engine-signals';
import type { WtCompileOptions } from './wt-engine.service';

function resolvePluginInput(entry: WtPluginInput): WtPlugin {
  return typeof entry === 'function' ? entry() : entry;
}

// Only Core knows which plugins finished initialization before a compile failure.
function trackRawPlugin(plugin: WtPlugin, destroyed: WeakSet<WtPlugin>): WtPlugin {
  return {
    name: plugin.name,
    init(view) {
      plugin.init(view);
      if (plugin.onCompile) this.onCompile = plugin.onCompile.bind(plugin);
      if (plugin.deriveCommands) this.deriveCommands = plugin.deriveCommands.bind(plugin);
      if (plugin.afterTransaction) this.afterTransaction = plugin.afterTransaction.bind(plugin);
    },
    onDestroy() {
      destroyed.add(plugin);
      plugin.onDestroy();
    },
  };
}

const EMPTY_SCHEMA: Readonly<WtSchema> = Object.freeze({});

function duplicateFunction(name: string): WtProtocolError {
  return new WtProtocolError(
    ErrorCode.DuplicateFunction,
    `Function "${name}" is already registered.`,
  );
}

function normalizeValidatorName(name: string): string {
  const key = name.trim();
  if (!key) {
    throw new WtProtocolError(ErrorCode.InvalidValidatorName, 'Validator name cannot be empty');
  }
  return key;
}

export class EngineOwner {
  engine: WtEngine | null = null;
  validation: WtValidation | null = null;
  uiSchema: Readonly<AuthoringSchema> | undefined;
  compiledSourceSchema: WtSchema | AuthoringSchema | undefined;
  private cachedSchema: Readonly<WtSchema> | null = null;
  private cachedSchemaRevision = -1;
  private unsubValidation: (() => void) | null = null;
  private readonly pendingFunctions = new Map<string, WtFunctionRegistration>();
  private readonly pendingValidators = new Map<string, CustomValidatorFn>();
  private readonly pendingPlugins: WtPluginInput[] = [];
  private destroyed = false;
  private activeEngineOptions: EngineOptions | undefined;
  activeLogger: EngineOptions['logger'] | undefined;
  private readonly destroyedRawPlugins = new WeakSet<WtPlugin>();

  constructor(
    private readonly defaultEngineOptions: EngineOptions | undefined,
    private readonly signals: Pick<
      EngineSignals,
      'clearSelectors' | 'attach' | 'publishCompiledState' | 'clear' | 'complete'
    >,
  ) {
    this.activeEngineOptions = defaultEngineOptions;
    this.activeLogger = defaultEngineOptions?.logger;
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
    if (this.pendingFunctions.has(fn.name)) throw duplicateFunction(fn.name);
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
      this.signals.clearSelectors();
      this.signals.publishCompiledState(this.validation);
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
    let candidateUiSchema: Readonly<AuthoringSchema> | undefined;
    try {
      let coreSchema: WtSchema;
      if (isAuthoringSchema(schema)) {
        const result = new SchemaTransform(compileOptions).transform(schema);
        candidateUiSchema = freezeSchemaSnapshot(result.uiSchema);
        coreSchema = result.coreSchema;
        compileOptions.schemaVersion ??= result.schemaVersion;
      } else {
        coreSchema = schema;
      }
      const registry = candidateEngine.getFunctionRegistry();
      const functions = [...this.pendingFunctions.values()].filter(({ name }) => {
        if (registry.get(name) === undefined) return true;
        if (engineOptions?.registry) return false;
        throw duplicateFunction(name);
      });
      compileWithExtensions(candidateValidation, coreSchema, {
        ...compileOptions,
        functions,
        validators: [...this.pendingValidators],
        plugins: this.pendingPlugins.map((entry) =>
          typeof entry === 'function'
            ? entry
            : () => trackRawPlugin(entry, this.destroyedRawPlugins),
        ),
      });
    } catch (error) {
      candidateValidation.destroy();
      candidateEngine.destroy();
      throw error;
    }

    const prevEngine = this.engine;
    const prevValidation = this.validation;
    const prevUnsubValidation = this.unsubValidation;

    this.signals.clearSelectors();
    this.cachedSchema = null;
    this.cachedSchemaRevision = -1;
    this.uiSchema = candidateUiSchema;
    this.compiledSourceSchema = schema;
    this.activeEngineOptions = engineOptions;
    this.activeLogger = engineOptions?.logger;

    this.unsubValidation = this.signals.attach(candidateEngine, candidateValidation);

    this.engine = candidateEngine;
    this.validation = candidateValidation;

    if (prevEngine) {
      this.disposeEnginePair(prevEngine, prevValidation, prevUnsubValidation);
    }

    this.signals.publishCompiledState(candidateValidation);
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

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.uiSchema = undefined;
    this.compiledSourceSchema = undefined;
    this.cachedSchema = null;
    this.cachedSchemaRevision = -1;
    this.signals.clear();
    this.pendingFunctions.clear();
    this.pendingValidators.clear();
    this.pendingPlugins.length = 0;
    this.disposeCurrentEngine();
    this.signals.complete();
  }
}
