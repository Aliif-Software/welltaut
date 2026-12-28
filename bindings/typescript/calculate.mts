import type { Calculation, Command, FunctionCommand, Result, Runtime, Session, SessionResult } from './protocol.mjs';

export type * from './protocol.mjs';

interface EngineExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  blood_alloc(size: number, alignment: number): number;
  blood_free(ptr: number, size: number): void;
  wt_calculate_v1(input: number, length: number, output: number, capacity: number): number;
  wt_session_create_v1(): bigint;
  wt_session_submit_v1(handle: bigint, input: number, length: number): number;
  wt_session_take_v1(handle: bigint, output: number, capacity: number): number;
  wt_session_dispose_v1(handle: bigint): number;
}

const maxRequest = 1_048_576;
export const maxSessionBytes = 128 * 1024 * 1024;
const maxResponse = 4_194_304;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function encode(request: Calculation | Command | FunctionCommand, limit = maxRequest): Uint8Array {
  const json = JSON.stringify(request, (_key, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('Expected a finite input');
    if (v === undefined || typeof v === 'symbol' || typeof v === 'function')
      throw new TypeError('Expected a JSON value');
    return v;
  });
  const input = encoder.encode(json);
  if (input.length > limit) throw new RangeError('Request exceeds ' + limit + ' bytes');
  return input;
}

export function createRuntime(module: WebAssembly.Module): Runtime {
  const wasm = new WebAssembly.Instance(module).exports as EngineExports;
  for (const name of [
    'blood_alloc',
    'blood_free',
    'wt_calculate_v1',
    'wt_session_create_v1',
    'wt_session_submit_v1',
    'wt_session_take_v1',
    'wt_session_dispose_v1',
  ]) {
    if (typeof wasm[name] !== 'function') throw new TypeError('Missing WASM export ' + name);
  }
  if (typeof wasm.__wasm_call_ctors === 'function') wasm.__wasm_call_ctors();

  function scratch<T>(size: number, use: (ptr: number) => T): T {
    const ptr = wasm.blood_alloc(size, 16) >>> 0;
    if (!ptr) throw new Error('WASM allocation failed');
    try {
      return use(ptr);
    } finally {
      wasm.blood_free(ptr, size);
    }
  }

  // Calls may grow linear memory and detach all previously created views.
  function bytes(ptr: number, size: number): Uint8Array {
    return new Uint8Array(wasm.memory.buffer, ptr, size);
  }

  function calculate(request: Calculation): Result {
    const input = encode(request);
    let capacity = Math.max(4096, input.length);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = scratch(input.length + capacity, (ptr) => {
        bytes(ptr, input.length).set(input);
        const output = ptr + input.length;
        const n = wasm.wt_calculate_v1(ptr, input.length, output, capacity);
        if (n < -capacity && n >= -maxResponse) return -n;
        if (n <= 0 || n > capacity) throw new RangeError('Invalid calculation response size');
        return JSON.parse(decoder.decode(bytes(output, n))) as Result;
      });
      if (typeof result !== 'number') return result;
      capacity = result;
    }
    throw new Error('Response size changed during retry');
  }

  function createSession(): Session {
    const handle = wasm.wt_session_create_v1();
    if (!handle) throw new Error('Cannot allocate session');
    return createTransportSession(
      (input) => {
        const n = scratch(input.length, (ptr) => {
          bytes(ptr, input.length).set(input);
          return wasm.wt_session_submit_v1(handle, ptr, input.length);
        });
        if (n <= 0 || n > maxSessionBytes) throw new RangeError('Invalid session response size');
        return scratch(n, (ptr) => {
          if (wasm.wt_session_take_v1(handle, ptr, n) !== n) throw new Error('Cannot retrieve session result');
          return decoder.decode(bytes(ptr, n));
        });
      },
      () => {
        if (wasm.wt_session_dispose_v1(handle) !== 1) throw new Error('Invalid session handle');
      },
    );
  }

  return { calculate, createSession };
}

export function createCalculator(module: WebAssembly.Module): Runtime['calculate'] {
  return createRuntime(module).calculate;
}

/** Adapt a synchronous UTF-8 command transport. An exchange owns its response until it returns. */
export function createTransportSession(exchange: (input: Uint8Array) => string, release: () => void): Session {
  let disposed = false;
  let revision = 0;
  const observers = new Set<(revision: number | null) => void>();
  function notify(next: number | null) {
    for (const observer of [...observers]) {
      try {
        observer(next);
      } catch (error) {
        console.error('Session observer failed', error);
      }
    }
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    notify(null);
    observers.clear();
    release();
  }
  return {
    onRevision(listener) {
      if (disposed) throw new Error('Session is disposed');
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
    execute<C extends Command | FunctionCommand>(command: C): SessionResult<C> {
      if (disposed) throw new Error('Session is disposed');
      const input = encode(command, maxSessionBytes);
      try {
        const response = JSON.parse(exchange(input)) as SessionResult<C>;
        if (response.ok && response.revision !== revision) {
          revision = response.revision;
          notify(revision);
        }
        return response;
      } catch (error) {
        // The command may have committed. Never repeat it to recover a lost reply.
        dispose();
        throw error;
      }
    },
    dispose,
  };
}
