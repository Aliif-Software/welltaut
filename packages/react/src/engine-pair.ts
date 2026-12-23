import {
  AuthoringSchema,
  WtEngine,
  WtProtocolError,
  WtSchema,
  WtValidation,
  EngineOptions,
  InMemoryBlackboard,
  type IBlackboard,
  ErrorCode,
  SchemaTransform,
  freezeSchemaSnapshot,
  isAuthoringSchema,
} from '@welltaut/core';
import { compileWithExtensions, type AdapterCompileOptions } from '@welltaut/core/adapter';

import { type UseWtEngineOptions, type OwnedCompileOptions } from './engine-options';
import { registerEngineValidation } from './engine-version';

const uiSchemas = new WeakMap<WtEngine, Readonly<AuthoringSchema> | undefined>();
interface OwnedEnginePair {
  engine: WtEngine;
  validation: WtValidation;
}

export interface PendingRegistry {
  commit(): void;
  rollback(): void;
}

export function getUiSchema(engine: WtEngine) {
  return uiSchemas.get(engine);
}

export function restoreUiSchema(previous: WtEngine, engine: WtEngine): void {
  uiSchemas.set(engine, uiSchemas.get(previous));
}

export function disposeEnginePair(engine: WtEngine, validation: WtValidation): void {
  try {
    validation.destroy();
  } finally {
    engine.destroy();
  }
}

export function createEnginePair(options?: EngineOptions): OwnedEnginePair {
  const engine = new WtEngine(options);
  const validation = new WtValidation(engine);
  registerEngineValidation(engine, validation);
  return { engine, validation };
}

/**
 * Activity reuses the caller's storage. Retiring an engine clears its board, so keep the candidate private until
 * teardown has finished.
 */
export function prepareRestoredPair(options?: EngineOptions) {
  const board = options?.blackboard;
  if (!board) return { pair: createEnginePair(options) };
  let target: IBlackboard = new InMemoryBlackboard();
  const pair = createEnginePair({
    ...options,
    blackboard: {
      get: (path) => target.get(path),
      set: (path, node) => target.set(path, node),
      delete: (path) => target.delete(path),
      snapshot: () => target.snapshot(),
    },
  });
  return {
    pair,
    connect() {
      for (const [path, node] of Object.entries(target.snapshot())) board.set(path, node);
      target = board;
    },
  };
}

export function createInitialPair(
  options?: UseWtEngineOptions,
): OwnedEnginePair & { pendingRegistry?: PendingRegistry } {
  const engineOptions = options?.engineOptions;
  const registry = engineOptions?.registry;
  if (registry === undefined || registry.isFrozen() || typeof document === 'undefined') {
    return createEnginePair(engineOptions);
  }

  // Core freezes its view at compile time. Keep the caller's registry reversible until
  // visible activation succeeds, preserving its own registration and lookup semantics.
  const capture = registry.captureRegistrationRollback?.bind(registry);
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
      ...(capture && {
        captureRegistrationRollback: () => {
          if (activated || frozen) return capture();
          undo = capture();
          return rollback;
        },
      }),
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

export function compileIntoEngine(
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
