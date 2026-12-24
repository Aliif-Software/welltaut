import type { WtEngine } from '@welltaut/core';
import { lookupAdapterField, subscribeAdapter, type AdapterRowAncestor } from '@welltaut/core/adapter';

export { canClearNumericEdit, createNumericTransfer, hasDecimalSyntax, parseNumericEdit } from './numeric-edit';
export { serializeOptionArray } from './option-key';

type FocusRequestResult = 'focused' | 'pending' | 'unavailable';

interface FocusIdentity {
  readonly path: string;
  readonly ancestors: readonly AdapterRowAncestor[];
}

interface PendingFocusRequest {
  readonly path: string;
  readonly identity: FocusIdentity;
  readonly ownerGeneration: number;
  readonly compileRevision: number;
  armed: boolean;
}

interface RegisteredTarget extends MountedFieldToken {
  readonly element: HTMLElement;
}

interface MountedFieldToken {
  readonly token: symbol;
  engine: WtEngine | undefined;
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
  const field = captureIdentity(engine, identity.path);
  if (!field) return false;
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
  if ('disabled' in element && element.disabled === true) return true;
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

/** Manages one form’s focus targets and single pending request, including collection row identity. */
export class FocusSession {
  private readonly targets = new Map<string, RegisteredTarget>();
  private readonly mountedFields = new Map<string, Set<MountedFieldToken>>();
  private engine: WtEngine | null = null;
  private ownerGeneration = 0;
  private pending: PendingFocusRequest | null = null;
  private attached = false;
  private disposed = false;
  private programmaticFocus = false;
  private unsubAdapter: (() => void) | null = null;
  private unsubCompile: (() => void) | null = null;
  private onCompile: (() => void) | undefined = undefined;
  private listeningDoc: Document | null = null;

  private readonly onUserIntent = (): void => {
    if (this.programmaticFocus) return;
    if (this.pending?.armed) {
      this.cancelFocusRequest();
    }
  };

  constructor(private readonly isFormDisabled: () => boolean = () => false) {}

  /** A live engine swap migrates mounted DOM registrations while cancelling pending requests. */
  syncOwner(engine: WtEngine | null): void {
    if (this.disposed || this.engine === engine) return;
    if (this.engine && engine) {
      this.ownerGeneration += 1;
      this.cancelFocusRequest();
      const onCompile = this.onCompile;
      const wasAttached = this.attached;
      this.detachEngineListeners();
      for (const [path, target] of this.targets) {
        if (target.element.isConnected === false) {
          this.targets.delete(path);
          continue;
        }
        target.engine = engine;
        target.ownerGeneration = this.ownerGeneration;
      }
      for (const [path, entries] of this.mountedFields) {
        for (const entry of entries) {
          entry.engine = engine;
          entry.ownerGeneration = this.ownerGeneration;
        }
        if (entries.size === 0) this.mountedFields.delete(path);
      }
      this.engine = engine;
      if (wasAttached) this.connect(engine, onCompile);
      return;
    }
    if (engine) {
      this.adoptRegistrations(engine);
      this.connect(engine);
      return;
    }
    this.clearOwner();
  }

  /** React refs can mount before the first effect and survive a detach/reattach of the same owner. */
  attach(engine: WtEngine, onCompile?: () => void): void {
    this.disposed = false;
    if (this.engine === engine) {
      this.detachEngineListeners();
    } else if (this.engine) {
      this.clearOwner();
    } else {
      this.adoptRegistrations(engine);
    }
    this.connect(engine, onCompile);
  }

  private adoptRegistrations(engine: WtEngine): void {
    for (const [path, target] of this.targets) {
      if ((target.engine !== undefined && target.engine !== engine) || target.element.isConnected === false) {
        this.targets.delete(path);
      }
    }
    for (const [path, entries] of this.mountedFields) {
      for (const entry of entries) {
        if (entry.engine !== undefined && entry.engine !== engine) entries.delete(entry);
      }
      if (entries.size === 0) this.mountedFields.delete(path);
    }
  }

  private connect(engine: WtEngine, onCompile?: () => void): void {
    this.engine = engine;
    this.attached = true;
    this.onCompile = onCompile;
    this.unsubAdapter = subscribeAdapter(engine, () => {
      if (this.engine === engine && this.attached) this.revalidatePending();
    });
    this.unsubCompile = engine.subscribeToCompiles(() => {
      if (this.engine !== engine || !this.attached) return;
      // An earlier compile callback may already have requested focus for the new compilation.
      this.revalidatePending();
      onCompile?.();
    });
  }

  detach(engine: WtEngine): void {
    if (this.engine !== engine) return;
    this.attached = false;
    this.onCompile = undefined;
    this.cancelFocusRequest();
    this.detachEngineListeners();
  }

  dispose(): void {
    this.disposed = true;
    this.clearOwner();
  }

  private clearOwner(): void {
    this.attached = false;
    this.onCompile = undefined;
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
    if (!isClientEnvironment() || this.disposed || !this.attached || !this.engine || this.isFormDisabled()) {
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
      return this.focus(registered.element) ? 'focused' : 'unavailable';
    }

    // Mounted without a registered focus target is unavailable, not temporarily unmounted.
    if (this.isFieldMounted(path, engine)) {
      return 'unavailable';
    }

    const request: PendingFocusRequest = {
      path,
      identity,
      ownerGeneration: this.ownerGeneration,
      compileRevision: engine.getCompileRevision(),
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
    if (this.pending && !this.isCurrent(this.pending)) this.cancelFocusRequest();
  }

  private isCurrent(req: PendingFocusRequest): boolean {
    return (
      !this.disposed &&
      this.attached &&
      this.engine !== null &&
      !this.isFormDisabled() &&
      req.ownerGeneration === this.ownerGeneration &&
      req.compileRevision === this.engine.getCompileRevision() &&
      matchesIdentity(this.engine, req.identity)
    );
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
    if (isClientEnvironment() && this.isCurrent(req)) this.focus(element);
  }

  private focus(element: HTMLElement): boolean {
    if (!isElementFocusable(element)) return false;
    this.programmaticFocus = true;
    try {
      return tryFocusElement(element);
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
