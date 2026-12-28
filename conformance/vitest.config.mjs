import { fileURLToPath } from 'node:url';

const bridge = fileURLToPath(new URL('./reference-bridge.mjs', import.meta.url));
const pattern = fileURLToPath(new URL('./pattern-bridge.mjs', import.meta.url));
export default {
  resolve: {
    alias: [
      { find: /^\.\.\/src$/, replacement: fileURLToPath(new URL('./public-client.mjs',import.meta.url)) },
      { find: /^\.\.\/src\/core\/pattern-(parser|program|machine)$/, replacement: pattern },
      { find: '../src/graph/dependency-graph', replacement: bridge },
      { find: '../src/parser/parser', replacement: bridge },
    ],
  },
};
