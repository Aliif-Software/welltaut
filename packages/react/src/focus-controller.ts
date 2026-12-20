import type { WtEngine } from '@welltaut/core';
import { FocusSession } from '@welltaut/internal-focus';

export type FocusRequestResult = 'focused' | 'pending' | 'unavailable';

/**
 * Owner-scoped validation-to-focus controller for `@welltaut/react`.
 *
 * Tracks mounted primary focusable targets by canonical path without global registries or document-wide DOM queries,
 * enforces structural row identity across sparse and nested collections, and handles single-slot deferred focus
 * requests safely.
 */
export class WtFocusController {
  private readonly session = new FocusSession();

  attach(engine: WtEngine, onCompile?: () => void): void {
    this.session.attach(engine, onCompile);
  }

  detach(engine: WtEngine): void {
    this.session.detach(engine);
  }

  dispose(): void {
    this.session.dispose();
  }

  registerFieldMount(path: string, engine?: WtEngine): () => void {
    return this.session.registerFieldMount(path, engine);
  }

  registerTarget(path: string, element: HTMLElement | null, engine?: WtEngine): () => void {
    return this.session.registerTarget(path, element, engine);
  }

  requestFocus(path: string): FocusRequestResult {
    return this.session.requestFocus(path);
  }

  cancelFocusRequest(): void {
    this.session.cancelFocusRequest();
  }

  revalidatePending(): void {
    this.session.revalidatePending();
  }
}
