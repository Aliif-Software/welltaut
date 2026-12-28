import type { Action } from './engine-options.mjs';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';

export function plainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

interface Deferred {
  readonly value: Action;
  readonly malformed: boolean;
}

/** Reserve capacity before reading user properties. Keep one allowance for the whole drain. */
export class DispatchQueue {
  readonly #items: Deferred[] = [];
  readonly #limit: number;
  #reserved = 0;
  #draining = false;

  constructor(limit: number) {
    this.#limit = limit;
  }

  add(action: Action) {
    if (this.#reserved >= this.#limit) throw new WtProtocolError('REENTRANT_TRANSACTION');
    this.#reserved++;
    try {
      const malformed =
        !plainRecord(action) || ('type' in action && action.type === 'PATCH_METADATA' && !plainRecord(action.payload));
      const copy = cloneData(action);
      if (plainRecord(action)) {
        for (const key of Object.getOwnPropertyNames(action)) {
          if (!Object.hasOwn(copy, key))
            Object.defineProperty(copy, key, { value: cloneData(Reflect.get(action, key)), enumerable: true });
        }
      }
      this.#items.push({ value: copy, malformed });
    } catch (error) {
      this.#reserved--;
      throw error;
    }
  }

  /** A failing observer cannot leave partial edits in the delivery queue. */
  invoke(run: () => void) {
    const start = this.#items.length;
    const reserved = this.#reserved;
    try {
      run();
    } catch (error) {
      if (this.#items.length > start) {
        this.#items.length = start;
        this.#reserved = reserved;
      }
      throw error;
    }
  }

  drain(run: (value: Action) => void, failed: (action: Action, error: unknown) => void) {
    if (this.#draining || !this.#items.length) return;
    this.#draining = true;
    try {
      for (const entry of this.#items) {
        try {
          if (entry.malformed) throw new WtProtocolError('WT_INVALID_COMMAND');
          run(entry.value);
        } catch (error) {
          failed(entry.value, error);
        }
      }
    } finally {
      this.#draining = false;
      this.clear();
    }
  }

  clear() {
    this.#items.length = 0;
    this.#reserved = 0;
  }
}
