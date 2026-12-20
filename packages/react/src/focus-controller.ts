import type { WtEngine } from '@welltaut/core';
import { lookupAdapterField, subscribeAdapter, type AdapterRowAncestor } from '@welltaut/core/adapter';

export type FocusRequestResult = 'focused' | 'pending' | 'unavailable';

interface FocusIdentity {
  readonly path: string;
  readonly ancestors: readonly AdapterRowAncestor[];
}

interface PendingFocusRequest {
  readonly path: string;
  readonly identity: FocusIdentity;
  readonly ownerGeneration: number;
  readonly observedSchemaRevision: number;
  armed: boolean;
}

interface RegisteredTarget {
  readonly token: symbol;
  readonly element: HTMLElement;
  readonly engine: WtEngine | undefined;
  ownerGeneration: number;
}

interface MountedFieldToken {
  readonly token: symbol;
  readonly engine: WtEngine | undefined;
  ownerGeneration: number;
}

function captureIdentity(engine: WtEngine, path: string): FocusIdentity | null {
  if (!path || !engine.isCompiled() || engine.isInTransaction()) return null;
  const field = lookupAdapterField(engine, path);
  if (!field || field.isGroup || field.isCollection || field.isComputed || !field.visible) {
    return null;
  }
  return { path: field.path, ancestors: field.ancestors };
}

function matchesIdentity(engine: WtEngine, identity: FocusIdentity): boolean {
  if (!engine.isCompiled() || engine.isInTransaction()) return false;
  const field = lookupAdapterField(engine, identity.path);
  if (!field || field.isGroup || field.isCollection || field.isComputed || !field.visible) {
    return false;
  }
  if (field.ancestors.length !== identity.ancestors.length) return false;
  for (let i = 0; i < identity.ancestors.length; i += 1) {
    const expected = identity.ancestors[i];
    const actual = field.ancestors[i];
    if (
      !expected ||
      !actual ||
      actual.collectionPath !== expected.collectionPath ||
      actual.index !== expected.index ||
      actual.key !== expected.key
    ) {
      return false;
    }
  }
  return true;
}

function isClientEnvironment(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined';
}

function isElementDisabled(element: HTMLElement): boolean {
  if ('disabled' in element && (element as HTMLInputElement).disabled === true) return true;
  if (element.getAttribute('aria-disabled') === 'true') return true;
  if (typeof element.closest === 'function' && element.closest('fieldset[disabled]') !== null) {
    return true;
  }
  return false;
}

function isElementHidden(element: HTMLElement): boolean {
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  if (typeof element.closest === 'function' && element.closest('[hidden], [inert]') !== null) {
    return true;
  }
  const view = element.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    const style = view.getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
  }
  return false;
}

function isElementFocusable(element: HTMLElement): boolean {
  if (typeof element.focus !== 'function') return false;
  if (element.isConnected === false) return false;
  if (isElementDisabled(element) || isElementHidden(element)) return false;
  return true;
}

function tryFocusElement(element: HTMLElement): boolean {
  let focused = false;
  try {
    element.focus();
    focused = element.ownerDocument?.activeElement === element;
  } catch {
    return false;
  }
  if (!focused) return false;
  if (typeof element.scrollIntoView === 'function') {
    try {
      element.scrollIntoView({ block: 'nearest', behavior: 'auto' });
    } catch {
      // Ignore environments without scrollIntoView options support.
    }
  }
  return true;
}

/**
 * Owner-scoped validation-to-focus controller for `@welltaut/react`.
 *
 * Tracks mounted primary focusable targets by canonical path without global registries or document-wide DOM queries,
 * enforces structural row identity across sparse and nested collections, and handles single-slot deferred focus
 * requests safely.
 */
export class WtFocusController {
  private readonly targets = new Map<string, RegisteredTarget>();
  private readonly mountedFields = new Map<string, Set<MountedFieldToken>>();
  private engine: WtEngine | null = null;
  private ownerGeneration = 0;
  private observedSchemaRevision = 0;
  private pending: PendingFocusRequest | null = null;
  private attached = false;
  private disposed = false;
  private programmaticFocus = false;
  private unsubAdapter: (() => void) | null = null;
  private unsubCompile: (() => void) | null = null;
  private listeningDoc: Document | null = null;

  private readonly onUserIntent = (): void => {
    if (this.programmaticFocus) return;
    if (this.pending?.armed) {
      this.cancelFocusRequest();
    }
  };

  attach(engine: WtEngine, onCompile?: () => void): void {
    this.disposed = false;
    if (this.engine !== engine) {
      this.ownerGeneration += 1;
      if (this.engine !== null) {
        this.targets.clear();
        this.mountedFields.clear();
      } else {
        for (const [path, target] of this.targets) {
          if (target.engine !== undefined && target.engine !== engine) {
            this.targets.delete(path);
          } else {
            target.ownerGeneration = this.ownerGeneration;
          }
        }
        for (const [path, entries] of this.mountedFields) {
          for (const entry of entries) {
            if (entry.engine !== undefined && entry.engine !== engine) {
              entries.delete(entry);
            } else {
              entry.ownerGeneration = this.ownerGeneration;
            }
          }
          if (entries.size === 0) this.mountedFields.delete(path);
        }
      }
      this.pending = null;
      this.detachIntentListeners();
    }
    this.detachEngineListeners();
    this.engine = engine;
    this.attached = true;
    this.observedSchemaRevision = engine.getSchemaRevision();
    this.unsubAdapter = subscribeAdapter(engine, () => {
      if (this.engine === engine && this.attached) this.revalidatePending();
    });
    this.unsubCompile = engine.subscribeToCompiles(() => {
      if (this.engine !== engine || !this.attached) return;
      this.observedSchemaRevision = engine.getSchemaRevision();
      this.cancelFocusRequest();
      onCompile?.();
    });
  }

  detach(engine: WtEngine): void {
    if (this.engine !== engine) return;
    this.attached = false;
    this.cancelFocusRequest();
    this.detachEngineListeners();
  }

  dispose(): void {
    this.disposed = true;
    this.attached = false;
    this.ownerGeneration += 1;
    this.cancelFocusRequest();
    this.detachEngineListeners();
    this.targets.clear();
    this.mountedFields.clear();
    this.engine = null;
  }

  registerFieldMount(path: string, engine?: WtEngine): () => void {
    if (this.disposed || !path) return () => {};
    if (engine !== undefined && this.engine !== null && this.engine !== engine) {
      return () => {};
    }
    const entry: MountedFieldToken = {
      token: Symbol(),
      engine: engine ?? this.engine ?? undefined,
      ownerGeneration: this.ownerGeneration,
    };
    let set = this.mountedFields.get(path);
    if (!set) {
      set = new Set();
      this.mountedFields.set(path, set);
    }
    set.add(entry);
    return () => {
      const current = this.mountedFields.get(path);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0) this.mountedFields.delete(path);
    };
  }

  registerTarget(path: string, element: HTMLElement | null, engine?: WtEngine): () => void {
    if (this.disposed || !element || !path) return () => {};
    if (engine !== undefined && this.engine !== null && this.engine !== engine) {
      return () => {};
    }
    const token = Symbol();
    const boundEngine = engine ?? this.engine ?? undefined;
    this.targets.set(path, {
      token,
      element,
      engine: boundEngine,
      ownerGeneration: this.ownerGeneration,
    });
    this.tryFulfillPending(path, element, boundEngine);
    return () => {
      if (this.targets.get(path)?.token === token) {
        this.targets.delete(path);
      }
    };
  }

  requestFocus(path: string): FocusRequestResult {
    // Every new request supersedes any prior pending request, including unavailable ones.
    this.cancelFocusRequest();
    if (!isClientEnvironment() || this.disposed || !this.attached || !this.engine) {
      return 'unavailable';
    }
    const engine = this.engine;
    const identity = captureIdentity(engine, path);
    if (!identity) return 'unavailable';

    const registered = this.targets.get(path);
    if (
      registered &&
      registered.ownerGeneration === this.ownerGeneration &&
      (registered.engine === undefined || registered.engine === engine)
    ) {
      if (!isElementFocusable(registered.element)) return 'unavailable';
      this.programmaticFocus = true;
      try {
        return tryFocusElement(registered.element) ? 'focused' : 'unavailable';
      } finally {
        this.programmaticFocus = false;
      }
    }

    // Mounted without a registered focus target is unavailable, not temporarily unmounted.
    if (this.isFieldMounted(path, engine)) {
      return 'unavailable';
    }

    const request: PendingFocusRequest = {
      path,
      identity,
      ownerGeneration: this.ownerGeneration,
      observedSchemaRevision: this.observedSchemaRevision,
      armed: false,
    };
    this.pending = request;
    this.attachIntentListeners();
    queueMicrotask(() => {
      if (this.pending === request) request.armed = true;
    });
    return 'pending';
  }

  cancelFocusRequest(): void {
    this.pending = null;
    this.detachIntentListeners();
  }

  revalidatePending(): void {
    const req = this.pending;
    if (!req) return;
    if (
      this.disposed ||
      !this.attached ||
      !this.engine ||
      req.ownerGeneration !== this.ownerGeneration ||
      req.observedSchemaRevision !== this.observedSchemaRevision ||
      !matchesIdentity(this.engine, req.identity)
    ) {
      this.cancelFocusRequest();
    }
  }

  private isFieldMounted(path: string, engine: WtEngine): boolean {
    const entries = this.mountedFields.get(path);
    if (!entries) return false;
    for (const entry of entries) {
      if (entry.ownerGeneration === this.ownerGeneration && (entry.engine === undefined || entry.engine === engine)) {
        return true;
      }
    }
    return false;
  }

  private tryFulfillPending(path: string, element: HTMLElement, targetEngine: WtEngine | undefined): void {
    const req = this.pending;
    if (!req || req.path !== path) return;
    // Ignore targets from a different engine without cancelling the active owner's request.
    if (targetEngine !== undefined && this.engine !== null && targetEngine !== this.engine) {
      return;
    }
    // Clear before focusing so reentrant handlers can never fulfill the same request twice.
    this.cancelFocusRequest();
    if (
      !isClientEnvironment() ||
      this.disposed ||
      !this.attached ||
      !this.engine ||
      req.ownerGeneration !== this.ownerGeneration ||
      req.observedSchemaRevision !== this.observedSchemaRevision ||
      !matchesIdentity(this.engine, req.identity) ||
      !isElementFocusable(element)
    ) {
      return;
    }
    this.programmaticFocus = true;
    try {
      tryFocusElement(element);
    } finally {
      this.programmaticFocus = false;
    }
  }

  private detachEngineListeners(): void {
    this.unsubAdapter?.();
    this.unsubAdapter = null;
    this.unsubCompile?.();
    this.unsubCompile = null;
  }

  private attachIntentListeners(): void {
    if (!isClientEnvironment() || this.listeningDoc === document) return;
    this.detachIntentListeners();
    this.listeningDoc = document;
    document.addEventListener('pointerdown', this.onUserIntent, true);
    document.addEventListener('keydown', this.onUserIntent, true);
  }

  private detachIntentListeners(): void {
    if (!this.listeningDoc) return;
    this.listeningDoc.removeEventListener('pointerdown', this.onUserIntent, true);
    this.listeningDoc.removeEventListener('keydown', this.onUserIntent, true);
    this.listeningDoc = null;
  }
}
