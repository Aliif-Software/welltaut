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

// Each module instance owns one runtime. Handles, edits, callbacks and
// graph clones belong to their owning sessions, including during SSR.
let application: ReturnType<typeof createRuntime> | undefined;
const runtime = {
  reserveSchema(fields: number, rules: number) {
    application?.reserveSchema(fields, rules);
  },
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
