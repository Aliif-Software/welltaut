import { inject, type ProviderToken } from '@angular/core';

const NG0203_ERROR_CODE = 203;
const NG0203_MESSAGE_TOKEN = 'NG0203';

/**
 * Safely calls Angular's `inject(token, { optional: true })` without throwing `NG0203` when a service is instantiated
 * directly in headless unit tests outside an injection context.
 */
export function tryInjectOptional<T>(token: ProviderToken<T>): T | null {
  try {
    return inject(token, { optional: true });
  } catch (error) {
    const code = (error as { code?: number } | null)?.code ?? 0;
    const message = error instanceof Error ? error.message : '';
    if (Math.abs(code) === NG0203_ERROR_CODE || message.includes(NG0203_MESSAGE_TOKEN)) return null;
    throw error;
  }
}
