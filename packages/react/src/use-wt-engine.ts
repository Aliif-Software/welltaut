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
import {
  attachRestoredPlugins,
  compileWithExtensions,
  restoreOwnedState,
  type AdapterCompileOptions,
} from '@welltaut/core/adapter';
import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';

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
  subscribeSchemaChanges,
} from './engine-version';
import { rebindSharedHistory } from './shared-history';

export { getEngineStoreSnapshot, subscribeEngine } from './engine-version';

export type { WtFunctionRegistration, WtPluginFactory, WtPluginInput } from '@welltaut/core';

// React 18 warns on server layout effects. Only a visible client commit owns plugins.
const useVisibleLayoutEffect: typeof useLayoutEffect =
  typeof document === 'undefined' ? () => {} : useLayoutEffect;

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

type OwnedCompileOptions = CompileOptions & SchemaTransformOptions;

interface NullableCompileOptionsInput {
  readonly schemaVersion?: string | undefined;
  readonly schemaRegistry?: Record<string, AuthoringSchema> | undefined;
  readonly allowUnresolvedDependencies?: boolean | undefined;
}

interface RegisteredExtensions {
  readonly functions: Map<string, WtFunctionRegistration>;
  readonly validators: Map<string, CustomValidatorFn>;
  readonly plugins: WtPluginInput[];
}

interface OwnedEnginePair {
  engine: WtEngine;
  validation: WtValidation;
}

interface OwnedEngineState extends OwnedEnginePair {
  pendingRegistry?: { commit(): void; rollback(): void };
  mounted: boolean;
  visible: boolean;
  pendingActivation: {
    readonly phase: 'initial' | 'restore';
    readonly plugins: readonly WtPluginInput[];
  } | null;
  destroyed: boolean;
  teardownScheduled: boolean;
  lastSchema: WtSchema | AuthoringSchema | undefined;
  lastSchemaSignature: string | null;
  lastObservedSchema: WtSchema | AuthoringSchema | undefined;
  lastObservedSchemaSignature: string | null;
  lastCompileOptions: OwnedCompileOptions | undefined;
  lastOptions: UseWtEngineOptions | undefined;
  extensions: RegisteredExtensions;
}

function assertCurrentEngine(owner: OwnedEngineState, engine: WtEngine): void {
  if (owner.destroyed || engine !== owner.engine) {
    throw new WtProtocolError(ErrorCode.InvalidCommand, 'The React engine owner has changed.');
  }
}

function registerAndRecordFunction(
  owner: OwnedEngineState,
  target: WtEngine,
  fn: WtFunctionRegistration,
): void {
  assertCurrentEngine(owner, target);
  target.registerFunction(
    fn.name,
    fn.arity,
    fn.evaluate,
    fn.pure !== undefined ? { pure: fn.pure } : undefined,
  );
  recordFunction(owner.extensions, fn);
}

function recordFunction(extensions: RegisteredExtensions, fn: WtFunctionRegistration): void {
  extensions.functions.set(fn.name, {
    name: fn.name,
    arity: { ...fn.arity },
    evaluate: fn.evaluate,
    ...(fn.pure !== undefined ? { pure: fn.pure } : {}),
  });
}

function registerAndRecordValidator(
  owner: OwnedEngineState,
  validation: WtValidation,
  name: string,
  validate: CustomValidatorFn,
): void {
  assertCurrentEngine(owner, validation.engine);
  validation.registerValidator(name, validate);
  owner.extensions.validators.set(name.trim(), validate);
}

function registerAndRecordPlugin(
  owner: OwnedEngineState,
  target: WtEngine,
  entry: WtPluginInput,
): void {
  assertCurrentEngine(owner, target);
  const instance = resolvePluginInput(entry);
  target.registerPlugin(instance);
  owner.extensions.plugins.push(entry);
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
    return (
      present !== undefined &&
      Object.keys(present).some(
        (key) =>
          key !== 'clock' &&
          key !== 'idGenerator' &&
          key !== 'onTrace' &&
          present[key] !== undefined,
      )
    );
  }
  const {
    clock: _prevClock,
    idGenerator: _prevIdGenerator,
    onTrace: _prevOnTrace,
    logger: prevLogger,
    decimal: prevDecimal,
    ...prevRest
  } = prev;
  const {
    clock: _nextClock,
    idGenerator: _nextIdGenerator,
    onTrace: _nextOnTrace,
    logger: nextLogger,
    decimal: nextDecimal,
    ...nextRest
  } = next;
  if (
    !shallowRecordEqualIgnoringFunctions(
      prevRest as Readonly<Record<string, unknown>>,
      nextRest as Readonly<Record<string, unknown>>,
    )
  ) {
    return true;
  }
  return (
    !shallowRecordEqualIgnoringFunctions(
      prevLogger as Readonly<Record<string, unknown>> | undefined,
      nextLogger as Readonly<Record<string, unknown>> | undefined,
    ) ||
    !shallowRecordEqualIgnoringFunctions(
      prevDecimal as Readonly<Record<string, unknown>> | undefined,
      nextDecimal as Readonly<Record<string, unknown>> | undefined,
    )
  );
}

function extractCompileOptions(
  options?: NullableCompileOptionsInput,
): OwnedCompileOptions | undefined {
  if (!options) return undefined;
  const { schemaVersion, schemaRegistry, allowUnresolvedDependencies } = options;
  if (
    schemaVersion === undefined &&
    schemaRegistry === undefined &&
    allowUnresolvedDependencies === undefined
  ) {
    return undefined;
  }
  return {
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    ...(schemaRegistry !== undefined ? { schemaRegistry } : {}),
    ...(allowUnresolvedDependencies !== undefined ? { allowUnresolvedDependencies } : {}),
  };
}

function haveSchemaRegistryChanged(
  prev: Record<string, AuthoringSchema> | undefined,
  next: Record<string, AuthoringSchema> | undefined,
): boolean {
  if (prev === next) return false;
  const prevReg = serializeSchemaSignature(prev as unknown as WtSchema | undefined);
  const nextReg = serializeSchemaSignature(next as unknown as WtSchema | undefined);
  return prevReg === null || nextReg === null || prevReg !== nextReg;
}

function haveCompileOptionsChanged(
  prev: UseWtEngineOptions | undefined,
  next: UseWtEngineOptions | undefined,
): boolean {
  if (prev === next) return false;
  if (prev?.schemaVersion !== next?.schemaVersion) return true;
  if (prev?.allowUnresolvedDependencies !== next?.allowUnresolvedDependencies) return true;
  return haveSchemaRegistryChanged(prev?.schemaRegistry, next?.schemaRegistry);
}

function resolveEffectiveCompileOptions(
  owner: OwnedEngineState,
  nextPropOptions?: UseWtEngineOptions,
): OwnedCompileOptions | undefined {
  if (owner.lastSchema === undefined) {
    return extractCompileOptions(nextPropOptions);
  }
  const schemaVersion =
    nextPropOptions?.schemaVersion !== owner.lastOptions?.schemaVersion
      ? nextPropOptions?.schemaVersion
      : owner.lastCompileOptions?.schemaVersion;
  const schemaRegistry = haveSchemaRegistryChanged(
    owner.lastOptions?.schemaRegistry,
    nextPropOptions?.schemaRegistry,
  )
    ? nextPropOptions?.schemaRegistry
    : owner.lastCompileOptions?.schemaRegistry;
  const allowUnresolvedDependencies =
    nextPropOptions?.allowUnresolvedDependencies !== owner.lastOptions?.allowUnresolvedDependencies
      ? nextPropOptions?.allowUnresolvedDependencies
      : owner.lastCompileOptions?.allowUnresolvedDependencies;
  return extractCompileOptions({ schemaVersion, schemaRegistry, allowUnresolvedDependencies });
}

function indexPropValidators(
  validators?: Readonly<Record<string, CustomValidatorFn>>,
): Map<string, CustomValidatorFn> {
  const byTrimmedName = new Map<string, CustomValidatorFn>();
  if (!validators) return byTrimmedName;
  for (const [name, validate] of Object.entries(validators)) {
    const trimmed = name.trim();
    if (!trimmed) continue;
    byTrimmedName.set(trimmed, validate);
  }
  return byTrimmedName;
}

function collectChangedPropValidators(
  prevValidators: Readonly<Record<string, CustomValidatorFn>> | undefined,
  nextValidators: Readonly<Record<string, CustomValidatorFn>> | undefined,
): Array<readonly [string, CustomValidatorFn]> {
  if (!nextValidators || nextValidators === prevValidators) return [];
  const prevByTrimmedName = indexPropValidators(prevValidators);
  const collapsedNext = new Map<string, readonly [string, CustomValidatorFn]>();
  const invalidEntries: Array<readonly [string, CustomValidatorFn]> = [];
  for (const [rawName, validate] of Object.entries(nextValidators)) {
    const trimmed = rawName.trim();
    if (!trimmed) {
      invalidEntries.push([rawName, validate]);
      continue;
    }
    collapsedNext.set(trimmed, [rawName, validate]);
  }
  const changed: Array<readonly [string, CustomValidatorFn]> = [...invalidEntries];
  for (const [trimmed, entry] of collapsedNext) {
    if (prevByTrimmedName.get(trimmed) !== entry[1]) {
      changed.push(entry);
    }
  }
  return changed;
}

function registerPropValidators(
  owner: OwnedEngineState,
  entries: readonly (readonly [string, CustomValidatorFn])[],
): void {
  owner.validation.registerValidators(entries);
  for (const [name, validate] of entries) owner.extensions.validators.set(name.trim(), validate);
}

function disposeEnginePair(engine: WtEngine, validation: WtValidation): void {
  try {
    validation.destroy();
  } finally {
    engine.destroy();
  }
}

function createEnginePair(options?: EngineOptions): OwnedEnginePair {
  const engine = new WtEngine(options);
  const validation = new WtValidation(engine);
  registerEngineValidation(engine, validation);
  return { engine, validation };
}

function createInitialPair(
  options?: UseWtEngineOptions,
): OwnedEnginePair & Pick<OwnedEngineState, 'pendingRegistry'> {
  const engineOptions = options?.engineOptions;
  const registry = engineOptions?.registry;
  if (registry === undefined || registry.isFrozen() || typeof document === 'undefined') {
    return createEnginePair(engineOptions);
  }

  // Core freezes its view at compile time. Keep the caller's registry reversible until
  // visible activation succeeds, preserving its own registration and lookup semantics.
  let activated = false;
  let frozen = false;
  let undo: (() => void) | undefined;
  const rollback = () => {
    undo?.();
    undo = undefined;
  };
  const assertMutable = () => {
    if (frozen) {
      throw new WtProtocolError(ErrorCode.RegistryFrozen, 'The function registry is frozen.');
    }
  };
  const pair = createEnginePair({
    ...engineOptions,
    registry: {
      get: (name) => registry.get(name),
      isFrozen: () => frozen || registry.isFrozen(),
      freeze: () => {
        if (activated) registry.freeze();
        frozen = true;
      },
      register: (definition) => {
        assertMutable();
        registry.register(definition);
      },
      registerFunction: (...args) => {
        assertMutable();
        registry.registerFunction(...args);
      },
      captureRegistrationRollback: () => {
        if (activated || frozen) return registry.captureRegistrationRollback?.() ?? (() => {});
        undo = registry.captureRegistrationRollback?.();
        return rollback;
      },
    },
  });
  return {
    ...pair,
    pendingRegistry: {
      commit() {
        // A child layout effect may have compiled even without an initial schema.
        if (frozen) registry.freeze();
        activated = true;
        undo = undefined;
      },
      rollback,
    },
  };
}

function compileIntoEngine(
  validation: WtValidation,
  schema: WtSchema | AuthoringSchema,
  compileOpts?: OwnedCompileOptions,
  extensions?: AdapterCompileOptions,
): void {
  const engine = validation.engine;
  const prevUiSchema = uiSchemas.get(engine);
  let coreSchema: WtSchema;
  let options = compileOpts;
  if (isAuthoringSchema(schema)) {
    const result = new SchemaTransform(compileOpts).transform(schema);
    coreSchema = result.coreSchema;
    options = { ...compileOpts, schemaVersion: compileOpts?.schemaVersion ?? result.schemaVersion };
    uiSchemas.set(engine, freezeSchemaSnapshot(result.uiSchema));
  } else {
    coreSchema = schema;
    uiSchemas.set(engine, undefined);
  }
  try {
    // Synchronous compile listeners must see the new UI schema and validators together.
    if (extensions) compileWithExtensions(validation, coreSchema, { ...options, ...extensions });
    else engine.compile(coreSchema, options);
  } catch (error) {
    uiSchemas.set(engine, prevUiSchema);
    throw error;
  }
}

function compileAndRecordExtensions(
  owner: OwnedEngineState,
  validation: WtValidation,
  schema: WtSchema | AuthoringSchema,
  options: OwnedCompileOptions | undefined,
  extensions: AdapterCompileOptions,
): void {
  assertCurrentEngine(owner, validation.engine);
  const { functions, validators, plugins } = extensions;
  if (!functions?.length && !validators?.length && !plugins?.length) {
    compileIntoEngine(validation, schema, options);
    return;
  }
  // A synchronous compile listener can register another override. Record it on the candidate.
  const previous = owner.extensions;
  const candidate: RegisteredExtensions = {
    functions: new Map(previous.functions),
    validators: new Map(previous.validators),
    plugins: [...previous.plugins, ...(plugins ?? [])],
  };
  for (const fn of functions ?? []) recordFunction(candidate, fn);
  for (const [name, validate] of validators ?? []) candidate.validators.set(name.trim(), validate);
  owner.extensions = candidate;
  try {
    compileIntoEngine(validation, schema, options, extensions);
  } catch (error) {
    owner.extensions = previous;
    throw error;
  }
}

function initializeOwnedEngine(
  owner: OwnedEngineState,
  schema?: WtSchema | AuthoringSchema,
  options?: UseWtEngineOptions,
): void {
  const { plugins, ...extensions } = compileExtensions(options);
  const committedCompileOptions = schema ? extractCompileOptions(options) : undefined;
  if (schema) {
    compileAndRecordExtensions(
      owner,
      owner.validation,
      schema,
      committedCompileOptions,
      extensions,
    );
  } else {
    registerPropValidators(owner, extensions.validators ?? []);
  }
  owner.extensions.plugins.push(...(plugins ?? []));
  // A child can register more plugins before activation. Those are already live.
  owner.pendingActivation = { phase: 'initial', plugins: plugins ?? [] };
  initializedEngines.add(owner.engine);
  const schemaSignature = serializeSchemaSignature(schema);
  owner.lastSchema = schema;
  owner.lastSchemaSignature = schemaSignature;
  owner.lastObservedSchema = schema;
  owner.lastObservedSchemaSignature = schemaSignature;
  owner.lastCompileOptions = committedCompileOptions;
  owner.lastOptions = options;
  publishEngineStoreSnapshot(owner.engine, null, owner.validation);
}

// A child's layout effect can compile before the owner's layout effect runs.
function pendingInitialFunctions(
  owner: OwnedEngineState,
): readonly WtFunctionRegistration[] | undefined {
  return owner.pendingActivation?.phase === 'initial' && owner.lastSchema === undefined
    ? owner.lastOptions?.functions
    : undefined;
}

function activateOwnedEngine(owner: OwnedEngineState): void {
  if (owner.pendingActivation === null) return;
  const { phase, plugins } = owner.pendingActivation;
  if (phase === 'restore' && hasRawPluginInstance(plugins)) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      'Cannot reuse raw WtPlugin instances after <Activity> teardown. Pass plugin factories instead.',
    );
  }
  const pendingFunctions = pendingInitialFunctions(owner);
  const rollback = pendingFunctions?.length
    ? owner.lastOptions?.engineOptions?.registry?.captureRegistrationRollback?.()
    : undefined;
  try {
    for (const fn of pendingFunctions ?? []) registerAndRecordFunction(owner, owner.engine, fn);
    attachRestoredPlugins(owner.engine, plugins);
    owner.pendingRegistry?.commit();
    delete owner.pendingRegistry;
    owner.pendingActivation = null;
  } catch (error) {
    owner.pendingRegistry?.rollback();
    rollback?.();
    throw error;
  }
}

function restoreHiddenEngine(owner: OwnedEngineState): void {
  const previous = owner.engine;
  const saved = previous.isCompiled()
    ? {
        schema: previous.getSchema(),
        state: previous.exportState(),
        drafts: owner.validation.getDrafts(),
      }
    : null;
  disposeEnginePair(previous, owner.validation);
  const pair = createEnginePair(owner.lastOptions?.engineOptions);
  const { engine, validation } = pair;
  try {
    replayRegisteredExtensions(owner.extensions, engine, validation, {
      skipExistingFunctions: owner.lastOptions?.engineOptions?.registry !== undefined,
    });
    if (saved) {
      uiSchemas.set(engine, uiSchemas.get(previous));
      const { schemaVersion } = saved.state;
      engine.compile(saved.schema, {
        ...(schemaVersion === undefined ? {} : { schemaVersion }),
        allowUnresolvedDependencies: true,
      });
      restoreOwnedState(engine, saved.state);
      for (const [path, draft] of saved.drafts) validation.setDraft(path, draft);
    }
    initializedEngines.add(engine);
    publishEngineStoreSnapshot(engine, null, validation);
    rebindSharedHistory(previous, engine, 'restore');
  } catch (error) {
    disposeEnginePair(engine, validation);
    throw error;
  }
  Object.assign(owner, pair);
  owner.pendingActivation = { phase: 'restore', plugins: [...owner.extensions.plugins] };
}

/** One engine per hook. Render and SSR can read the schema before plugins acquire resources. */
export function useWtEngineLifecycle(
  initialSchema?: WtSchema | AuthoringSchema,
  options?: UseWtEngineOptions,
): UseWtEngineResult {
  const [owner] = useState<OwnedEngineState>(() => ({
    ...createInitialPair(options),
    mounted: false,
    visible: false,
    pendingActivation: null,
    destroyed: false,
    teardownScheduled: false,
    lastSchema: undefined,
    lastSchemaSignature: null,
    lastObservedSchema: undefined,
    lastObservedSchemaSignature: null,
    lastCompileOptions: undefined,
    lastOptions: options,
    extensions: {
      functions: new Map(),
      validators: new Map(),
      plugins: [],
    },
  }));

  const [, setGeneration] = useState(0);
  if (initializedEngines.has(owner.engine) === false) {
    initializeOwnedEngine(owner, initialSchema, options);
  }

  const scheduleTeardown = useCallback(() => {
    if (owner.teardownScheduled) return;
    owner.teardownScheduled = true;
    queueMicrotask(() => {
      owner.teardownScheduled = false;
      if (owner.visible || owner.destroyed) return;
      if (owner.mounted) {
        // Even a cached Activity child needs a fresh render before layout effects reconnect.
        restoreHiddenEngine(owner);
        setGeneration((generation) => generation + 1);
      } else {
        owner.destroyed = true;
        owner.pendingRegistry?.rollback();
        disposeEnginePair(owner.engine, owner.validation);
      }
    });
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
    activateOwnedEngine(owner);
    owner.visible = true;
    return () => {
      owner.visible = false;
      scheduleTeardown();
    };
  }, [owner, scheduleTeardown]);

  useEffect(() => {
    if (owner.destroyed || !initializedEngines.has(owner.engine)) return;
    const prevLastSchema = owner.lastSchema;
    const propSchemaRefChanged =
      initialSchema !== undefined && initialSchema !== owner.lastObservedSchema;
    let propSchemaChanged = false;
    let nextObservedSignature = owner.lastObservedSchemaSignature;
    if (propSchemaRefChanged) {
      nextObservedSignature = serializeSchemaSignature(initialSchema);
      const sameObservedInlineSchema =
        nextObservedSignature !== null &&
        owner.lastObservedSchemaSignature !== null &&
        nextObservedSignature === owner.lastObservedSchemaSignature;
      propSchemaChanged = !sameObservedInlineSchema;
    }

    const engineOptsChanged = haveEngineOptionsChanged(
      owner.lastOptions?.engineOptions,
      options?.engineOptions,
    );
    const compileOptsChanged = haveCompileOptionsChanged(owner.lastOptions, options);
    const targetSchema = propSchemaChanged ? initialSchema : prevLastSchema;

    if (engineOptsChanged) {
      if (
        options?.engineOptions?.blackboard !== undefined &&
        options.engineOptions.blackboard === owner.lastOptions?.engineOptions?.blackboard
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace engineOptions while reusing the same custom blackboard instance.',
        );
      }
      if (
        options?.engineOptions?.registry !== undefined &&
        options.engineOptions.registry === owner.lastOptions?.engineOptions?.registry
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace engineOptions while reusing the same custom function registry instance.',
        );
      }
      if (hasRawPluginInstance(owner.extensions.plugins)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          'Cannot replace engineOptions while reusing raw WtPlugin instances; pass plugin factories (() => WtPlugin) instead.',
        );
      }
      const prevEngine = owner.engine;
      const prevValidation = owner.validation;
      const nextPair = createEnginePair(options?.engineOptions);
      const { engine: nextEngine, validation: nextValidation } = nextPair;

      const stagedValidatorInputs = collectChangedPropValidators(
        owner.lastOptions?.validators,
        options?.validators,
      );
      const appliedValidatorEntries: Array<readonly [string, CustomValidatorFn]> = [];
      const effectiveCompileOpts = resolveEffectiveCompileOptions(owner, options);
      const rollback =
        owner.extensions.functions.size > 0
          ? options?.engineOptions?.registry?.captureRegistrationRollback?.()
          : undefined;

      try {
        replayRegisteredExtensions(owner.extensions, nextEngine, nextValidation, {
          skipExistingFunctions: options?.engineOptions?.registry !== undefined,
        });
        for (const entry of owner.extensions.plugins)
          nextEngine.registerPlugin(resolvePluginInput(entry));
        nextValidation.registerValidators(stagedValidatorInputs);
        for (const [name, validate] of stagedValidatorInputs) {
          appliedValidatorEntries.push([name.trim(), validate]);
        }
        if (targetSchema) {
          compileIntoEngine(nextValidation, targetSchema, effectiveCompileOpts);
        }
        initializedEngines.add(nextEngine);
        publishEngineStoreSnapshot(nextEngine, null, nextValidation);
      } catch (error) {
        rollback?.();
        disposeEnginePair(nextEngine, nextValidation);
        throw error;
      }

      for (const [normalizedName, validate] of appliedValidatorEntries) {
        owner.extensions.validators.set(normalizedName, validate);
      }
      Object.assign(owner, nextPair);
      owner.lastSchema = targetSchema;
      owner.lastSchemaSignature = propSchemaChanged
        ? nextObservedSignature
        : owner.lastSchemaSignature;
      owner.lastObservedSchema = initialSchema;
      owner.lastObservedSchemaSignature =
        initialSchema !== undefined ? nextObservedSignature : null;
      owner.lastCompileOptions = targetSchema ? effectiveCompileOpts : undefined;
      owner.lastOptions = options;
      rebindSharedHistory(prevEngine, nextEngine, 'replace');
      disposeEnginePair(prevEngine, prevValidation);
      setGeneration((generation) => generation + 1);
      return;
    }

    owner.engine.updateRuntimeCallbacks(options?.engineOptions);
    const changedValidators = collectChangedPropValidators(
      owner.lastOptions?.validators,
      options?.validators,
    );

    if (propSchemaChanged || (compileOptsChanged && targetSchema)) {
      const activeEngine = owner.engine;
      const activeValidation = owner.validation;
      if (targetSchema) {
        const effectiveCompileOpts = resolveEffectiveCompileOptions(owner, options);
        compileAndRecordExtensions(owner, activeValidation, targetSchema, effectiveCompileOpts, {
          validators: changedValidators,
        });
        owner.lastSchema = targetSchema;
        owner.lastSchemaSignature = propSchemaChanged
          ? nextObservedSignature
          : owner.lastSchemaSignature;
        owner.lastObservedSchema = initialSchema;
        owner.lastObservedSchemaSignature =
          initialSchema !== undefined ? nextObservedSignature : null;
        owner.lastCompileOptions = effectiveCompileOpts;
        owner.lastOptions = options;
        publishEngineStoreSnapshot(activeEngine, null, activeValidation);
        notifyEngineListeners(activeEngine);
      }
      return;
    }

    if (propSchemaRefChanged) {
      owner.lastObservedSchema = initialSchema;
    } else if (initialSchema === undefined && owner.lastObservedSchema !== undefined) {
      owner.lastObservedSchema = undefined;
      owner.lastObservedSchemaSignature = null;
    }

    registerPropValidators(owner, changedValidators);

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
      const normalizedCompileOpts = extractCompileOptions(compileOpts);
      compileAndRecordExtensions(
        owner,
        validation,
        schema,
        normalizedCompileOpts,
        compileExtensions(compileOpts, pendingInitialFunctions(owner)),
      );
      owner.lastSchema = schema;
      owner.lastSchemaSignature = serializeSchemaSignature(schema);
      owner.lastCompileOptions = normalizedCompileOpts;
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
