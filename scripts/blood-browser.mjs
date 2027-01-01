import { constants, zstdCompressSync } from 'node:zlib';

import { decompress } from 'fzstd';

// The browser must recover the exact standalone binary before synchronous
// compilation. Check the pinned decoder against each SDK build at pack time.
export function browserPayload(binary) {
  const compressed = zstdCompressSync(binary, { params: { [constants.ZSTD_c_compressionLevel]: 19 } });
  const bytes = decompress(compressed);
  if (!binary.equals(bytes)) throw new Error('Browser module round trip failed');
  return {
    define: {
      WELLTAUT_WASM_ZSTD: JSON.stringify(compressed.toString('base64')),
      WELLTAUT_WASM_SIZE: String(binary.length),
    },
  };
}
