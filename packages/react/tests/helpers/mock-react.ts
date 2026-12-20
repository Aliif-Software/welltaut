import {
  depsEqual,
  requireContext,
  type HookEffectSlot,
  type HookMemoSlot,
  type HookRefSlot,
  type HookStateSlot,
} from './hook-harness';

export function createReactMock() {
  function useRef<T>(initialValue: T): { current: T } {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const slot: HookRefSlot<T> = { kind: 'ref', ref: { current: initialValue } };
      ctx.slots[idx] = slot;
      return slot.ref;
    }
    if (existing.kind !== 'ref') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected ref, got ${existing.kind}`);
    }
    return existing.ref as { current: T };
  }

  function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const value = typeof initial === 'function' ? (initial as () => T)() : initial;
      const slot: HookStateSlot<T> = {
        kind: 'state',
        value,
        setter: (next) => {
          const nextValue = typeof next === 'function' ? (next as (prev: T) => T)(slot.value) : next;
          if (!Object.is(slot.value, nextValue)) {
            slot.value = nextValue;
            if (ctx.isRendering) {
              ctx.dirtyRender = true;
            } else {
              ctx.triggerRender();
            }
          }
        },
      };
      ctx.slots[idx] = slot as HookStateSlot<unknown>;
      return [slot.value, slot.setter];
    }
    if (existing.kind !== 'state') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected state, got ${existing.kind}`);
    }
    const stateSlot = existing as HookStateSlot<T>;
    return [stateSlot.value, stateSlot.setter];
  }

  function useEffect(create: () => void | (() => void), deps?: readonly unknown[]): void {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const slot: HookEffectSlot = {
        kind: 'effect',
        create,
        deps,
        dirty: true,
      };
      ctx.slots[idx] = slot;
      return;
    }
    if (existing.kind !== 'effect') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected effect, got ${existing.kind}`);
    }
    existing.create = create;
    if (!depsEqual(existing.deps, deps)) {
      existing.deps = deps;
      existing.dirty = true;
    }
  }

  function useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
    const ctx = requireContext();
    const idx = ctx.cursor++;
    const existing = ctx.slots[idx];
    if (!existing) {
      const value = factory();
      const slot: HookMemoSlot<T> = { kind: 'memo', value, deps };
      ctx.slots[idx] = slot;
      return value;
    }
    if (existing.kind !== 'memo') {
      throw new Error(`Hook order mismatch at slot ${idx}: expected memo, got ${existing.kind}`);
    }
    if (!depsEqual(existing.deps, deps)) {
      existing.value = factory();
      existing.deps = deps;
    }
    return existing.value as T;
  }

  function useCallback<T extends (...args: never[]) => unknown>(fn: T, deps?: readonly unknown[]): T {
    return useMemo(() => fn, deps);
  }

  function useSyncExternalStore<T>(subscribe: (onStoreChange: () => void) => () => void, getSnapshot: () => T): T {
    const value = getSnapshot();
    const [, setTick] = useState(0);
    useEffect(() => {
      return subscribe(() => {
        setTick((t) => t + 1);
      });
    }, [subscribe]);
    return value;
  }

  function createContext<T>(defaultValue: T) {
    const ctxObj = {
      _currentValue: defaultValue,
      Provider: ({ value, children }: { value: T; children: unknown }) => {
        ctxObj._currentValue = value;
        return children;
      },
    };
    return ctxObj;
  }

  function useContext<T>(context: { _currentValue: T }): T {
    return context._currentValue;
  }

  let nextMockId = 0;
  function useId(): string {
    const idRef = useRef<string | null>(null);
    if (idRef.current === null) {
      nextMockId += 1;
      idRef.current = `mock-r${nextMockId}`;
    }
    return idRef.current;
  }

  return {
    createContext,
    useContext,
    useId,
    useRef,
    useState,
    useEffect,
    useLayoutEffect: useEffect,
    useInsertionEffect: useEffect,
    useMemo,
    useCallback,
    useSyncExternalStore,
  };
}
