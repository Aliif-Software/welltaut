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
  WtPluginInput,
  WtProtocolError,
  WtSchema,
  WtValidation,
  EngineOptions,
  EngineValue,
  ErrorCode,
  ExportedEngineState,
  FieldExplanation,
  FunctionArity,
  FunctionCallback,
  FunctionRegistrationOptions,
  ImportStateOptions,
  SchemaTransform,
  SchemaTransformOptions,
  ValidationResult,
  freezeSchemaSnapshot,
  isAuthoringSchema,
  resolveAuthoringUiField,
} from '@welltaut/core';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';

import {
  getEngineSnapshot,
  getEngineStoreSnapshot,
  getLastEngineChangeSet,
  notifyEngineListeners,
  publishEngineStoreSnapshot,
  publishIfUnpublishedChange,
  publishValidationStoreSnapshot,
  registerEngineNotifier,
  registerEngineValidation,
  subscribeEngine,
} from './engine-version';

export { getEngineStoreSnapshot, subscribeEngine } from './engine-version';

export type { WtFunctionRegistration, WtPluginFactory, WtPluginInput } from '@welltaut/core';

export interface UseWtEngineOptions extends CompileOptions, SchemaTransformOptions {
  readonly engineOptions?: EngineOptions;
  readonly functions?: readonly WtFunctionRegistration[];
  readonly validators?: Readonly<Record<string, CustomValidatorFn>>;
  readonly plugins?: readonly WtPluginInput[];
}

export interface UseWtEngineResult {
  readonly compiled: boolean;
  readonly schemaVersion: string | undefined;
  readonly uiSchema: Readonly<AuthoringSchema> | undefined;
  resolveUiField: (path: string) => Readonly<AuthoringField> | undefined;
  compile: (
    schema: WtSchema | AuthoringSchema,
    options?: Omit<UseWtEngineOptions, 'engineOptions'>,
  ) => void;
  registerFunction: (
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ) => void;
  registerValidator: (name: string, validate: CustomValidatorFn) => void;
  registerPlugin: (plugin: WtPluginInput) => void;
  dispatch: (command: ActionCommand) => ChangeSet;
  setValue: (path: string, value: EngineValue) => void;
  batch: (fn: (dispatch: (cmd: ActionCommand) => void) => void) => ChangeSet;
  getValue: (path: string) => EngineValue | undefined;
  readonly snapshot: Readonly<Record<string, unknown>>;
  readonly changeSet: ChangeSet | null;
  readonly visibility: Readonly<Record<string, boolean>>;
  readonly validations: readonly ValidationResult[];
  explain: (path: string) => FieldExplanation;
  exportState: () => ExportedEngineState;
  importState: (state: ExportedEngineState, options?: ImportStateOptions) => ChangeSet;
  appendItem: (path: string, overrides?: Record<string, EngineValue>) => ChangeSet;
  removeItem: (path: string, index: number) => ChangeSet;
  engine: WtEngine;
  validation: WtValidation;
}

const uiSchemas = new WeakMap<WtEngine, Readonly<AuthoringSchema> | undefined>();
const initializedEngines = new WeakSet<WtEngine>();
const registeredExtensionEngines = new WeakSet<WtEngine>();
const cachedSnapshots = new WeakMap<
  WtEngine,
  { readonly version: number; readonly value: Readonly<Record<string, unknown>> }
>();
const cachedVisibilities = new WeakMap<
  WtEngine,
  { readonly version: number; readonly value: Readonly<Record<string, boolean>> }
>();

const EMPTY_SNAPSHOT: Readonly<Record<string, unknown>> = Object.freeze({});
const EMPTY_VISIBILITY: Readonly<Record<string, boolean>> = Object.freeze({});

function getCachedEngineSnapshot(
  engine: WtEngine,
  version: number,
): Readonly<Record<string, unknown>> {
  if (!engine.isCompiled()) return EMPTY_SNAPSHOT;
  const cached = cachedSnapshots.get(engine);
  if (cached && cached.version === version) {
    return cached.value;
  }
  const value = engine.getBlackboard().snapshot() as Readonly<Record<string, unknown>>;
  cachedSnapshots.set(engine, { version, value });
  return value;
}

function getCachedEngineVisibility(
  engine: WtEngine,
  version: number,
): Readonly<Record<string, boolean>> {
  if (!engine.isCompiled()) return EMPTY_VISIBILITY;
  const cached = cachedVisibilities.get(engine);
  if (cached && cached.version === version) {
    return cached.value;
  }
  const value = Object.freeze(engine.evaluateVisibility());
  cachedVisibilities.set(engine, { version, value });
  return value;
}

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

interface OwnedEngineState {
  engine: WtEngine;
  validation: WtValidation;
  mountedCount: number;
  destroyed: boolean;
  teardownScheduled: boolean;
  lastSchema: WtSchema | AuthoringSchema | undefined;
  lastSchemaSignature: string | null;
  lastOptions: UseWtEngineOptions | undefined;
  savedExport: ExportedEngineState | null;
  lifecycleTick: number;
  readonly lifecycleListeners: Set<() => void>;
  readonly extensions: RegisteredExtensions;
}

function registerAndRecordFunction(
  owner: OwnedEngineState,
  target: WtEngine,
  fn: WtFunctionRegistration,
): void {
  target.registerFunction(
    fn.name,
    fn.arity,
    fn.evaluate,
    fn.pure !== undefined ? { pure: fn.pure } : undefined,
  );
  const normalized: WtFunctionRegistration =
    fn.pure !== undefined
      ? { name: fn.name, arity: { ...fn.arity }, evaluate: fn.evaluate, pure: fn.pure }
      : { name: fn.name, arity: { ...fn.arity }, evaluate: fn.evaluate };
  owner.extensions.functions.set(fn.name, normalized);
}

function registerAndRecordValidator(
  owner: OwnedEngineState,
  validation: WtValidation,
  name: string,
  validate: CustomValidatorFn,
): void {
  validation.registerValidator(name, validate);
  owner.extensions.validators.set(name.trim(), validate);
}

function registerAndRecordPlugin(
  owner: OwnedEngineState,
  target: WtEngine,
  entry: WtPluginInput,
): void {
  const instance = resolvePluginInput(entry);
  target.registerPlugin(instance);
  owner.extensions.plugins.push(entry);
}

function registerAndRecordOptionsExtensions(
  owner: OwnedEngineState,
  target: WtEngine,
  validation: WtValidation,
  options?: UseWtEngineOptions,
): void {
  if (!options) return;
  if (options.functions) {
    for (const fn of options.functions) {
      registerAndRecordFunction(owner, target, fn);
    }
  }
  if (options.validators) {
    for (const [name, validate] of Object.entries(options.validators)) {
      registerAndRecordValidator(owner, validation, name, validate);
    }
  }
  if (options.plugins) {
    for (const entry of options.plugins) {
      registerAndRecordPlugin(owner, target, entry);
    }
  }
}

function replayRegisteredExtensions(
  extensions: RegisteredExtensions,
  targetEngine: WtEngine,
  targetValidation: WtValidation,
): void {
  for (const fn of extensions.functions.values()) {
    targetEngine.registerFunction(
      fn.name,
      fn.arity,
      fn.evaluate,
      fn.pure !== undefined ? { pure: fn.pure } : undefined,
    );
  }
  for (const [name, validate] of extensions.validators.entries()) {
    targetValidation.registerValidator(name, validate);
  }
  for (const entry of extensions.plugins) {
    targetEngine.registerPlugin(resolvePluginInput(entry));
  }
}

function serializeSchemaSignature(schema: WtSchema | AuthoringSchema | undefined): string | null {
  if (schema === undefined) return null;
  try {
    return JSON.stringify(schema);
  } catch {
    return null;
  }
}

function shallowRecordEqualIgnoringFunctions(
  left: Readonly<Record<string, unknown>> | undefined,
  right: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) {
    const present = left ?? right;
    return present === undefined || Object.keys(present).every((k) => present[k] === undefined);
  }
  for (const key of Object.keys(left)) {
    const lv = left[key];
    const rv = right[key];
    if (typeof lv === 'function' && typeof rv === 'function') continue;
    if (!Object.is(lv, rv)) return false;
  }
  for (const key of Object.keys(right)) {
    if (!Object.hasOwn(left, key) && right[key] !== undefined) return false;
  }
  return true;
}

function haveEngineOptionsChanged(
  prev: EngineOptions | undefined,
  next: EngineOptions | undefined,
): boolean {
  if (prev === next) return false;
  if (!prev || !next) {
    const present = (prev ?? next) as Readonly<Record<string, unknown>> | undefined;
    return present !== undefined && Object.keys(present).some((k) => present[k] !== undefined);
  }
  const { logger: prevLogger, ...prevRest } = prev;
  const { logger: nextLogger, ...nextRest } = next;
  if (
    !shallowRecordEqualIgnoringFunctions(
      prevRest as Readonly<Record<string, unknown>>,
      nextRest as Readonly<Record<string, unknown>>,
    )
  ) {
    return true;
  }
  return !shallowRecordEqualIgnoringFunctions(
    prevLogger as Readonly<Record<string, unknown>> | undefined,
    nextLogger as Readonly<Record<string, unknown>> | undefined,
  );
}

function haveCompileOptionsChanged(
  prev: UseWtEngineOptions | undefined,
  next: UseWtEngineOptions | undefined,
): boolean {
  if (prev === next) return false;
  if (prev?.schemaVersion !== next?.schemaVersion) return true;
  if (prev?.schemaRegistry !== next?.schemaRegistry) {
    const prevReg = serializeSchemaSignature(
      prev?.schemaRegistry as unknown as WtSchema | undefined,
    );
    const nextReg = serializeSchemaSignature(
      next?.schemaRegistry as unknown as WtSchema | undefined,
    );
    if (prevReg === null || nextReg === null || prevReg !== nextReg) return true;
  }
  if (
    !shallowRecordEqualIgnoringFunctions(
      prev?.validators as Readonly<Record<string, unknown>> | undefined,
      next?.validators as Readonly<Record<string, unknown>> | undefined,
    )
  ) {
    return true;
  }
  return false;
}

function compileIntoEngine(
  engine: WtEngine,
  schema: WtSchema | AuthoringSchema,
  compileOpts?: Omit<UseWtEngineOptions, 'engineOptions'>,
): void {
  const prevUiSchema = uiSchemas.get(engine);
  if (isAuthoringSchema(schema)) {
    const result = new SchemaTransform(compileOpts).transform(schema);
    // Store uiSchema BEFORE engine.compile() so synchronous subscribeToCompiles listeners read it.
    uiSchemas.set(engine, freezeSchemaSnapshot(result.uiSchema));
    try {
      engine.compile(result.coreSchema, {
        ...compileOpts,
        schemaVersion: compileOpts?.schemaVersion ?? result.schemaVersion,
      });
    } catch (error) {
      uiSchemas.set(engine, prevUiSchema);
      throw error;
    }
  } else {
    uiSchemas.set(engine, undefined);
    try {
      engine.compile(schema, compileOpts);
    } catch (error) {
      uiSchemas.set(engine, prevUiSchema);
      throw error;
    }
  }
}

function initializeOwnedEngine(
  owner: OwnedEngineState,
  schema?: WtSchema | AuthoringSchema,
  options?: UseWtEngineOptions,
): void {
  if (!registeredExtensionEngines.has(owner.engine)) {
    registerAndRecordOptionsExtensions(owner, owner.engine, owner.validation, options);
    registeredExtensionEngines.add(owner.engine);
  }
  if (schema) {
    const { engineOptions: _engineOptions, ...compileOpts } = options ?? {};
    compileIntoEngine(owner.engine, schema, options ? compileOpts : undefined);
  }
  initializedEngines.add(owner.engine);
  owner.lastSchema = schema;
  owner.lastSchemaSignature = serializeSchemaSignature(schema);
  owner.lastOptions = options;
  publishEngineStoreSnapshot(owner.engine, null, owner.validation);
}

/**
 * Owns one WtEngine + WtValidation pair per hook call with StrictMode single-init semantics,
 * synchronous first-render/SSR initialization, commit-phase `useEffect` synchronization for
 * subsequent `schema` / `options` / `engineOptions` updates and superseded-engine disposal,
 * deferred teardown on real unmount (`useSyncExternalStore`, safe across `<StrictMode>` and React
 * 19 `<Activity>`), and lazy getters without subscribing to whole-store re-renders.
 */
export function useWtEngineLifecycle(
  initialSchema?: WtSchema | AuthoringSchema,
  options?: UseWtEngineOptions,
): UseWtEngineResult {
  const [owner] = useState<OwnedEngineState>(() => {
    const createdEngine = new WtEngine(options?.engineOptions);
    const createdValidation = new WtValidation(createdEngine);
    registerEngineValidation(createdEngine, createdValidation);
    return {
      engine: createdEngine,
      validation: createdValidation,
      mountedCount: 0,
      destroyed: false,
      teardownScheduled: false,
      lastSchema: initialSchema,
      lastSchemaSignature: serializeSchemaSignature(initialSchema),
      lastOptions: options,
      savedExport: null,
      lifecycleTick: 0,
      lifecycleListeners: new Set(),
      extensions: {
        functions: new Map(),
        validators: new Map(),
        plugins: [],
      },
    };
  });

  const subscribeLifecycle = useCallback(
    (onStoreChange: () => void) => {
      owner.lifecycleListeners.add(onStoreChange);
      owner.mountedCount += 1;
      if (owner.destroyed) {
        // React 19 <Activity mode="hidden"> revealed after microtask teardown: restore cleanly.
        const freshEngine = new WtEngine(owner.lastOptions?.engineOptions);
        const freshValidation = new WtValidation(freshEngine);
        registerEngineValidation(freshEngine, freshValidation);
        try {
          replayRegisteredExtensions(owner.extensions, freshEngine, freshValidation);
          registeredExtensionEngines.add(freshEngine);
          if (owner.lastSchema) {
            const { engineOptions: _engineOptions, ...compileOpts } = owner.lastOptions ?? {};
            compileIntoEngine(
              freshEngine,
              owner.lastSchema,
              owner.lastOptions ? compileOpts : undefined,
            );
          }
          initializedEngines.add(freshEngine);
          if (owner.savedExport && freshEngine.isCompiled()) {
            freshEngine.importState(owner.savedExport, { allowSchemaVersionMismatch: true });
          }
          publishEngineStoreSnapshot(freshEngine, null, freshValidation);
        } catch (error) {
          freshValidation.destroy();
          freshEngine.destroy();
          throw error;
        }
        owner.engine = freshEngine;
        owner.validation = freshValidation;
        owner.destroyed = false;
        owner.savedExport = null;
        owner.lifecycleTick += 1;
        onStoreChange();
      }
      return () => {
        owner.lifecycleListeners.delete(onStoreChange);
        owner.mountedCount = Math.max(0, owner.mountedCount - 1);
        if (owner.mountedCount === 0 && !owner.teardownScheduled) {
          owner.teardownScheduled = true;
          queueMicrotask(() => {
            owner.teardownScheduled = false;
            if (owner.mountedCount > 0 || owner.destroyed) return;
            owner.savedExport = owner.engine.isCompiled() ? owner.engine.exportState() : null;
            owner.destroyed = true;
            owner.validation.destroy();
            owner.engine.destroy();
          });
        }
      };
    },
    [owner],
  );
  const getLifecycleTick = useCallback(() => owner.lifecycleTick, [owner]);
  useSyncExternalStore(subscribeLifecycle, getLifecycleTick, getLifecycleTick);

  if (!initializedEngines.has(owner.engine)) {
    initializeOwnedEngine(owner, initialSchema, options);
  }

  useEffect(() => {
    if (owner.destroyed || !initializedEngines.has(owner.engine)) return;
    const prevLastSchema = owner.lastSchema;
    const schemaRefChanged = initialSchema !== undefined && initialSchema !== prevLastSchema;
    let schemaChanged = false;
    let nextSignature = owner.lastSchemaSignature;
    if (schemaRefChanged) {
      nextSignature = serializeSchemaSignature(initialSchema);
      const sameInlineSchema =
        nextSignature !== null &&
        owner.lastSchemaSignature !== null &&
        nextSignature === owner.lastSchemaSignature;
      schemaChanged = !sameInlineSchema;
    }

    const engineOptsChanged = haveEngineOptionsChanged(
      owner.lastOptions?.engineOptions,
      options?.engineOptions,
    );
    const compileOptsChanged = haveCompileOptionsChanged(owner.lastOptions, options);

    if (engineOptsChanged) {
      if (hasRawPluginInstance(owner.extensions.plugins)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace engineOptions while reusing raw WtPlugin instances; pass plugin factories (() => WtPlugin) instead.',
        );
      }
      const prevEngine = owner.engine;
      const prevValidation = owner.validation;
      const nextEngine = new WtEngine(options?.engineOptions);
      const nextValidation = new WtValidation(nextEngine);
      registerEngineValidation(nextEngine, nextValidation);

      const stagedValidatorInputs: Array<readonly [string, CustomValidatorFn]> = [];
      if (options?.validators) {
        for (const [name, validate] of Object.entries(options.validators)) {
          if (owner.lastOptions?.validators?.[name] !== validate) {
            stagedValidatorInputs.push([name, validate]);
          }
        }
      }
      const appliedValidatorEntries: Array<readonly [string, CustomValidatorFn]> = [];
      const targetSchema = initialSchema ?? prevLastSchema;

      try {
        replayRegisteredExtensions(owner.extensions, nextEngine, nextValidation);
        for (const [name, validate] of stagedValidatorInputs) {
          nextValidation.registerValidator(name, validate);
          appliedValidatorEntries.push([name.trim(), validate]);
        }
        registeredExtensionEngines.add(nextEngine);
        if (targetSchema) {
          const { engineOptions: _engineOptions, ...compileOpts } = options ?? {};
          compileIntoEngine(nextEngine, targetSchema, options ? compileOpts : undefined);
        }
        initializedEngines.add(nextEngine);
        publishEngineStoreSnapshot(nextEngine, null, nextValidation);
      } catch (error) {
        nextValidation.destroy();
        nextEngine.destroy();
        throw error;
      }

      for (const [normalizedName, validate] of appliedValidatorEntries) {
        owner.extensions.validators.set(normalizedName, validate);
      }
      owner.engine = nextEngine;
      owner.validation = nextValidation;
      owner.lastSchema = targetSchema;
      owner.lastSchemaSignature = serializeSchemaSignature(targetSchema);
      owner.lastOptions = options;
      prevValidation.destroy();
      prevEngine.destroy();
      owner.lifecycleTick += 1;
      for (const listener of Array.from(owner.lifecycleListeners)) {
        listener();
      }
      return;
    }

    if (schemaRefChanged) {
      owner.lastSchema = initialSchema;
    }

    if (schemaChanged || (compileOptsChanged && (initialSchema ?? owner.lastSchema))) {
      const targetSchema = initialSchema ?? owner.lastSchema;
      const activeEngine = owner.engine;
      const activeValidation = owner.validation;
      if (targetSchema) {
        if (options?.validators) {
          for (const [name, validate] of Object.entries(options.validators)) {
            if (owner.lastOptions?.validators?.[name] !== validate) {
              registerAndRecordValidator(owner, activeValidation, name, validate);
            }
          }
        }
        const { engineOptions: _engineOptions, ...compileOpts } = options ?? {};
        compileIntoEngine(activeEngine, targetSchema, options ? compileOpts : undefined);
        owner.lastSchemaSignature = nextSignature;
        owner.lastOptions = options;
        publishEngineStoreSnapshot(activeEngine, null, activeValidation);
        notifyEngineListeners(activeEngine);
      }
      return;
    }

    if (options !== owner.lastOptions) {
      owner.lastOptions = options;
    }
  }, [owner, initialSchema, options]);

  const engine = owner.engine;
  const validation = owner.validation;

  const compile = useCallback(
    (
      schema: WtSchema | AuthoringSchema,
      compileOpts?: Omit<UseWtEngineOptions, 'engineOptions'>,
    ) => {
      registerAndRecordOptionsExtensions(owner, engine, validation, compileOpts);
      compileIntoEngine(engine, schema, compileOpts);
      owner.lastSchema = schema;
      owner.lastSchemaSignature = serializeSchemaSignature(schema);
      publishEngineStoreSnapshot(engine, null, validation);
      notifyEngineListeners(engine);
    },
    [engine, owner, validation],
  );

  const registerFunction = useCallback(
    (
      name: string,
      arity: FunctionArity,
      evaluate: FunctionCallback,
      registrationOptions?: FunctionRegistrationOptions,
    ) => {
      registerAndRecordFunction(
        owner,
        engine,
        registrationOptions?.pure !== undefined
          ? { name, arity, evaluate, pure: registrationOptions.pure }
          : { name, arity, evaluate },
      );
    },
    [engine, owner],
  );
  const registerValidator = useCallback(
    (name: string, validate: CustomValidatorFn) => {
      registerAndRecordValidator(owner, validation, name, validate);
    },
    [owner, validation],
  );
  const registerPlugin = useCallback(
    (plugin: WtPluginInput) => {
      registerAndRecordPlugin(owner, engine, plugin);
    },
    [engine, owner],
  );
  const resolveUiField = useCallback(
    (path: string) => resolveAuthoringUiField(uiSchemas.get(engine), path),
    [engine],
  );
  const dispatch = useCallback(
    (command: ActionCommand) => {
      const changeSet = engine.dispatch(command);
      publishIfUnpublishedChange(engine, changeSet);
      return changeSet;
    },
    [engine],
  );
  const setValue = useCallback(
    (path: string, value: EngineValue) => {
      const changeSet = engine.dispatch({
        type: CommandType.SetValue,
        path,
        payload: value,
        origin: CommandOrigin.User,
      });
      publishIfUnpublishedChange(engine, changeSet);
    },
    [engine],
  );
  const batch = useCallback(
    (fn: (dispatch: (cmd: ActionCommand) => void) => void) => {
      const changeSet = engine.batch(fn);
      publishIfUnpublishedChange(engine, changeSet);
      return changeSet;
    },
    [engine],
  );
  const appendItem = useCallback(
    (path: string, overrides?: Record<string, EngineValue>) => {
      const changeSet = engine.appendItem(path, overrides);
      publishIfUnpublishedChange(engine, changeSet);
      return changeSet;
    },
    [engine],
  );
  const removeItem = useCallback(
    (path: string, index: number) => {
      const changeSet = engine.removeItem(path, index);
      publishIfUnpublishedChange(engine, changeSet);
      return changeSet;
    },
    [engine],
  );
  const importState = useCallback(
    (state: ExportedEngineState, importOptions?: ImportStateOptions) => {
      const changeSet = engine.importState(state, importOptions);
      publishIfUnpublishedChange(engine, changeSet);
      return changeSet;
    },
    [engine],
  );
  const getValue = useCallback(
    (path: string): EngineValue | undefined => {
      const node = engine.getBlackboard().get(path);
      return node?.kind === 'value' ? node.value : undefined;
    },
    [engine],
  );
  const explain = useCallback((path: string) => engine.explain(path), [engine]);
  const exportState = useCallback(() => engine.exportState(), [engine]);

  return useMemo<UseWtEngineResult>(
    () => ({
      get compiled() {
        return engine.isCompiled();
      },
      get schemaVersion() {
        return engine.getSchemaVersion();
      },
      get uiSchema() {
        return uiSchemas.get(engine);
      },
      resolveUiField,
      compile,
      registerFunction,
      registerValidator,
      registerPlugin,
      dispatch,
      setValue,
      batch,
      getValue,
      get snapshot() {
        return getCachedEngineSnapshot(engine, getEngineSnapshot(engine));
      },
      get changeSet() {
        return getLastEngineChangeSet(engine);
      },
      get visibility() {
        return getCachedEngineVisibility(engine, getEngineSnapshot(engine));
      },
      get validations() {
        return Object.freeze(validation.getValidationResults());
      },
      explain,
      exportState,
      importState,
      appendItem,
      removeItem,
      engine,
      validation,
    }),
    [
      appendItem,
      batch,
      compile,
      dispatch,
      engine,
      explain,
      exportState,
      getValue,
      importState,
      registerFunction,
      registerPlugin,
      registerValidator,
      removeItem,
      resolveUiField,
      setValue,
      validation,
    ],
  );
}

/**
 * Subscribes a React component to whole-store engine updates (`useSyncExternalStore`) while keeping
 * `snapshot` and `visibility` lazy and cached per store version.
 */
export function useWtEngineSubscription(lifecycle: UseWtEngineResult): UseWtEngineResult {
  const { engine, validation } = lifecycle;
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      const unsubNotifier = registerEngineNotifier(engine, onStoreChange);
      const unsubState = engine.subscribe((changeSet) => {
        publishEngineStoreSnapshot(engine, changeSet, validation);
        onStoreChange();
      });
      const unsubValidation = validation.subscribeToValidations(() => {
        publishValidationStoreSnapshot(engine, validation);
        onStoreChange();
      });
      const unsubCompile = engine.subscribeToCompiles(() => {
        publishEngineStoreSnapshot(engine, null, validation);
        onStoreChange();
      });
      return () => {
        unsubNotifier();
        unsubState();
        unsubValidation();
        unsubCompile();
      };
    },
    [engine, validation],
  );
  const getSnapshot = useCallback(() => getEngineStoreSnapshot(engine), [engine]);
  const storeSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return useMemo<UseWtEngineResult>(
    () => ({
      compiled: engine.isCompiled(),
      schemaVersion: engine.getSchemaVersion(),
      uiSchema: uiSchemas.get(engine),
      resolveUiField: lifecycle.resolveUiField,
      compile: lifecycle.compile,
      registerFunction: lifecycle.registerFunction,
      registerValidator: lifecycle.registerValidator,
      registerPlugin: lifecycle.registerPlugin,
      dispatch: lifecycle.dispatch,
      setValue: lifecycle.setValue,
      batch: lifecycle.batch,
      getValue: lifecycle.getValue,
      get snapshot() {
        return getCachedEngineSnapshot(engine, storeSnapshot.version);
      },
      changeSet: storeSnapshot.changeSet,
      get visibility() {
        return getCachedEngineVisibility(engine, storeSnapshot.version);
      },
      validations: storeSnapshot.validations,
      explain: lifecycle.explain,
      exportState: lifecycle.exportState,
      importState: lifecycle.importState,
      appendItem: lifecycle.appendItem,
      removeItem: lifecycle.removeItem,
      engine,
      validation,
    }),
    [engine, lifecycle, storeSnapshot, validation],
  );
}

/**
 * Thin React hook around WtEngine and WtValidation. One engine per hook call, no render-time ref
 * writes.
 */
export function useWtEngine(
  initialSchema?: WtSchema | AuthoringSchema,
  options?: UseWtEngineOptions,
): UseWtEngineResult {
  const lifecycle = useWtEngineLifecycle(initialSchema, options);
  return useWtEngineSubscription(lifecycle);
}

export function useEngineVersion(engine: WtEngine): number {
  const subscribe = useCallback(
    (onStoreChange: () => void) => subscribeEngine(engine, onStoreChange),
    [engine],
  );
  const getSnapshot = useCallback(() => getEngineSnapshot(engine), [engine]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
