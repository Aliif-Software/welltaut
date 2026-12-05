import { InjectionToken, Provider, Type } from '@angular/core';
import type { WtTextResolver } from '@welltaut/core';

export type { WtTextResolver } from '@welltaut/core';

/** Optional DI token for overriding static UI copy with a custom or reactive i18n resolver. */
export const WT_TEXT_RESOLVER = new InjectionToken<WtTextResolver>('WT_TEXT_RESOLVER');

/**
 * Provide an `WtTextResolver` via a plain object (`useValue`) or an injectable service class
 * (`useExisting`, e.g. a `providedIn: 'root'` signal-backed i18n service).
 */
export function provideWtTextResolver(resolver: WtTextResolver | Type<WtTextResolver>): Provider {
  if (typeof resolver === 'function') {
    return {
      provide: WT_TEXT_RESOLVER,
      useExisting: resolver,
    };
  }
  return {
    provide: WT_TEXT_RESOLVER,
    useValue: resolver,
  };
}
