import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  createRuntime,
  createTransportSession,
  createEngineClass,
  createMigrations,
  createLinter,
} from '../bindings/typescript/client.ts';
export { applyMigrations, migrateLegacyDecimalState } from '../packages/core/src/core/migration.ts';
export {
  WtValidation,
  AsyncValidationService,
  createRemoteValidator,
  createUniqueValidator,
  EngineHistory,
} from '../bindings/typescript/client.ts';

function nativeRuntime(path) {
  const native = createRequire(import.meta.url)(path);
  return {
    createSession() {
      const handle = native.create();
      return createTransportSession(
        (input) => native.submit(handle, Buffer.from(input)).toString('utf8'),
        () => native.dispose(handle),
      );
    },
  };
}

const runtime =
  process.env.WT_TARGET === 'native'
    ? nativeRuntime(process.env.WT_NODE)
    : createRuntime(new WebAssembly.Module(readFileSync(process.env.WT_APPLICATION)));

export const lintSchema = createLinter(runtime);
export const WtEngine = createEngineClass(runtime);
export const { renamePath, ensureDefault } = createMigrations(runtime);
