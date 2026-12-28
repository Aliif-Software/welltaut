import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import { createRuntime, createTransportSession } from '../bindings/typescript/calculate.mts';
import { Engine } from '../bindings/typescript/engine.mts';

export { WtValidation } from '../bindings/typescript/validation.mts';
export { AsyncValidationService } from '../bindings/typescript/async-validation.mts';
// These host-only callbacks use fetch and user-provided sets.
export { createUniqueValidator, createRemoteValidator } from '../packages/core/src/validation/async-validators.ts';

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

export class WtEngine extends Engine {
  constructor(options) {
    super(runtime, options);
  }
}
