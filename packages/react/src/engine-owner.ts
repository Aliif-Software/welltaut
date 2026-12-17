import {
  AuthoringSchema,
  CustomValidatorFn,
  WtEngine,
  WtFunctionRegistration,
  WtPlugin,
  WtPluginInput,
  WtProtocolError,
  WtSchema,
  WtValidation,
  ErrorCode,
} from '@welltaut/core';
import {
  attachRestoredPlugins,
  restoreOwnedState,
  type AdapterCompileOptions,
} from '@welltaut/core/adapter';

import {
  type UseWtEngineOptions,
  type OwnedCompileOptions,
  serializeSchemaSignature,
  haveEngineOptionsChanged,
  extractCompileOptions,
  haveSchemaRegistryChanged,
  haveCompileOptionsChanged,
  collectChangedPropValidators,
} from './engine-options';
import {
  compileIntoEngine,
  createEnginePair,
  createInitialPair,
  disposeEnginePair,
  restoreUiSchema,
  type PendingRegistry,
} from './engine-pair';
import { notifyEngineListeners, publishEngineStoreSnapshot } from './engine-version';
import { rebindSharedHistory } from './shared-history';

function resolvePluginInput(entry: WtPluginInput): WtPlugin {
  return typeof entry === 'function' ? entry() : entry;
}

function hasRawPluginInstance(plugins: readonly WtPluginInput[] | undefined): boolean {
  if (!plugins) return false;
  return plugins.some((entry) => typeof entry !== 'function');
}

interface RegisteredExtensions {
  readonly functions: Map<string, WtFunctionRegistration>;
  readonly validators: Map<string, CustomValidatorFn>;
  readonly plugins: WtPluginInput[];
}

function recordFunction(extensions: RegisteredExtensions, fn: WtFunctionRegistration): void {
  extensions.functions.set(fn.name, {
    name: fn.name,
    arity: { ...fn.arity },
    evaluate: fn.evaluate,
    ...(fn.pure !== undefined ? { pure: fn.pure } : {}),
  });
}

function compileExtensions(
  options?: UseWtEngineOptions,
  pendingFunctions?: readonly WtFunctionRegistration[],
): AdapterCompileOptions {
  const functions = pendingFunctions?.length
    ? [...pendingFunctions, ...(options?.functions ?? [])]
    : options?.functions;
  return {
    ...(functions ? { functions } : {}),
    ...(options?.validators ? { validators: Object.entries(options.validators) } : {}),
    ...(options?.plugins ? { plugins: options.plugins } : {}),
  };
}

function replayRegisteredExtensions(
  extensions: RegisteredExtensions,
  targetEngine: WtEngine,
  targetValidation: WtValidation,
  options?: { readonly skipExistingFunctions?: boolean },
): void {
  const registryView =
    options?.skipExistingFunctions === true ? targetEngine.getFunctionRegistry() : undefined;
  for (const fn of extensions.functions.values()) {
    if (registryView?.get(fn.name) !== undefined) continue;
    targetEngine.registerFunction(
      fn.name,
      fn.arity,
      fn.evaluate,
      fn.pure !== undefined ? { pure: fn.pure } : undefined,
    );
  }
  targetValidation.registerValidators([...extensions.validators.entries()]);
}

export class EngineOwner {
  engine: WtEngine;
  validation: WtValidation;
  mounted = false;
  visible = false;
  private initialized = false;
  private pendingRegistry?: PendingRegistry;
  private destroyed = false;
  private teardownScheduled = false;
  private pendingActivation: {
    readonly phase: 'initial' | 'restore';
    readonly plugins: readonly WtPluginInput[];
  } | null = null;
  private lastSchema: WtSchema | AuthoringSchema | undefined;
  private lastSchemaSignature: string | null = null;
  private lastObservedSchema: WtSchema | AuthoringSchema | undefined;
  private lastObservedSchemaSignature: string | null = null;
  private lastCompileOptions: OwnedCompileOptions | undefined;
  private lastOptions: UseWtEngineOptions | undefined;
  private extensions: RegisteredExtensions = {
    functions: new Map(),
    validators: new Map(),
    plugins: [],
  };

  constructor(options?: UseWtEngineOptions) {
    const pair = createInitialPair(options);
    this.engine = pair.engine;
    this.validation = pair.validation;
    if (pair.pendingRegistry) this.pendingRegistry = pair.pendingRegistry;
    this.lastOptions = options;
  }
  private assertCurrentEngine(engine: WtEngine): void {
    if (this.destroyed || engine !== this.engine) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'The React engine owner has changed.');
    }
  }

  registerAndRecordFunction(target: WtEngine, fn: WtFunctionRegistration): void {
    this.assertCurrentEngine(target);
    target.registerFunction(
      fn.name,
      fn.arity,
      fn.evaluate,
      fn.pure !== undefined ? { pure: fn.pure } : undefined,
    );
    recordFunction(this.extensions, fn);
  }

  registerAndRecordValidator(
    validation: WtValidation,
    name: string,
    validate: CustomValidatorFn,
  ): void {
    this.assertCurrentEngine(validation.engine);
    validation.registerValidator(name, validate);
    this.extensions.validators.set(name.trim(), validate);
  }

  registerAndRecordPlugin(target: WtEngine, entry: WtPluginInput): void {
    this.assertCurrentEngine(target);
    const instance = resolvePluginInput(entry);
    target.registerPlugin(instance);
    this.extensions.plugins.push(entry);
  }

  private resolveEffectiveCompileOptions(
    nextPropOptions?: UseWtEngineOptions,
  ): OwnedCompileOptions | undefined {
    if (this.lastSchema === undefined) {
      return extractCompileOptions(nextPropOptions);
    }
    const schemaVersion =
      nextPropOptions?.schemaVersion !== this.lastOptions?.schemaVersion
        ? nextPropOptions?.schemaVersion
        : this.lastCompileOptions?.schemaVersion;
    const schemaRegistry = haveSchemaRegistryChanged(
      this.lastOptions?.schemaRegistry,
      nextPropOptions?.schemaRegistry,
    )
      ? nextPropOptions?.schemaRegistry
      : this.lastCompileOptions?.schemaRegistry;
    const allowUnresolvedDependencies =
      nextPropOptions?.allowUnresolvedDependencies !== this.lastOptions?.allowUnresolvedDependencies
        ? nextPropOptions?.allowUnresolvedDependencies
        : this.lastCompileOptions?.allowUnresolvedDependencies;
    const positionBindings =
      nextPropOptions?.positionBindings !== this.lastOptions?.positionBindings
        ? nextPropOptions?.positionBindings
        : this.lastCompileOptions?.positionBindings;
    return extractCompileOptions({
      schemaVersion,
      schemaRegistry,
      allowUnresolvedDependencies,
      positionBindings,
    });
  }

  private registerPropValidators(entries: readonly (readonly [string, CustomValidatorFn])[]): void {
    this.validation.registerValidators(entries);
    for (const [name, validate] of entries) this.extensions.validators.set(name.trim(), validate);
  }

  private compileAndRecordExtensions(
    validation: WtValidation,
    schema: WtSchema | AuthoringSchema,
    options: OwnedCompileOptions | undefined,
    extensions: AdapterCompileOptions,
  ): void {
    this.assertCurrentEngine(validation.engine);
    const { functions, validators, plugins } = extensions;
    if (!functions?.length && !validators?.length && !plugins?.length) {
      compileIntoEngine(validation, schema, options);
      return;
    }
    // A synchronous compile listener can register another override. Record it on the candidate.
    const previous = this.extensions;
    const candidate: RegisteredExtensions = {
      functions: new Map(previous.functions),
      validators: new Map(previous.validators),
      plugins: [...previous.plugins, ...(plugins ?? [])],
    };
    for (const fn of functions ?? []) recordFunction(candidate, fn);
    for (const [name, validate] of validators ?? [])
      candidate.validators.set(name.trim(), validate);
    this.extensions = candidate;
    try {
      compileIntoEngine(validation, schema, options, extensions);
    } catch (error) {
      this.extensions = previous;
      throw error;
    }
  }

  initializeOwnedEngine(schema?: WtSchema | AuthoringSchema, options?: UseWtEngineOptions): void {
    if (this.initialized) return;
    const { plugins, ...extensions } = compileExtensions(options);
    const committedCompileOptions = schema ? extractCompileOptions(options) : undefined;
    if (schema) {
      this.compileAndRecordExtensions(this.validation, schema, committedCompileOptions, extensions);
    } else {
      this.registerPropValidators(extensions.validators ?? []);
    }
    this.extensions.plugins.push(...(plugins ?? []));
    // A child can register more plugins before activation. Those are already live.
    this.pendingActivation = { phase: 'initial', plugins: plugins ?? [] };
    this.initialized = true;
    const schemaSignature = serializeSchemaSignature(schema);
    this.lastSchema = schema;
    this.lastSchemaSignature = schemaSignature;
    this.lastObservedSchema = schema;
    this.lastObservedSchemaSignature = schemaSignature;
    this.lastCompileOptions = committedCompileOptions;
    this.lastOptions = options;
    publishEngineStoreSnapshot(this.engine, null, this.validation);
  }

  // A child's layout effect can compile before the owner's layout effect runs.
  private pendingInitialFunctions(): readonly WtFunctionRegistration[] | undefined {
    return this.pendingActivation?.phase === 'initial' && this.lastSchema === undefined
      ? this.lastOptions?.functions
      : undefined;
  }

  activateOwnedEngine(): void {
    if (this.pendingActivation === null) return;
    const { phase, plugins } = this.pendingActivation;
    if (phase === 'restore' && hasRawPluginInstance(plugins)) {
      throw new WtProtocolError(
        ErrorCode.InvalidCommand,
        'Cannot reuse raw WtPlugin instances after <Activity> teardown. Pass plugin factories instead.',
      );
    }
    const pendingFunctions = this.pendingInitialFunctions();
    const rollback = pendingFunctions?.length
      ? this.lastOptions?.engineOptions?.registry?.captureRegistrationRollback?.()
      : undefined;
    try {
      for (const fn of pendingFunctions ?? []) this.registerAndRecordFunction(this.engine, fn);
      attachRestoredPlugins(this.engine, plugins);
      this.pendingRegistry?.commit();
      delete this.pendingRegistry;
      this.pendingActivation = null;
    } catch (error) {
      this.pendingRegistry?.rollback();
      rollback?.();
      throw error;
    }
  }

  private restoreHiddenEngine(): void {
    const previous = this.engine;
    const saved = previous.isCompiled()
      ? {
          schema: previous.getSchema(),
          state: previous.exportState(),
          drafts: this.validation.getDrafts(),
        }
      : null;
    disposeEnginePair(previous, this.validation);
    const pair = createEnginePair(this.lastOptions?.engineOptions);
    const { engine, validation } = pair;
    try {
      replayRegisteredExtensions(this.extensions, engine, validation, {
        skipExistingFunctions: this.lastOptions?.engineOptions?.registry !== undefined,
      });
      if (saved) {
        restoreUiSchema(previous, engine);
        const { schemaVersion } = saved.state;
        engine.compile(saved.schema, {
          ...(schemaVersion === undefined ? {} : { schemaVersion }),
          allowUnresolvedDependencies: true,
          positionBindings: this.lastCompileOptions?.positionBindings ?? false,
        });
        restoreOwnedState(engine, saved.state);
        for (const [path, draft] of saved.drafts) validation.setDraft(path, draft);
      }

      publishEngineStoreSnapshot(engine, null, validation);
      rebindSharedHistory(previous, engine, 'restore');
    } catch (error) {
      disposeEnginePair(engine, validation);
      throw error;
    }
    Object.assign(this, pair);
    this.pendingActivation = { phase: 'restore', plugins: [...this.extensions.plugins] };
  }

  update(
    initialSchema: WtSchema | AuthoringSchema | undefined,
    options: UseWtEngineOptions | undefined,
    onReplace: () => void,
  ): void {
    if (this.destroyed || !this.initialized) return;
    const prevLastSchema = this.lastSchema;
    const propSchemaRefChanged =
      initialSchema !== undefined && initialSchema !== this.lastObservedSchema;
    let propSchemaChanged = false;
    let nextObservedSignature = this.lastObservedSchemaSignature;
    if (propSchemaRefChanged) {
      nextObservedSignature = serializeSchemaSignature(initialSchema);
      const sameObservedInlineSchema =
        nextObservedSignature !== null &&
        this.lastObservedSchemaSignature !== null &&
        nextObservedSignature === this.lastObservedSchemaSignature;
      propSchemaChanged = !sameObservedInlineSchema;
    }

    const engineOptsChanged = haveEngineOptionsChanged(
      this.lastOptions?.engineOptions,
      options?.engineOptions,
    );
    const compileOptsChanged = haveCompileOptionsChanged(this.lastOptions, options);
    const targetSchema = propSchemaChanged ? initialSchema : prevLastSchema;

    if (engineOptsChanged) {
      if (
        options?.engineOptions?.blackboard !== undefined &&
        options.engineOptions.blackboard === this.lastOptions?.engineOptions?.blackboard
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace engineOptions while reusing the same custom blackboard instance.',
        );
      }
      if (
        options?.engineOptions?.registry !== undefined &&
        options.engineOptions.registry === this.lastOptions?.engineOptions?.registry
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace engineOptions while reusing the same custom function registry instance.',
        );
      }
      if (hasRawPluginInstance(this.extensions.plugins)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace engineOptions while reusing raw WtPlugin instances; pass plugin factories (() => WtPlugin) instead.',
        );
      }
      const prevEngine = this.engine;
      const prevValidation = this.validation;
      const nextPair = createEnginePair(options?.engineOptions);
      const { engine: nextEngine, validation: nextValidation } = nextPair;

      const stagedValidatorInputs = collectChangedPropValidators(
        this.lastOptions?.validators,
        options?.validators,
      );
      const effectiveCompileOpts = this.resolveEffectiveCompileOptions(options);
      const registry = options?.engineOptions?.registry;
      // Core owns registration rollback when compiling a schema.
      const rollback =
        targetSchema === undefined && this.extensions.functions.size > 0
          ? registry?.captureRegistrationRollback?.()
          : undefined;

      try {
        if (targetSchema) {
          compileIntoEngine(nextValidation, targetSchema, effectiveCompileOpts, {
            functions: [...this.extensions.functions.values()].filter(
              (fn) => registry?.get(fn.name) === undefined,
            ),
            validators: [...this.extensions.validators, ...stagedValidatorInputs],
            plugins: this.extensions.plugins,
          });
        } else {
          replayRegisteredExtensions(this.extensions, nextEngine, nextValidation, {
            skipExistingFunctions: Boolean(registry),
          });
          nextValidation.registerValidators(stagedValidatorInputs);
          attachRestoredPlugins(nextEngine, this.extensions.plugins);
        }

        publishEngineStoreSnapshot(nextEngine, null, nextValidation);
      } catch (error) {
        rollback?.();
        disposeEnginePair(nextEngine, nextValidation);
        throw error;
      }

      for (const [name, validate] of stagedValidatorInputs) {
        this.extensions.validators.set(name.trim(), validate);
      }
      Object.assign(this, nextPair);
      this.lastSchema = targetSchema;
      this.lastSchemaSignature = propSchemaChanged
        ? nextObservedSignature
        : this.lastSchemaSignature;
      this.lastObservedSchema = initialSchema;
      this.lastObservedSchemaSignature = initialSchema !== undefined ? nextObservedSignature : null;
      this.lastCompileOptions = targetSchema ? effectiveCompileOpts : undefined;
      this.lastOptions = options;
      rebindSharedHistory(prevEngine, nextEngine, 'replace');
      disposeEnginePair(prevEngine, prevValidation);
      onReplace();
      return;
    }

    this.engine.updateRuntimeCallbacks(options?.engineOptions);
    const changedValidators = collectChangedPropValidators(
      this.lastOptions?.validators,
      options?.validators,
    );

    if (propSchemaChanged || (compileOptsChanged && targetSchema)) {
      const activeEngine = this.engine;
      const activeValidation = this.validation;
      if (targetSchema) {
        const effectiveCompileOpts = this.resolveEffectiveCompileOptions(options);
        this.compileAndRecordExtensions(activeValidation, targetSchema, effectiveCompileOpts, {
          validators: changedValidators,
        });
        this.lastSchema = targetSchema;
        this.lastSchemaSignature = propSchemaChanged
          ? nextObservedSignature
          : this.lastSchemaSignature;
        this.lastObservedSchema = initialSchema;
        this.lastObservedSchemaSignature =
          initialSchema !== undefined ? nextObservedSignature : null;
        this.lastCompileOptions = effectiveCompileOpts;
        this.lastOptions = options;
        publishEngineStoreSnapshot(activeEngine, null, activeValidation);
        notifyEngineListeners(activeEngine);
      }
      return;
    }

    if (propSchemaRefChanged) {
      this.lastObservedSchema = initialSchema;
    } else if (initialSchema === undefined && this.lastObservedSchema !== undefined) {
      this.lastObservedSchema = undefined;
      this.lastObservedSchemaSignature = null;
    }

    this.registerPropValidators(changedValidators);

    if (options !== this.lastOptions) {
      this.lastOptions = options;
    }
  }

  compile(
    validation: WtValidation,
    schema: WtSchema | AuthoringSchema,
    compileOpts?: Omit<UseWtEngineOptions, 'engineOptions'>,
  ): void {
    const engine = validation.engine;
    const normalizedCompileOpts = extractCompileOptions(compileOpts);
    this.compileAndRecordExtensions(
      validation,
      schema,
      normalizedCompileOpts,
      compileExtensions(compileOpts, this.pendingInitialFunctions()),
    );
    this.lastSchema = schema;
    this.lastSchemaSignature = serializeSchemaSignature(schema);
    this.lastCompileOptions = normalizedCompileOpts;
    publishEngineStoreSnapshot(engine, null, validation);
    notifyEngineListeners(engine);
  }

  scheduleTeardown(onRestore: () => void): void {
    if (this.teardownScheduled) return;
    this.teardownScheduled = true;
    queueMicrotask(() => {
      this.teardownScheduled = false;
      if (this.visible || this.destroyed) return;
      if (this.mounted) {
        // Even a cached Activity child needs a fresh render before layout effects reconnect.
        this.restoreHiddenEngine();
        onRestore();
      } else {
        this.destroyed = true;
        this.pendingRegistry?.rollback();
        disposeEnginePair(this.engine, this.validation);
      }
    });
  }
}
