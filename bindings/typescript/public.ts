import { FunctionName } from '../../packages/core/src/core/model/function';
import {
  createEngineClass,
  createExpressionTools,
  createGraphClass,
  createLinter,
  createMigrations,
  createPatternTools,
  createRuntime,
} from './client';
import { loadModule } from './wasm';

export * from '../../packages/core/src/constants';
export * from '../../packages/core/src/core/model';
export * from '../../packages/core/src/schema';
export * from '../../packages/core/src/precision';
export { InMemoryBlackboard } from '../../packages/core/src/core/blackboard';
export { TransactionCoordinator } from '../../packages/core/src/core/transaction';
export { applyMigrations, migrateLegacyDecimalState } from '../../packages/core/src/core/migration';
export { WtProtocolError } from './errors.mts';
export {
  WtValidation,
  EngineHistory,
  AsyncValidationService,
  createRemoteValidator,
  createUniqueValidator,
  toStructuredData,
  importStructuredData,
} from './client';

// Each module instance owns one runtime. Handles, edits, callbacks and
// graph clones belong to their owning sessions, including during SSR.
let application: ReturnType<typeof createRuntime> | undefined;
const runtime = {
  createSession() {
    application ??= createRuntime(loadModule());
    return application.createSession();
  },
};

export const WtEngine = /* @__PURE__ */ createEngineClass(runtime);
export const DependencyGraph = /* @__PURE__ */ createGraphClass(runtime);
export const lintSchema = /* @__PURE__ */ createLinter(runtime);
export const { checkPattern, testPattern } = /* @__PURE__ */ createPatternTools(runtime);
export const { renamePath, ensureDefault } = /* @__PURE__ */ createMigrations(runtime);
export const { Parser, Evaluator, FunctionRegistry, extractDependencies, extractCalledFunctions } =
  /* @__PURE__ */ createExpressionTools(runtime);
export const allBuiltins = /* @__PURE__ */ (() => {
  const registry = FunctionRegistry.createWithBuiltins();
  return Object.freeze(Object.values(FunctionName).map((name) => registry.get(name)!));
})();
