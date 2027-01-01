import type { PatternResult } from './protocol.mjs';
import { bindPatternTools } from './standalone.mts';
import { decode } from './wasm-decode';
import { instantiate } from './wasm-instance.mts';

declare const WELLTAUT_PATTERN_BASE64: string;

type Matcher = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?(): void;
  blood_alloc(size: number, alignment: number): number;
  blood_free(ptr: number, size: number): void;
  wt_browser_pattern_v1(
    source: number,
    bytes: number,
    subject: number,
    length: number,
    search: number,
    output: number,
    capacity: number,
  ): number;
};

let matcher: Matcher | undefined;
function run(pattern: string, input?: string): PatternResult {
  if (!matcher) {
    const module = new WebAssembly.Module(decode(WELLTAUT_PATTERN_BASE64));
    const { wasm } = instantiate<Matcher>(module, () => {
      matcher = undefined;
    });
    wasm.__wasm_call_ctors?.();
    matcher = wasm;
  }
  // Send at most one unit past each limit, just like the session command.
  // UTF-16 preserves lone surrogates and the original diagnostic offsets.
  const source = Math.min(pattern.length, 201);
  const subject = Math.min(input?.length ?? 0, 16385);
  const length = 2 * (source + subject);
  const capacity = 64;
  const ptr = matcher.blood_alloc(length + capacity, 16) >>> 0;
  if (!ptr) throw new RangeError('Pattern allocation failed');
  try {
    const view = new DataView(matcher.memory.buffer, ptr, length);
    for (let i = 0; i < source; i++) view.setUint16(2 * i, pattern.charCodeAt(i), true);
    for (let i = 0; i < subject; i++) view.setUint16(2 * (source + i), input!.charCodeAt(i), true);
    const n = matcher.wt_browser_pattern_v1(
      ptr,
      source * 2,
      ptr + source * 2,
      subject * 2,
      input === undefined ? 0 : 1,
      ptr + length,
      capacity,
    );
    if (n === 0 || n === 1) return input === undefined ? { ok: true } : { ok: true, value: n === 1 };
    if (n < 3 || n > capacity) throw new RangeError('Invalid pattern reply');
    const reply = new Uint8Array(matcher.memory.buffer, ptr + length, n);
    return { ok: false, reason: String.fromCharCode(...reply.subarray(2)), offset: reply[0]! | (reply[1]! << 8) };
  } finally {
    matcher?.blood_free(ptr, length + capacity);
  }
}

export const { checkPattern, testPattern } = /* @__PURE__ */ bindPatternTools(run);
