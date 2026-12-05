import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    dir: 'tests',
    environment: 'node',
  },
  resolve: {
    alias: {
      '@welltaut/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
    },
  },
});
