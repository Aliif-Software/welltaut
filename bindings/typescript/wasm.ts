import { decode } from './wasm-decode';

// Only the self-contained browser build embeds these assets. Even a scalar
// edit can require a synchronous promotion to the full engine.
declare const WELLTAUT_WASM_ZSTD: string;
declare const WELLTAUT_WASM_SIZE: number;
declare const WELLTAUT_ZSTD_DECODER: string;

type Decoder = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  malloc(size: number): number;
  ZSTD_decompress(out: number, capacity: number, input: number, length: number): number;
};

export function loadModule() {
  const data = decode(WELLTAUT_WASM_ZSTD);
  const decoder = new WebAssembly.Module(decode(WELLTAUT_ZSTD_DECODER));
  // This one-shot instance owns both buffers. Take fresh views after any
  // possible memory growth and let the instance go after compilation.
  const wasm = new WebAssembly.Instance(decoder, {
    env: { emscripten_notify_memory_growth() {} },
  }).exports as Decoder;
  const src = wasm.malloc(data.length);
  const dst = wasm.malloc(WELLTAUT_WASM_SIZE);
  if (!src || !dst) throw new RangeError('Could not allocate WebAssembly decoding buffers');
  new Uint8Array(wasm.memory.buffer, src, data.length).set(data);
  const size = wasm.ZSTD_decompress(dst, WELLTAUT_WASM_SIZE, src, data.length);
  if (size !== WELLTAUT_WASM_SIZE) throw new Error('Invalid embedded WellTaut module');
  return new WebAssembly.Module(new Uint8Array(wasm.memory.buffer, dst, size));
}
