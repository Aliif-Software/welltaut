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
  WtSchema,
  WtValidation,
  EngineOptions,
  EngineValue,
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
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';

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

export type { WtFunctionRegistration } from '@welltaut/core';

export interface UseWtEngineOptions extends CompileOptions, SchemaTransformOptions {
  readonly engineOptions?: EngineOptions;
  readonly functions?: readonly WtFunctionRegistration[];
  readonly validators?: Readonly<Record<string, CustomValidatorFn>>;
  readonly plugins?: readonly WtPlugin[];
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
  registerPlugin: (plugin: WtPlugin) => void;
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

function registerEngineExtensions(
  target: WtEngine,
  validation: WtValidation,
  options?: UseWtEngineOptions,
): void {
  if (!options) return;
  if (options.functions) {
    for (const fn of options.functions) {
      target.registerFunction(
        fn.name,
        fn.arity,
        fn.evaluate,
        fn.pure !== undefined ? { pure: fn.pure } : undefined,
      );
    }
  }
  if (options.validators) {
    for (const [name, validate] of Object.entries(options.validators)) {
      validation.registerValidator(name, validate);
    }
  }
  if (options.plugins) {
    for (const plugin of options.plugins) {
      target.registerPlugin(plugin);
    }
  }
}

/**
 * Owns one WtEngine + WtValidation pair per hook call with StrictMode single-init semantics and
 * lazy getters, without subscribing the caller to whole-store re-renders.
 */
export function useWtEngineLifecycle(
  initialSchema?: WtSchema | AuthoringSchema,
  options?: UseWtEngineOptions,
): UseWtEngineResult {
  const [{ engine, validation }] = useState(() => {
    const createdEngine = new WtEngine(options?.engineOptions);
    const createdValidation = new WtValidation(createdEngine);
    registerEngineValidation(createdEngine, createdValidation);
    return { engine: createdEngine, validation: createdValidation };
  });

  if (!initializedEngines.has(engine)) {
    initializedEngines.add(engine);
    registerEngineExtensions(engine, validation, options);
    if (initialSchema) {
      const { engineOptions: _engineOptions, ...compileOpts } = options ?? {};
      if (isAuthoringSchema(initialSchema)) {
        const result = new SchemaTransform(compileOpts).transform(initialSchema);
        engine.compile(result.coreSchema, {
          ...compileOpts,
          schemaVersion: compileOpts.schemaVersion ?? result.schemaVersion,
        });
        uiSchemas.set(engine, freezeSchemaSnapshot(result.uiSchema));
      } else {
        engine.compile(initialSchema, options ? compileOpts : undefined);
        uiSchemas.set(engine, undefined);
      }
    }
    publishEngineStoreSnapshot(engine, null, validation);
  }

  const compile = useCallback(
    (
      schema: WtSchema | AuthoringSchema,
      compileOpts?: Omit<UseWtEngineOptions, 'engineOptions'>,
    ) => {
      registerEngineExtensions(engine, validation, compileOpts);
      if (isAuthoringSchema(schema)) {
        const result = new SchemaTransform(compileOpts).transform(schema);
        engine.compile(result.coreSchema, {
          ...compileOpts,
          schemaVersion: compileOpts?.schemaVersion ?? result.schemaVersion,
        });
        uiSchemas.set(engine, freezeSchemaSnapshot(result.uiSchema));
      } else {
        engine.compile(schema, compileOpts);
        uiSchemas.set(engine, undefined);
      }
      publishEngineStoreSnapshot(engine, null, validation);
      notifyEngineListeners(engine);
    },
    [engine, validation],
  );

  const registerFunction = useCallback(
    (
      name: string,
      arity: FunctionArity,
      evaluate: FunctionCallback,
      registrationOptions?: FunctionRegistrationOptions,
    ) => engine.registerFunction(name, arity, evaluate, registrationOptions),
    [engine],
  );
  const registerValidator = useCallback(
    (name: string, validate: CustomValidatorFn) => validation.registerValidator(name, validate),
    [validation],
  );
  const registerPlugin = useCallback((plugin: WtPlugin) => engine.registerPlugin(plugin), [engine]);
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
