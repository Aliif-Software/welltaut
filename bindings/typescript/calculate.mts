export type Input = string | number | boolean | null | readonly Input[];

export interface Calculation {
  inputs?: Record<string, Input>;
  rules: Record<string, string>;
  precision?: Record<string, 'STANDARD' | 'DECIMAL'>;
  edits?: readonly { path: string; value: Input }[];
}

export type Result =
  | { ok: true; values: Record<string, Input>; errors: Record<string, string>; decimals: string[] }
  | { ok: false; code: string; path: string };

interface EngineExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  blood_alloc(size: number, alignment: number): number;
  blood_free(ptr: number, size: number): void;
  wt_calculate_v1(input: number, length: number, output: number, capacity: number): number;
}

export function createCalculator(module: WebAssembly.Module): (request: Calculation) => Result {
  const wasm = new WebAssembly.Instance(module).exports as EngineExports;
  if (typeof wasm.wt_calculate_v1 !== 'function') throw new TypeError('Missing wt_calculate_v1 export');
  if (typeof wasm.__wasm_call_ctors === 'function') wasm.__wasm_call_ctors();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  return (request) => {
    const json = JSON.stringify(request, (_key, v) => {
      if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('Expected a finite input');
      if (v === undefined) throw new TypeError('Undefined values cannot be encoded');
      return v;
    });
    const input = encoder.encode(json);
    if (input.length > 1048576) throw new RangeError('Calculation request exceeds 1 MiB');
    let capacity = Math.max(4096, input.length);
    for (let attempt = 0; attempt < 2; attempt++) {
      const size = input.length + capacity;
      const ptr = wasm.blood_alloc(size, 16) >>> 0;
      if (!ptr) throw new Error('WASM allocation failed');
      try {
        new Uint8Array(wasm.memory.buffer, ptr, input.length).set(input);
        const output = ptr + input.length;
        const n = wasm.wt_calculate_v1(ptr, input.length, output, capacity);
        if (n < -capacity && n >= -4194304) {
          capacity = -n;
          continue;
        }
        if (n <= 0 || n > capacity) throw new RangeError('Invalid calculation response size');
        // The runtime may grow memory during the call.
        return JSON.parse(decoder.decode(new Uint8Array(wasm.memory.buffer, output, n))) as Result;
      } finally {
        wasm.blood_free(ptr, size);
      }
    }
    throw new Error('Response size changed during retry');
  };
}
