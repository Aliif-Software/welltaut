import { fileURLToPath } from 'node:url';

// The engine-only constructor creates its own validator. Resolve that one
// dependency identically in the SDK bundles and their source-level tests.
const runner = fileURLToPath(new URL('../packages/core/src/validation/engine-transitions.ts', import.meta.url));
const client = fileURLToPath(new URL('../bindings/typescript/validation-client.ts', import.meta.url));

export const transitionValidation = {
  name: 'transition-validation',
  resolveId(id, importer) {
    if (id === './wt-validation' && importer === runner) return client;
  },
};
