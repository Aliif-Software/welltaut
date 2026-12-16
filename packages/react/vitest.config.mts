import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    dir: 'tests',
    environment: 'node',
  },
  resolve: {
    alias: {
      '@welltaut/core/adapter': fileURLToPath(new URL('../core/src/adapter.ts', import.meta.url)),
      '@welltaut/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
    },
  },
});
