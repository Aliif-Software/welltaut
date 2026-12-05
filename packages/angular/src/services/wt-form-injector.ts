import { DestroyRef, Injector } from '@angular/core';

/** Test-friendly injector wrapper that supplies tokens a bare StaticInjector lacks. */
export function createFallbackInjector(
  base: Injector,
  destroyCallbacks: Array<() => void>,
): Injector {
  const fallbackDestroyRef: DestroyRef = {
    destroyed: false,
    onDestroy: (cb: () => void) => {
      destroyCallbacks.push(cb);
      return () => {};
    },
  };
  const fallbackScheduler = {
    notify: () => {},
    add: (handle: { run?: () => void }) => handle.run?.(),
    schedule: () => {},
    remove: () => {},
    flush: () => {},
  };

  return {
    get: <T>(token: unknown, notFoundValue?: T, options?: unknown): T => {
      try {
        const resolved = (base.get as (t: unknown, n?: unknown, o?: unknown) => T)(
          token,
          notFoundValue,
          options,
        );
        if (resolved !== undefined) return resolved;
      } catch {
        // Fallback for bare StaticInjector in headless unit tests
      }
      return resolveFallbackToken(token, notFoundValue, fallbackDestroyRef, fallbackScheduler);
    },
  };
}

function resolveFallbackToken<T>(
  token: unknown,
  notFoundValue: T | undefined,
  fallbackDestroyRef: DestroyRef,
  fallbackScheduler: unknown,
): T {
  const tokenName =
    typeof token === 'function'
      ? token.name
      : typeof token === 'object' && token !== null
        ? String(token)
        : '';

  if (token === DestroyRef || tokenName.includes('DestroyRef')) {
    return fallbackDestroyRef as unknown as T;
  }
  if (tokenName.includes('ChangeDetectionScheduler') || tokenName.includes('EffectScheduler')) {
    return fallbackScheduler as unknown as T;
  }
  if (tokenName.includes('APP_ID')) {
    return 'wt' as unknown as T;
  }
  return notFoundValue as T;
}
