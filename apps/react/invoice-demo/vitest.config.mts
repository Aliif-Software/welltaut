import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    dir: 'tests',
    environment: 'jsdom',
  },
  resolve: {
    alias: [
      {
        find: '@welltaut/core/adapter',
        replacement: fileURLToPath(new URL('../../../packages/core/src/adapter.ts', import.meta.url)),
      },
      {
        find: '@welltaut/core/package.json',
        replacement: fileURLToPath(new URL('../../../packages/core/package.json', import.meta.url)),
      },
      {
        find: /^@welltaut\/core$/,
        replacement: fileURLToPath(new URL('../../../packages/core/src/index.ts', import.meta.url)),
      },
      {
        find: /^@welltaut\/json-schema$/,
        replacement: fileURLToPath(
          new URL('../../../packages/json-schema/src/index.ts', import.meta.url),
        ),
      },
      {
        find: /^@welltaut\/react$/,
        replacement: fileURLToPath(new URL('../../../packages/react/src/index.ts', import.meta.url)),
      },
    ],
  },
});
