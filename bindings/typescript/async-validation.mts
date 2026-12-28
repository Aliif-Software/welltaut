import type { AsyncRequest, Input, Session, ValidationResult } from './calculate.mjs';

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
  controller: AbortController;
  debounce?: ReturnType<typeof setTimeout>;
  timeout?: ReturnType<typeof setTimeout>;
  promise: Promise<ValidationResult>;
  resolve: (value: ValidationResult) => void;
  reject: (reason: unknown) => void;
};

function neutral(path: string): ValidationResult {
  return { path, valid: true, errors: [], warnings: [] };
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
  readonly #session: Session;
  readonly #detach: () => void;
  readonly #validators = new Map<string, AsyncValidator[]>();
  readonly #pending = new Map<string, Pending>();
  readonly #debounce: number;
  readonly #timeout: number;
  #destroyed = false;

  constructor(session: Session, options: AsyncOptions = {}) {
    this.#session = session;
    this.#debounce = delay('debounceMs', options.debounceMs ?? 300);
    this.#timeout = delay('timeoutMs', options.timeoutMs ?? 5000);
    this.#detach = session.onRevision((revision) => {
      if (revision === null) this.#close(false);
      else if (this.#pending.size) {
        const { pending } = send(session, { type: 'inspect' });
        for (const [path, job] of [...this.#pending]) {
          if (pending[path] !== job.ticket) this.#abandon(path, job);
        }
      }
    });
  }

  registerAsyncValidator(path: string, validator: AsyncValidator): void {
    if (this.#destroyed) return;
    send(this.#session, { type: 'register', path });
    this.#validators.set(path, [...(this.#validators.get(path) ?? []), validator]);
    this.#abandon(path, this.#pending.get(path));
  }

  async validateAsync(path: string, value: Input): Promise<ValidationResult> {
    if (this.#destroyed) return neutral(path);
    const input = structuredClone(value);
    const { ticket } = send(this.#session, { type: 'begin', path, value: input });
    const previous = this.#pending.get(path);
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
    const job: Pending = { ticket, controller: new AbortController(), promise, resolve, reject };
    this.#pending.set(path, job);
    job.debounce = setTimeout(() => void this.#run(path, input, job), this.#debounce);
    // Aborting the preceding request can itself trigger a newer request.
    this.#abandon(path, previous);
    return promise;
  }

  async #run(path: string, value: Input, job: Pending): Promise<void> {
    if (this.#pending.get(path) !== job) return;
    if (this.#timeout > 0)
      job.timeout = setTimeout(() => {
        this.#finish(path, job, ['Async validation timed out']);
        job.controller.abort();
      }, this.#timeout);
    const errors: string[] = [];
    for (const validator of this.#validators.get(path) ?? []) {
      if (this.#pending.get(path) !== job) return;
      try {
        const result = await validator({ path, value: structuredClone(value), signal: job.controller.signal });
        if (result.valid !== true) errors.push(result.message ?? 'Async validation failed');
      } catch (error) {
        errors.push('Async validation error: ' + String(error));
      }
    }
    this.#finish(path, job, errors);
  }

  #finish(path: string, job: Pending, errors: string[]): void {
    if (this.#pending.get(path) !== job) return;
    this.#clear(path, job);
    try {
      const response = send(this.#session, { type: 'resolve', path, ticket: job.ticket, errors });
      job.resolve(response.accepted ? response.result : neutral(path));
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
    if (this.#pending.get(path) === job) this.#pending.delete(path);
  }

  #abandon(path: string, job: Pending | undefined): void {
    if (!job) return;
    this.#clear(path, job);
    job.resolve(neutral(path));
    job.controller.abort();
  }

  cancelPendingValidation(path: string): void {
    if (this.#destroyed) return;
    send(this.#session, { type: 'cancel', path });
    this.#abandon(path, this.#pending.get(path));
  }

  cancelAllPending(): void {
    if (this.#destroyed) return;
    const paths = new Set([...this.#pending.keys(), ...this.getResolvedResults().map((r) => r.path)]);
    for (const path of paths) this.cancelPendingValidation(path);
  }

  getPendingPaths(): readonly string[] {
    return [...this.#pending.keys()];
  }
  getResolvedResults(): readonly ValidationResult[] {
    return this.#destroyed ? [] : send(this.#session, { type: 'inspect' }).resolved;
  }
  async waitForPending(): Promise<readonly ValidationResult[]> {
    while (this.#pending.size) await Promise.all([...this.#pending.values()].map((job) => job.promise));
    return this.getResolvedResults();
  }

  #close(live: boolean): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    this.#detach();
    try {
      if (live) {
        for (const path of this.#validators.keys()) send(this.#session, { type: 'unregister', path });
        for (const [path, job] of this.#pending) {
          if (!this.#validators.has(path)) send(this.#session, { type: 'cancel', path, ticket: job.ticket });
        }
      }
    } finally {
      for (const [path, job] of [...this.#pending]) this.#abandon(path, job);
      this.#validators.clear();
    }
  }
  destroy(): void {
    this.#close(true);
  }
}
