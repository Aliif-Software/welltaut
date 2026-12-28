import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./public-client.mjs', import.meta.url));
const client = fileURLToPath(new URL('./engine-bridge.mjs', import.meta.url));
export default {
  resolve: {
    alias: [
      { find: /^\.\/reference-precision$/, replacement: fileURLToPath(new URL('./precision-bridge.mjs', import.meta.url)) },
      { find: /^\.\.\/src$/, replacement: root },
      { find: /^\.\.\/src\/(?:parser\/(?:parser|evaluator)|core\/registry)$/, replacement: client },
      { find: /^\.\.\/src\/core\/(engine|migration)$/, replacement: client },
      { find: /^\.\.\/src\/validation\/(wt-validation|async-validation|schema-linter)$/, replacement: client },
    ],
  },
};
