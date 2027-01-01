import { encodeJson, decodeJson } from './array-transport.mts';
import { createCompactTransport, registerCompact } from './compact.mts';
import type { Calculation, Command, FunctionCommand, Result, Runtime, Session, SessionResult } from './protocol.mjs';
import { scalarTransport } from './scalar.mts';
import { instantiate } from './wasm-instance.mts';

export type * from './protocol.mjs';

type EngineExports = typeof import('./wasm-exports.mjs') & WebAssembly.Exports;

const maxRequest = 1_048_576;
export const maxSessionBytes = 128 * 1024 * 1024;
const maxResponse = 4_194_304;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function encode(request: Calculation | Command | FunctionCommand, limit = maxRequest): Uint8Array {
  const json = encodeJson(request);
  const input = encoder.encode(json);
  if (input.length > limit) throw new RangeError('Request exceeds ' + limit + ' bytes');
  return input;
}

function openModule(module: WebAssembly.Module, retire?: () => void) {
  const listeners = new Set<() => void>();
  const { wasm, retired } = instantiate<EngineExports>(module, () => {
    retire?.();
    const pending = Array.from(listeners);
    listeners.clear();
    for (const listener of pending) {
      try {
        listener();
      } catch (error) {
        console.error('Session retire listener failed', error);
      }
    }
  });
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

  function onRetire(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  return { wasm, retired, scratch, bytes, onRetire };
}

type ModuleState = ReturnType<typeof openModule>;

function calculator({ wasm, scratch, bytes }: ModuleState) {
  return function calculate(request: Calculation): Result {
    const input = encode(request);
    let capacity = Math.max(4096, input.length);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = scratch(input.length + capacity, (ptr) => {
        bytes(ptr, input.length).set(input);
        const output = ptr + input.length;
        const n = wasm.wt_calculate_v1(ptr, input.length, output, capacity);
        if (n < -capacity && n >= -maxResponse) return -n;
        if (n <= 0 || n > capacity) throw new RangeError('Invalid calculation response size');
        return decodeJson(decoder.decode(bytes(output, n))) as Result;
      });
      if (typeof result !== 'number') return result;
      capacity = result;
    }
    throw new Error('Response size changed during retry');
  };
}

function sessions({ wasm, retired, scratch, bytes, onRetire }: ModuleState, release?: (bytes: number) => void) {
  // Abandoned sessions should not pin their arena in a long-lived module.
  // Hold only the numeric token. An explicit dispose always releases it now.
  const cleanup =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<bigint>((handle) => {
          if (retired()) return;
          wasm.wt_session_dispose_v1(handle);
          release?.(wasm.memory.buffer.byteLength);
        })
      : undefined;

  const scalar = scalarTransport(wasm);
  const compact = createCompactTransport(wasm);
  function createSession(): Session {
    const handle = wasm.wt_session_create_v1();
    if (!handle) throw new Error('Cannot allocate session');
    function take(n: number) {
      if (n <= 0 || n > maxSessionBytes) throw new RangeError('Invalid session response size');
      return scratch(n, (ptr) => {
        if (wasm.wt_session_take_v1(handle, ptr, n) !== n) throw new Error('Cannot retrieve session result');
        return decoder.decode(bytes(ptr, n));
      });
    }
    const decodePending = (n: number) => decodeJson(take(n)) as SessionResult;
    let setRevision: ((next: number) => void) | undefined;
    let detachRetire: (() => void) | undefined;
    const session: Session = transportSession(
      (input) => {
        const n = scratch(input.length, (ptr) => {
          bytes(ptr, input.length).set(input);
          return wasm.wt_session_submit_v1(handle, ptr, input.length);
        });
        return take(n);
      },
      () => {
        detachRetire?.();
        detachRetire = undefined;
        cleanup?.unregister(session);
        if (retired()) return;
        if (wasm.wt_session_dispose_v1(handle) !== 1) throw new Error('Invalid session handle');
        release?.(wasm.memory.buffer.byteLength);
      },
      scalar && ((command) => scalar(handle, command, decodePending)),
      (update) => {
        setRevision = update;
      },
      retired,
    );
    detachRetire = onRetire?.(() => session.dispose());
    session.reserveSchema = reserveSchema;
    if (compact)
      registerCompact(
        session,
        compact(handle, (next) => setRevision?.(next)),
      );
    cleanup?.register(session, handle, session);
    return session;
  }

  // Incremental page growth during large compiles can repeatedly trigger
  // V8 major GC. Estimate the declaration and expression storage once,
  // reusing existing pages and bounding speculative growth to 160 MiB.
  function reserveSchema(fields: number, rules: number) {
    const target = Math.min(2560, Math.ceil((fields + 4 * rules) / 64));
    if (target < 512) return;
    const extra = target - wasm.memory.buffer.byteLength / 65536;
    if (extra <= 0) return;
    try {
      wasm.memory.grow(extra);
    } catch (error) {
      // A constrained host can still satisfy the actual allocation.
      if (!(error instanceof RangeError)) throw error;
    }
  }

  return { createSession, reserveSchema };
}

// The SDK uses persistent sessions. Keep the one-shot calculation ABI out
// of that entry while sharing one instance when both APIs are requested.
export function createSessionRuntime(
  module: WebAssembly.Module,
  release?: (bytes: number) => void,
  retire?: () => void,
) {
  return sessions(openModule(module, retire), release);
}

export function createRuntime(
  module: WebAssembly.Module,
  release?: (bytes: number) => void,
  retire?: () => void,
): Runtime & { reserveSchema(fields: number, rules: number): void } {
  const state = openModule(module, retire);
  return { calculate: calculator(state), ...sessions(state, release) };
}

export function createCalculator(module: WebAssembly.Module): Runtime['calculate'] {
  return calculator(openModule(module));
}

/** Adapt a synchronous UTF-8 command transport. An exchange owns its response until it returns. */
export function createTransportSession(exchange: (input: Uint8Array) => string, release: () => void): Session {
  return transportSession(exchange, release);
}

function transportSession(
  exchange: (input: Uint8Array) => string,
  release: () => void,
  direct?: (command: Command | FunctionCommand) => SessionResult | undefined,
  attachRevision?: (update: (next: number) => void) => void,
  retired?: () => boolean,
): Session {
  let disposed = false;
  let revision = 0;
  const observers = new Set<(revision: number | null) => void>();
  function notify(next: number | null) {
    if (!observers.size) return;
    const currentObservers = [...observers];
    for (const observer of currentObservers) {
      try {
        observer(next);
      } catch (error) {
        console.error('Session observer failed', error);
      }
    }
  }
  attachRevision?.((next) => {
    if (next !== revision) {
      revision = next;
      notify(revision);
    }
  });
  function dispose() {
    if (disposed) return;
    disposed = true;
    notify(null);
    observers.clear();
    release();
  }
  return {
    get closed() {
      return disposed || !!retired?.();
    },
    onRevision(listener) {
      if (retired?.()) {
        if (!disposed) dispose();
        throw new Error('Session is disposed because the runtime was retired');
      }
      if (disposed) throw new Error('Session is disposed');
      observers.add(listener);
      return () => {
        observers.delete(listener);
      };
    },
    execute<C extends Command | FunctionCommand>(command: C): SessionResult<C> {
      if (retired?.()) {
        if (!disposed) dispose();
        throw new Error('Session is disposed because the runtime was retired');
      }
      if (disposed) throw new Error('Session is disposed');
      let response: SessionResult<C> | undefined;
      try {
        response = direct?.(command) as SessionResult<C> | undefined;
      } catch (error) {
        dispose();
        throw error;
      }
      const input = response ? undefined : encode(command, maxSessionBytes);
      try {
        response ??= decodeJson(exchange(input!)) as SessionResult<C>;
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
