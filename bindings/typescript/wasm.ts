// Injected by the package builder. Importing constants or types must not
// instantiate a WebAssembly module. Workerd loads a static module instead.
declare const WELLTAUT_WASM_BASE64: string;

function decode(source: string): Uint8Array<ArrayBuffer> {
  if ('fromBase64' in Uint8Array && typeof Uint8Array.fromBase64 === 'function') {
    return Uint8Array.fromBase64(source);
  }
  const binary = atob(source);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function loadModule() {
  return new WebAssembly.Module(decode(WELLTAUT_WASM_BASE64));
}
