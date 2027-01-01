// Hex keeps repeated WASM instructions byte-aligned for gzip. Node and
// Workerd replace this browser-only loader at build time.
declare const WELLTAUT_SCALAR_HEX: string;

function scalarBytes(hex: string) {
  if ('fromHex' in Uint8Array && typeof Uint8Array.fromHex === 'function') return Uint8Array.fromHex(hex);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}

export function loadScalarModule(): WebAssembly.Module {
  return new WebAssembly.Module(scalarBytes(WELLTAUT_SCALAR_HEX));
}
