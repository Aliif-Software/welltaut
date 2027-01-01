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
    const slot: Slot = {
      active: 0,
      app: create(
        module,
        (bytes) => {
          if (--slot.active === 0 && (!primary || bytes > 64 * 1024 * 1024)) slots.delete(slot);
        },
        () => slots.delete(slot),
      ),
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
    openFull ??= sessionPool(loadModule(), createRuntime);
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
export const { checkPattern, testPattern } = /* @__PURE__ */ createPatternTools(runtime);
export const { renamePath, ensureDefault } = /* @__PURE__ */ createMigrations(runtime);
export const { Parser, Evaluator, FunctionRegistry, extractDependencies, extractCalledFunctions } =
  /* @__PURE__ */ createExpressionTools(runtime);
export const allBuiltins = /* @__PURE__ */ (() => {
  const registry = FunctionRegistry.createWithBuiltins();
  return Object.freeze(Object.values(FunctionName).map((name) => registry.get(name)!));
})();
