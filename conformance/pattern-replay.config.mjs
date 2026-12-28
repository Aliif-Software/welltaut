import { fileURLToPath } from 'node:url';

export default {
  resolve: {alias: [{find: /^\.\.\/src$/,replacement:fileURLToPath(new URL('./pattern-bridge.mjs',import.meta.url))}]},
};
