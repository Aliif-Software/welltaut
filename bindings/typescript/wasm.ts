import { decompress } from 'fzstd';

import { decode } from './wasm-decode';

// The offline and lazy entries share one compressed payload.
declare const WELLTAUT_WASM_ZSTD: string;
declare const WELLTAUT_WASM_SIZE: number;

export function decodeModule() {
  const bytes = decompress(decode(WELLTAUT_WASM_ZSTD));
  if (bytes.length !== WELLTAUT_WASM_SIZE || !(bytes.buffer instanceof ArrayBuffer))
    throw new Error('Invalid embedded WellTaut module');
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
}

export function loadModule() {
  return new WebAssembly.Module(decodeModule());
}
