import { APP_ID, DestroyRef, type InjectOptions, type Injector, type ProviderToken } from '@angular/core';

/** Test-friendly injector wrapper that supplies tokens a bare StaticInjector lacks. */
export function createFallbackInjector(base: Injector, destroyCallbacks: Array<() => void>): Injector {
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
    get<T>(token: ProviderToken<T>, notFoundValue?: T, options?: InjectOptions): T {
      try {
        const resolved = base.get(token, notFoundValue, options);
        if (resolved !== undefined) return resolved;
      } catch {
        // Fallback for bare StaticInjector in headless unit tests
      }
      // Angular's internal scheduler tokens can only be identified by name in a bare injector.
      return resolveFallbackToken(token, notFoundValue, fallbackDestroyRef, fallbackScheduler) as T;
    },
  };
}

function resolveFallbackToken(
  token: ProviderToken<unknown>,
  notFoundValue: unknown,
  fallbackDestroyRef: DestroyRef,
  fallbackScheduler: unknown,
): unknown {
  const tokenName =
    typeof token === 'function' ? token.name : typeof token === 'object' && token !== null ? String(token) : '';

  if (token === DestroyRef || tokenName.includes('DestroyRef')) {
    return fallbackDestroyRef;
  }
  if (tokenName.includes('ChangeDetectionScheduler') || tokenName.includes('EffectScheduler')) {
    return fallbackScheduler;
  }
  if (token === APP_ID || tokenName.includes('APP_ID')) {
    return 'wt';
  }
  return notFoundValue;
}
