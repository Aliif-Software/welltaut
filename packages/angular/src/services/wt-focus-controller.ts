import type { WtEngine } from '@welltaut/core';
import { FocusSession } from '@welltaut/internal-focus';

export type FocusRequestResult = 'focused' | 'pending' | 'unavailable';

/**
 * Owner-scoped validation-to-focus controller for `@welltaut/angular`.
 *
 * Scoped per `WtFormService` instance with no global target registry, no document-wide DOM queries, and SSR-safe client
 * checks.
 */
export class WtFocusController {
  private readonly session: FocusSession;

  constructor(isFormDisabled: () => boolean) {
    this.session = new FocusSession(isFormDisabled);
  }

  syncOwner(engine: WtEngine | null): void {
    this.session.syncOwner(engine);
  }

  dispose(): void {
    this.session.dispose();
  }

  registerFieldMount(path: string): () => void {
    return this.session.registerFieldMount(path);
  }

  registerTarget(path: string, element: HTMLElement | null): () => void {
    return this.session.registerTarget(path, element);
  }

  requestFocus(path: string, engine: WtEngine | null): FocusRequestResult {
    this.syncOwner(engine);
    return this.session.requestFocus(path);
  }

  cancelFocusRequest(): void {
    this.session.cancelFocusRequest();
  }

  revalidatePending(): void {
    this.session.revalidatePending();
  }
}
