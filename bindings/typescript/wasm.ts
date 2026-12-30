// Injected by the package builder. Importing constants or types must not
// instantiate a WebAssembly module. Workerd loads a static module instead.
declare const WELLTAUT_WASM_BASE64: string;

// A large literal inside a lazily parsed function can be scanned again
// on the first call. Keep only the string at module scope. Decoding and
// compilation still wait for the first engine or expression session.
const encodedModule = WELLTAUT_WASM_BASE64;

function decode(source: string): Uint8Array<ArrayBuffer> {
  if ('fromBase64' in Uint8Array && typeof Uint8Array.fromBase64 === 'function') {
    return Uint8Array.fromBase64(source);
  }
  // Node versions without fromBase64 can decode directly into a byte
  // buffer. Keep this module free of Node imports for browser bundlers.
  const { Buffer } = globalThis as { Buffer?: { from(text: string, encoding: 'base64'): Uint8Array<ArrayBuffer> } };
  if (typeof Buffer?.from === 'function') return Buffer.from(source, 'base64');
  const binary = atob(source);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function loadModule() {
  return new WebAssembly.Module(decode(encodedModule));
}
