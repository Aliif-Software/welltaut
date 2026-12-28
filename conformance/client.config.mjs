import { fileURLToPath } from 'node:url';

const client = fileURLToPath(new URL('./engine-bridge.mjs', import.meta.url));
export default {
  resolve: {
    alias: [
      { find: /^\.\.\/src\/core\/engine$/, replacement: client },
      { find: /^\.\.\/src\/validation\/(wt-validation|async-validation)$/, replacement: client },
    ],
  },
};
