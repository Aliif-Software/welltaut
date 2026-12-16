import {
  ActionCommand,
  AuthoringField,
  AuthoringSchema,
  type BatchCallback,
  ChangeSet,
  CommandOrigin,
  CommandType,
  CustomValidatorFn,
  WtEngine,
  WtPluginInput,
  WtSchema,
  WtValidation,
  EngineValue,
  ExportedEngineState,
  FieldExplanation,
  FunctionArity,
  FunctionCallback,
  FunctionRegistrationOptions,
  ImportStateOptions,
  ValidationResult,
  resolveAuthoringUiField,
} from '@welltaut/core';
import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';

import { type UseWtEngineOptions } from './engine-options';
import { EngineOwner } from './engine-owner';
import { getUiSchema } from './engine-pair';
import {
  getEngineSnapshot,
  getEngineStoreSnapshot,
  getLastEngineChangeSet,
  publishEngineStoreSnapshot,
  publishIfUnpublishedChange,
  publishValidationStoreSnapshot,
  registerEngineNotifier,
  subscribeEngine,
  subscribeSchemaChanges,
} from './engine-version';

export { getEngineStoreSnapshot, subscribeEngine } from './engine-version';

export type { WtFunctionRegistration, WtPluginFactory, WtPluginInput } from '@welltaut/core';

// React 18 warns on server layout effects. Only a visible client commit owns plugins.
const useVisibleLayoutEffect: typeof useLayoutEffect =
  typeof document === 'undefined' ? () => {} : useLayoutEffect;

export type { UseWtEngineOptions } from './engine-options';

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
  batch: WtEngine['batch'];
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

/** One engine per hook. Render and SSR can read the schema before plugins acquire resources. */
export function useWtEngineLifecycle(
  initialSchema?: WtSchema | AuthoringSchema,
  options?: UseWtEngineOptions,
): UseWtEngineResult {
  const [owner] = useState(() => new EngineOwner(options));
  const [, setGeneration] = useState(0);
  owner.initializeOwnedEngine(initialSchema, options);

  const scheduleTeardown = useCallback(() => {
    owner.scheduleTeardown(() => setGeneration((generation) => generation + 1));
  }, [owner]);

  // Activity disconnects layout effects while retaining insertion effects until unmount.
  useInsertionEffect(() => {
    owner.mounted = true;
    return () => {
      owner.mounted = false;
      scheduleTeardown();
    };
  }, [owner, scheduleTeardown]);

  useVisibleLayoutEffect(() => {
    owner.activateOwnedEngine();
    owner.visible = true;
    return () => {
      owner.visible = false;
      scheduleTeardown();
    };
  }, [owner, scheduleTeardown]);

  useEffect(() => {
    owner.update(initialSchema, options, () => setGeneration((generation) => generation + 1));
  }, [owner, initialSchema, options]);

  const engine = owner.engine;
  const validation = owner.validation;

  const compile = useCallback(
    (
      schema: WtSchema | AuthoringSchema,
      compileOpts?: Omit<UseWtEngineOptions, 'engineOptions'>,
    ) => {
      owner.compile(validation, schema, compileOpts);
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
      owner.registerAndRecordFunction(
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
      owner.registerAndRecordValidator(validation, name, validate);
    },
    [owner, validation],
  );
  const registerPlugin = useCallback(
    (plugin: WtPluginInput) => {
      owner.registerAndRecordPlugin(engine, plugin);
    },
    [engine, owner],
  );
  const resolveUiField = useCallback(
    (path: string) => resolveAuthoringUiField(getUiSchema(engine), path),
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
    <Result>(fn: BatchCallback<Result>) => {
      const changeSet = engine.batch<Result>(fn);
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
        return getUiSchema(engine);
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
      const unsubSchema = subscribeSchemaChanges(validation, onStoreChange);
      const unsubState = engine.subscribe((changeSet) => {
        publishEngineStoreSnapshot(engine, changeSet, validation);
        onStoreChange();
      });
      const unsubValidation = validation.subscribeToValidations((results) => {
        publishValidationStoreSnapshot(engine, validation, results);
        onStoreChange();
      });
      const unsubCompile = engine.subscribeToCompiles(() => {
        publishEngineStoreSnapshot(engine, null, validation);
        onStoreChange();
      });
      return () => {
        unsubNotifier();
        unsubSchema();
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
      uiSchema: getUiSchema(engine),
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
      get validations() {
        return getEngineStoreSnapshot(engine).validations;
      },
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
