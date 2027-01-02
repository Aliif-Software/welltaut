import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve the public API through the built distribution in every workspace.
const entry = (name) => fileURLToPath(new URL('../build/blood/core/' + name, import.meta.url));
const source = (name) => fileURLToPath(new URL('../packages/' + name + '/src/index.ts', import.meta.url));

export const alias = [
  { find: '@welltaut/core/adapter', replacement: entry('dist/adapter.mjs') },
  { find: '@welltaut/core/package.json', replacement: entry('package.json') },
  { find: /^(?:welltaut|@welltaut\/core)$/, replacement: entry('dist/index.mjs') },
  { find: /^@welltaut\/json-schema$/, replacement: source('json-schema') },
  { find: /^@welltaut\/react$/, replacement: source('react') },
];

const workspace = basename(process.cwd());
export default {
  test: {
    dir: 'tests',
    environment: ['invoice-demo', 'site', 'ai-by-hand'].includes(workspace) ? 'jsdom' : 'node',
    ...(workspace === 'ai-by-hand' && { testTimeout: 15_000 }),
  },
  resolve: { alias },
};
