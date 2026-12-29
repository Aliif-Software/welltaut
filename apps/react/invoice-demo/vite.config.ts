import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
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
  build: {
    rollupOptions: {
      onwarn(warning, warn) {
        // Silence only known React Router "use client" directive notices.
        if (
          warning.code === 'MODULE_LEVEL_DIRECTIVE' &&
          warning.message.includes('"use client"') &&
          warning.id?.includes('react-router')
        ) {
          return;
        }
        warn(warning);
      },
    },
  },
  plugins: [
    {
      name: 'welltaut-docs',
      apply: 'serve',
      async configureServer(server) {
        const { docsMiddleware } = await import('../../docs/serve.mjs');
        server.middlewares.use(await docsMiddleware());
      },
    },
  ],
  server: {
    port: 4201,
  },
});
