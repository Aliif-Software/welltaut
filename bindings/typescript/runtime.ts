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
import { createScalarRuntime } from './scalar-tier.mts';
import { loadModule } from './wasm';
import { loadScalarModule } from './wasm-scalar';

// Each module instance owns one runtime. Handles, edits, callbacks and
// graph clones belong to their owning sessions, including during SSR.
// In Node and browsers, flat scalar engines start on the slim import-free scalar WASM
// module and promote lazily to the full module on extended operations.
let application: ReturnType<typeof createRuntime> | undefined;
let scalarApp: ReturnType<typeof createScalarRuntime> | null | undefined;
const runtime = {
  reserveSchema(fields: number, rules: number) {
    application?.reserveSchema(fields, rules);
  },
  createSession() {
    application ??= createRuntime(loadModule());
    return application.createSession();
  },
};

// Keep the scalar module out of clients that only need the linter,
// expression tools or graph API.
function createEngineRuntime() {
  return {
    ...runtime,
    createScalarSession() {
      if (scalarApp === undefined) {
        const module = loadScalarModule();
        scalarApp = module ? createScalarRuntime(module) : null;
      }
      return scalarApp?.createSession();
    },
  };
}
export const WtEngine = /* @__PURE__ */ createEngineClass(/* @__PURE__ */ createEngineRuntime());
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
