import { fileURLToPath } from 'node:url';

// Exercise the actual embedded browser modules with the public pattern
// and exact decimal suites, including the generated matcher and arithmetic cases.
export default {
  resolve: {
    alias: [
      { find: /^\.\.\/src$/, replacement: fileURLToPath(new URL('../build/blood/core/dist/browser.mjs', import.meta.url)) },
    ],
  },
};
