import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * Resolve @welltaut/core from source so angular package tests do not require a prior
 * core build (CI still builds core for integration confidence).
 */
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
