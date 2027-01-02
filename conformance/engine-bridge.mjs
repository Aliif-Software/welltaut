import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

import {
  createRuntime,
  createGraphClass,
  createPatternTools,
  createExpressionTools,
  createTransportSession,
  createEngineClass,
  createMigrations,
  createLinter,
} from '../bindings/typescript/client.ts';
import { structuredShape } from '../bindings/typescript/structured.ts';
export { EngineTransitions, TransitionRepeatError } from '../bindings/typescript/helpers.ts';
export { applyMigrations, migrateLegacyDecimalState } from '../packages/core/src/core/migration.ts';
export {
  WtValidation,
  AsyncValidationService,
  createRemoteValidator,
  createUniqueValidator,
  EngineHistory,
  PrecisionPolicy,
  canonicalDecimal,
  compareDecimal,
  DecimalError,
  roundFixed,
  roundSignificant,
  normalizeNumericText,
  parseNumericDraft,
  toStructuredData,
  importStructuredData,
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

export const { Parser, Evaluator, FunctionRegistry, extractDependencies, extractCalledFunctions } =
  createExpressionTools(runtime);
export const DependencyGraph = createGraphClass(runtime);
export const { checkPattern, testPattern } = createPatternTools(runtime);
export const lintSchema = createLinter(runtime);
// The generated structured tests also inspect the private descriptor index.
export class WtEngine extends createEngineClass(runtime) {
  get model() {
    return { shape: structuredShape(this) };
  }
}
export const { renamePath, ensureDefault } = createMigrations(runtime);
