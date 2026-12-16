import type { WritableSignal } from '@angular/core';

export function bindInput<T extends object, K extends keyof T>(
  component: T,
  key: K,
  value: WritableSignal<unknown>,
): void {
  Object.defineProperty(component, key, {
    configurable: true,
    value,
  });
}
