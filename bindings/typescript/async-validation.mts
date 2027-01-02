import type { AsyncRequest, Input, Session, ValidationResult } from './calculate.mjs';
import { type ChangeSet } from './engine.mts';
import { cloneData, immutable, sameData } from './immutable.mts';
import { internalHost } from './lifecycle.mts';
import { request } from './request.mts';
import type { WtValidation } from './validation.mjs';

export interface AsyncValidationRequest {
  path: string;
  value: Input;
  signal: AbortSignal;
}
export interface AsyncValidationResponse {
  path: string;
  valid: boolean;
  message?: string;
}
export type AsyncValidator = (request: AsyncValidationRequest) => Promise<AsyncValidationResponse>;
export interface AsyncOptions {
  debounceMs?: number;
  timeoutMs?: number;
}

type Pending = {
  ticket: number;
  input: Input;
  controller: AbortController;
  debounce?: ReturnType<typeof setTimeout>;
  timeout?: ReturnType<typeof setTimeout>;
  promise: Promise<ValidationResult>;
  resolve: (value: ValidationResult) => void;
  reject: (reason: unknown) => void;
};

// EventTarget reports listener exceptions outside abort()'s call stack.
// Guard callbacks on this request's real signal so fetch still accepts it.
function validationController(report: (error: unknown) => void) {
  const controller = new AbortController();
  const signal = controller.signal;
  const wrappers = new WeakMap<EventListenerOrEventListenerObject, EventListener>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  function guard(listener: EventListenerOrEventListenerObject) {
    let wrapper = wrappers.get(listener);
    if (!wrapper) {
      wrapper = (event) => {
        try {
          const outcome: unknown =
            typeof listener === 'function' ? listener.call(signal, event) : listener.handleEvent(event);
          if (outcome) void Promise.resolve(outcome).catch(report);
        } catch (error) {
          report(error);
        }
      };
      wrappers.set(listener, wrapper);
    }
    return wrapper;
  }
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) =>
    add(
      type,
      type === 'abort' && listener && (typeof listener === 'function' || typeof listener === 'object')
        ? guard(listener)
        : listener,
      options,
    );
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => remove(type, type === 'abort' && listener ? (wrappers.get(listener) ?? listener) : listener, options);
  let property: AbortSignal['onabort'] = null;
  const dispatch = (event: Event) => property?.call(signal, event);
  Object.defineProperty(signal, 'onabort', {
    configurable: true,
    get: () => property,
    set: (next: AbortSignal['onabort']) => {
      if (!property && next) add('abort', guard(dispatch));
      if (property && !next) remove('abort', guard(dispatch));
      property = next;
    },
  });
  return controller;
}

function neutral(path: string): ValidationResult {
  return immutable({ path, valid: true, errors: [], warnings: [] });
}

function delay(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 2_147_483_647)
    throw new RangeError(name + ' must be a non-negative timer delay');
  return value;
}

function send<T extends AsyncRequest>(session: Session, asyncValidation: T) {
  const result = session.execute({ asyncValidation });
  if (!result.ok) throw Object.assign(new Error(result.code), result);
  return result;
}

/** Blood owns request identity and evidence. The host owns timers, abort signals and application callbacks. */
export class AsyncValidationService {
  readonly coreEvidence = true;
  readonly #owner?: WtValidation;
  readonly #session: Session;
  readonly #resolved = new Set<string>();
  readonly #epochs = new Map<string, number>();
  readonly #detach: () => void;
  readonly #validators = new Map<string, AsyncValidator[]>();
  private readonly pendingValidations = new Map<string, Pending>();
  readonly #debounce: number;
  readonly #timeout: number;
  #destroyed = false;

  constructor(host: Session | WtValidation, options: AsyncOptions = {}) {
    if ('session' in host) host.engine.assertWritable();
    const session = 'session' in host ? host.session : host;
    this.#session = session;
    this.#debounce = delay('debounceMs', options.debounceMs ?? 300);
    this.#timeout = delay('timeoutMs', options.timeoutMs ?? 5000);
    if ('session' in host) this.#owner = host;
    this.#detach = session.onRevision((revision) => {
      if (revision === null) this.#close(false);
      else if (!this.#owner) this.reconcile();
    });
    if (this.#owner)
      this.#owner.engine.stageEffect(
        () => {
          if (!this.#destroyed) this.#owner?.setAsyncValidationSource(this);
        },
        () => this.#close(false),
      );
  }

  reconcile() {
    if (this.#destroyed || (!this.pendingValidations.size && !this.#resolved.size)) return false;
    const { pending, resolved } = send(this.#session, { type: 'inspect' });
    const current = new Set(resolved.map((result) => result.path));
    let changed = false;
    for (const path of this.#resolved) {
      if (current.has(path)) continue;
      this.#advance(path);
      changed = true;
    }
    const pendingJobs = [...this.pendingValidations];
    for (const [path, job] of pendingJobs) {
      if (pending[path] === job.ticket) continue;
      this.#advance(path);
      this.#abandon(path, job);
      changed = true;
    }
    return changed;
  }

  getPathEpoch(path: string) {
    return this.#epochs.get(path) ?? 0;
  }
  #advance(path: string) {
    this.#resolved.delete(path);
    this.#epochs.set(path, this.getPathEpoch(path) + 1);
  }
  #assertWritable() {
    const engine = this.#owner?.engine;
    engine?.assertWritable();
    engine?.[internalHost].adapters?.assertWritable(this.#owner);
  }
  #notify(path: string, results = false) {
    if (!this.#destroyed) this.#owner?.notifyStatus(results, [path]);
  }

  registerAsyncValidator(path: string, validator: AsyncValidator): void {
    if (this.#destroyed) return;
    this.#assertWritable();
    if (this.#owner?.engine.isInTransaction()) {
      this.#owner.engine.stageEffect(() => this.registerAsyncValidator(path, validator));
      return;
    }
    send(this.#session, { type: 'register', path });
    this.#validators.set(path, [...(this.#validators.get(path) ?? []), validator]);
    this.#advance(path);
    this.#abandon(path, this.pendingValidations.get(path));
    this.#notify(path);
  }

  validateAsync(path: string, value: Input): Promise<ValidationResult> {
    this.#assertWritable();
    return this.#validate(path, value);
  }

  async #validate(path: string, value: Input): Promise<ValidationResult> {
    if (this.#destroyed) return neutral(path);
    const input = cloneData(value);
    const engine = this.#owner?.engine;
    if (engine?.isInTransaction()) {
      engine.assertWritable();
      const field = request(engine.readSession, { lookup: path }).field;
      if (!field?.visible) return neutral(path);
      const before = engine.explain(path).value;
      return new Promise((resolve, reject) => {
        const discard = () => resolve(neutral(path));
        engine.stageEffect(() => {
          if (this.#destroyed) return discard();
          try {
            const current = request(this.#session, { lookup: path }).field;
            if (!current?.visible || !sameData(field.ancestors, current.ancestors)) return discard();
            const after = engine.getBlackboard().get(path);
            if (after?.kind === 'error') return discard();
            if (!sameData(before, after?.value) && !sameData(input, after?.value)) return discard();
            resolve(this.validateAsync(path, input));
          } catch (error) {
            reject(error);
          }
        }, discard);
      });
    }
    const cleared = this.#resolved.has(path);
    const { ticket } = send(this.#session, { type: 'begin', path, value: input });
    this.#advance(path);
    const previous = this.pendingValidations.get(path);
    if (ticket === null) {
      this.#abandon(path, previous);
      return neutral(path);
    }
    let resolve!: Pending['resolve'];
    let reject!: Pending['reject'];
    const promise = new Promise<ValidationResult>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const job: Pending = {
      ticket,
      input,
      controller: validationController((error) => this.#reportAbortError(error)),
      promise,
      resolve,
      reject,
    };
    this.pendingValidations.set(path, job);
    job.debounce = setTimeout(() => void this.#run(path, input, job), this.#debounce);
    // Aborting the preceding request can itself trigger a newer request.
    this.#abandon(path, previous);
    if (this.pendingValidations.get(path) === job) this.#notify(path, cleared);
    return promise;
  }

  #reportAbortError(error: unknown): void {
    const message = 'Async validation abort listener failed';
    if (this.#owner) this.#owner.engine.logError(message, error);
    else {
      try {
        console.error(message, error);
      } catch {
        /* Cleanup must survive a throwing logger. */
      }
    }
  }

  async #run(path: string, value: Input, job: Pending): Promise<void> {
    if (this.pendingValidations.get(path) !== job) return;
    if (this.#timeout > 0)
      job.timeout = setTimeout(() => {
        try {
          job.controller.abort();
        } catch (error) {
          this.#reportAbortError(error);
        }
        this.#finish(path, job, ['Async validation timed out']);
      }, this.#timeout);
    const errors: string[] = [];
    for (const validator of this.#validators.get(path) ?? []) {
      if (this.pendingValidations.get(path) !== job) return;
      try {
        const result = await validator({ path, value: cloneData(value), signal: job.controller.signal });
        if (result.valid !== true) errors.push(result.message ?? 'Async validation failed');
      } catch (error) {
        errors.push('Async validation error: ' + String(error));
      }
    }
    this.#finish(path, job, errors);
  }

  #finish(path: string, job: Pending, errors: string[]): void {
    if (this.pendingValidations.get(path) !== job) return;
    this.#clear(path, job);
    try {
      const context = this.#owner?.candidateContext(path, job.input);
      const response = send(this.#session, {
        type: 'resolve',
        path,
        ticket: job.ticket,
        errors,
        ...(context ? { context } : {}),
      });
      job.resolve(response.accepted ? immutable(response.result) : neutral(path));
      if (response.accepted) {
        this.#resolved.add(path);
        this.#notify(path, true);
      }
    } catch (error) {
      try {
        send(this.#session, { type: 'cancel', path, ticket: job.ticket });
      } catch {
        /* A failed transport can close the session. */
      }
      job.reject(error);
    }
  }

  #clear(path: string, job: Pending): void {
    clearTimeout(job.debounce);
    clearTimeout(job.timeout);
    if (this.pendingValidations.get(path) === job) this.pendingValidations.delete(path);
  }

  #abandon(path: string, job: Pending | undefined): void {
    if (!job) return;
    this.#clear(path, job);
    job.resolve(neutral(path));
    try {
      job.controller.abort();
    } catch (error) {
      this.#reportAbortError(error);
    }
  }

  #cancel(path: string) {
    send(this.#session, { type: 'cancel', path });
    this.#advance(path);
    this.#abandon(path, this.pendingValidations.get(path));
  }
  cancelPendingValidation(path: string): void {
    if (this.#destroyed) return;
    this.#assertWritable();
    const engine = this.#owner?.engine;
    if (engine?.isInTransaction()) return engine.stageEffect(() => this.cancelPendingValidation(path));
    const resolved = this.#resolved.has(path);
    if (!resolved && !this.pendingValidations.has(path)) return;
    this.#cancel(path);
    this.#notify(path, resolved);
  }
  cancelAllPending(): void {
    if (this.#destroyed) return;
    this.#assertWritable();
    const engine = this.#owner?.engine;
    if (engine?.isInTransaction()) return engine.stageEffect(() => this.cancelAllPending());
    const resolved = this.getResolvedResults();
    const paths = new Set([...this.pendingValidations.keys(), ...resolved.map((result) => result.path)]);
    for (const path of paths) this.#cancel(path);
    if (paths.size) this.#owner?.notifyStatus(resolved.length > 0, paths);
  }
  invalidateForChangeSet(change: ChangeSet) {
    this.#assertWritable();
    const paths = new Set([
      ...Object.keys(change.changes),
      ...Object.keys(change.errors),
      ...Object.keys(change.visibilityChanges),
      ...change.deletedPaths,
    ]);
    for (const path of paths) this.cancelPendingValidation(path);
  }

  getPendingPaths(): readonly string[] {
    return Object.freeze([...this.pendingValidations.keys()]);
  }
  getResolvedResults(): readonly ValidationResult[] {
    return immutable(this.#destroyed ? [] : send(this.#session, { type: 'inspect' }).resolved);
  }
  async waitForPending(): Promise<readonly ValidationResult[]> {
    while (this.pendingValidations.size)
      await Promise.all([...this.pendingValidations.values()].map((job) => job.promise));
    return this.getResolvedResults();
  }

  #close(live: boolean): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#detach();
    try {
      if (live) {
        for (const path of this.#validators.keys()) send(this.#session, { type: 'unregister', path });
        for (const [path, job] of this.pendingValidations) {
          if (!this.#validators.has(path)) send(this.#session, { type: 'cancel', path, ticket: job.ticket });
        }
      }
    } finally {
      const pendingJobs = [...this.pendingValidations];
      for (const [path, job] of pendingJobs) this.#abandon(path, job);
      this.#validators.clear();
      this.#resolved.clear();
      this.#epochs.clear();
      this.#owner?.clearAsyncValidationSource(this);
    }
  }
  destroy(): void {
    if (this.#destroyed) return;
    this.#assertWritable();
    const engine = this.#owner?.engine;
    if (engine?.isInTransaction()) return engine.stageEffect(() => this.destroy());
    // The validation owner may dispose us from its own session close listener.
    this.#close(!this.#session.closed);
  }
}
