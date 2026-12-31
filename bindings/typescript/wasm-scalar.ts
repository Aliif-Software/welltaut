import { decode } from './wasm-decode';

// Only browser entries embed this module. Workerd uses a precompiled full
// module and Node substitutes a file loader at build time.
declare const WELLTAUT_SCALAR_BASE64: string;
export function loadScalarModule(): WebAssembly.Module {
  return new WebAssembly.Module(decode(WELLTAUT_SCALAR_BASE64));
}
