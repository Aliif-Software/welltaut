import { FunctionName } from '../../packages/core/src/core/model/function';
import { createSessionRuntime } from './calculate.mts';
import {
  createEngineClass,
  createExpressionTools,
  createGraphClass,
  createLinter,
  createMigrations,
  createPatternTools,
} from './client';
import type { Session } from './protocol.mts';
import { createScalarRuntime, type ScalarSession } from './scalar-tier.mts';
import { loadModule } from './wasm';
import { loadScalarModule } from './wasm-scalar';

// Blood's handle table is local to each instance. Leave headroom below
// its 1,023 slots. WASM memory cannot shrink, so keep only a modest
// first instance warm when idle. The compiled module remains reusable.
function sessionPool<T>(
  module: WebAssembly.Module,
  create: (module: WebAssembly.Module, release: (bytes: number) => void, retire: () => void) => { createSession(): T },
) {
  type Slot = { active: number; app: { createSession(): T } };
  const slots = new Set<Slot>();
  function add(): Slot {
    const primary = slots.size === 0;
    let slot: Slot | undefined;
    const app = create(
      module,
      (bytes) => {
        if (slot && --slot.active === 0 && (!primary || bytes > 64 * 1024 * 1024)) slots.delete(slot);
      },
      () => {
        if (slot) slots.delete(slot);
      },
    );
    slot = {
      active: 0,
      app,
    };
    slots.add(slot);
    return slot;
  }
  return () => {
    let available: Slot | undefined;
    for (const slot of slots) {
      if (slot.active < 1000) {
        available = slot;
        break;
      }
    }
    const slot = available ?? add();
    const session = slot.app.createSession();
    slot.active++;
    return session;
  };
}

let openFull: (() => Session) | undefined;
const runtime = {
  createSession() {
    openFull ??= sessionPool(loadModule(), createSessionRuntime);
    return openFull();
  },
};

// Keep the scalar module out of clients that only need the linter,
// expression tools or graph API.
function createEngineRuntime() {
  let openScalar: (() => ScalarSession) | null | undefined;
  return {
    ...runtime,
    createScalarSession() {
      if (openScalar === undefined) {
        const module = loadScalarModule();
        openScalar = module ? sessionPool(module, createScalarRuntime) : null;
      }
      return openScalar?.();
    },
  };
}
export const WtEngine = /* @__PURE__ */ createEngineClass(/* @__PURE__ */ createEngineRuntime());
export const DependencyGraph = /* @__PURE__ */ createGraphClass(runtime);
export const lintSchema = /* @__PURE__ */ createLinter(runtime);
// Keep the property read inside a pure call so engine-only consumers can
// eliminate the whole factory, including any potential property getters.
const patterns = /* @__PURE__ */ createPatternTools(runtime);
export const checkPattern = /* @__PURE__ */ (() => patterns.checkPattern)();
export const testPattern = /* @__PURE__ */ (() => patterns.testPattern)();
const migrations = /* @__PURE__ */ createMigrations(runtime);
export const renamePath = /* @__PURE__ */ (() => migrations.renamePath)();
export const ensureDefault = /* @__PURE__ */ (() => migrations.ensureDefault)();
const expressions = /* @__PURE__ */ createExpressionTools(runtime);
export const Parser = /* @__PURE__ */ (() => expressions.Parser)();
export const Evaluator = /* @__PURE__ */ (() => expressions.Evaluator)();
export const FunctionRegistry = /* @__PURE__ */ (() => expressions.FunctionRegistry)();
export const extractDependencies = /* @__PURE__ */ (() => expressions.extractDependencies)();
export const extractCalledFunctions = /* @__PURE__ */ (() => expressions.extractCalledFunctions)();
export const allBuiltins = /* @__PURE__ */ (() => {
  const registry = FunctionRegistry.createWithBuiltins();
  return Object.freeze(Object.values(FunctionName).map((name) => registry.get(name)!));
})();
