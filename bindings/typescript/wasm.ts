// Injected by the package builder. Importing constants or types must not
// instantiate a WebAssembly module. Workerd loads a static module instead.
declare const WELLTAUT_WASM_BASE64: string;

export function loadModule() {
  const binary = atob(WELLTAUT_WASM_BASE64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return new WebAssembly.Module(bytes);
}
