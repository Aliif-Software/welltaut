import { readFile } from 'node:fs/promises';
import { constants, zstdCompressSync } from 'node:zlib';

// zstddec ships its decoder between these markers in its published source.
// Use the pinned binary directly. The package's async fetch wrapper cannot
// run inside synchronous WtEngine calls, and no network is needed here.
export async function browserPayload(binary) {
  const source = await readFile(new URL('../node_modules/zstddec/src/zstddec.ts', import.meta.url), 'utf8');
  const match = source.match(/\/\/ wasm:begin\s+const wasm\s*=\s*'([A-Za-z0-9+/=]+)';\s*\/\/ wasm:end/);
  if (!match) throw new Error('Missing embedded decoder in zstddec');
  const decoder = Buffer.from(match[1], 'base64');
  if (!WebAssembly.validate(decoder)) throw new Error('Invalid Zstandard decoder');
  const compressed = zstdCompressSync(binary, { params: { [constants.ZSTD_c_compressionLevel]: 19 } });
  return {
    decoder,
    define: {
      WELLTAUT_WASM_ZSTD: JSON.stringify(compressed.toString('base64')),
      WELLTAUT_ZSTD_DECODER: JSON.stringify(match[1]),
      WELLTAUT_WASM_SIZE: String(binary.length),
    },
  };
}
