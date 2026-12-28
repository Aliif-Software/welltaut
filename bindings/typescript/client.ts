import { AdapterPublisher } from '../../packages/core/src/core/adapter-publication';
import type { Runtime } from './calculate.mts';
import { Engine, type EngineOptions } from './engine.mts';
import type { Publisher } from './lifecycle.mts';

export { EngineHistory } from '../../packages/core/src/core/history';
export { WtValidation } from './validation.mts';
export { AsyncValidationService } from './async-validation.mts';
export { createUniqueValidator, createRemoteValidator } from '../../packages/core/src/validation/async-validators';

// The shared publisher treats validation instances as opaque WeakMap keys.
// Its static types name the original classes, whose private fields are nominal.
export function createEngineClass(runtime: Pick<Runtime, 'createSession'>) {
  return class WtEngine extends Engine {
    constructor(options?: EngineOptions) {
      super(runtime, options, (...args) => new AdapterPublisher(...args) as unknown as Publisher);
    }
  };
}
