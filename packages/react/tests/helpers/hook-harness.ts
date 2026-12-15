export interface HookEffectSlot {
  kind: 'effect';
  create: () => void | (() => void);
  deps: readonly unknown[] | undefined;
  cleanup?: (() => void) | undefined;
  dirty: boolean;
}

export interface HookStateSlot<T = unknown> {
  kind: 'state';
  value: T;
  setter: (next: T | ((prev: T) => T)) => void;
}

export interface HookRefSlot<T = unknown> {
  kind: 'ref';
  ref: { current: T };
}

export interface HookMemoSlot<T = unknown> {
  kind: 'memo';
  value: T;
  deps: readonly unknown[] | undefined;
}

export type HookSlot = HookEffectSlot | HookStateSlot | HookRefSlot | HookMemoSlot;

export interface HarnessContext {
  slots: HookSlot[];
  cursor: number;
  isRendering: boolean;
  dirtyRender: boolean;
  triggerRender: () => void;
}

let activeContext: HarnessContext | null = null;

export function requireContext(): HarnessContext {
  if (!activeContext) {
    throw new Error('React hook called outside of test harness render');
  }
  return activeContext;
}

export function depsEqual(
  a: readonly unknown[] | undefined,
  b: readonly unknown[] | undefined,
): boolean {
  if (a === undefined || b === undefined) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

export interface MountedHarness<P, R> {
  readonly result: R;
  readonly firstRenderResult: R;
  rerender: (nextProps?: P) => R;
  strictModeRemount: () => R;
  unmount: () => void;
}

export function mountHook<R, P = undefined>(
  renderFn: (props: P) => R,
  initialProps?: P,
): MountedHarness<P, R> {
  let currentProps = initialProps as P;
  let latestResult: R;
  let isFlushingEffects = false;

  const ctx: HarnessContext = {
    slots: [],
    cursor: 0,
    isRendering: false,
    dirtyRender: false,
    triggerRender: () => {
      runRenderPass();
      if (!isFlushingEffects) {
        flushEffects();
      }
    },
  };

  function runRenderPass(): R {
    const prev = activeContext;
    activeContext = ctx;
    try {
      let guard = 0;
      do {
        ctx.dirtyRender = false;
        ctx.cursor = 0;
        ctx.isRendering = true;
        latestResult = renderFn(currentProps);
        ctx.isRendering = false;
        guard++;
      } while (ctx.dirtyRender && guard < 25);
      return latestResult;
    } finally {
      ctx.isRendering = false;
      activeContext = prev;
    }
  }

  function flushEffects(): void {
    isFlushingEffects = true;
    try {
      let guard = 0;
      while (guard < 25) {
        const dirtyEffects = ctx.slots.filter(
          (s): s is HookEffectSlot => s.kind === 'effect' && s.dirty,
        );
        if (dirtyEffects.length === 0) break;
        for (const eff of dirtyEffects) {
          eff.dirty = false;
          eff.cleanup?.();
          const cleanup = eff.create();
          eff.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
        }
        guard++;
      }
    } finally {
      isFlushingEffects = false;
    }
  }

  const firstRenderResult = runRenderPass();
  flushEffects();

  return {
    get result() {
      return latestResult;
    },
    firstRenderResult,
    rerender(nextProps?: P) {
      if (arguments.length > 0) {
        currentProps = nextProps as P;
      }
      runRenderPass();
      flushEffects();
      return latestResult;
    },
    strictModeRemount() {
      // React 18/19 StrictMode simulates unmount cleanup then re-runs effects on the same instance/refs
      const effects = ctx.slots.filter((s): s is HookEffectSlot => s.kind === 'effect');
      for (const eff of effects) {
        eff.cleanup?.();
        eff.cleanup = undefined;
      }
      for (const eff of effects) {
        eff.dirty = true;
      }
      flushEffects();
      return latestResult;
    },
    unmount() {
      const effects = ctx.slots.filter((s): s is HookEffectSlot => s.kind === 'effect');
      for (const eff of effects) {
        eff.cleanup?.();
        eff.cleanup = undefined;
      }
    },
  };
}

export interface VNodeLike {
  type: unknown;
  props: Record<string, unknown>;
}

export function isVNode(node: unknown): node is VNodeLike {
  return (
    typeof node === 'object' &&
    node !== null &&
    'type' in node &&
    'props' in node &&
    typeof (node as VNodeLike).props === 'object'
  );
}

export function findVNode(
  root: unknown,
  predicate: (node: VNodeLike) => boolean,
): VNodeLike | null {
  if (!root) return null;
  if (Array.isArray(root)) {
    for (const child of root) {
      const found = findVNode(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!isVNode(root)) return null;
  if (predicate(root)) return root;
  if (typeof root.type === 'function') {
    const previousContext = activeContext;
    activeContext = {
      slots: [],
      cursor: 0,
      isRendering: true,
      dirtyRender: false,
      triggerRender: () => {},
    };
    try {
      const rendered = (root.type as (props: Record<string, unknown>) => unknown)(root.props);
      return findVNode(rendered, predicate);
    } finally {
      activeContext = previousContext;
    }
  }
  return findVNode(root.props.children, predicate);
}
