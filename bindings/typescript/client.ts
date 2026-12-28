import { AdapterPublisher } from '../../packages/core/src/core/adapter-publication';
import type { WtSchema } from '../../packages/core/src/core/model';
import { createDateFormatter } from '../../packages/core/src/core/runtime-clock';
import { validateDecimalOptions } from '../../packages/core/src/precision/decimal-lexeme';
import {
  SchemaTransform,
  isAuthoringSchema,
  type AuthoringSchema,
  type SchemaTransformOptions,
} from '../../packages/core/src/schema/schema-transform';
import type { Runtime, Schema, Calculation } from './calculate.mts';
import { Engine, compileExtensions, type CompileExtensions, type EngineOptions } from './engine.mts';
import type { Publisher } from './lifecycle.mts';
import { createLinter as createSchemaLinter, type LintOptions } from './lint.mts';

export { toStructuredData, importStructuredData } from './structured';
export type { StructuredData, StructuredValue } from './protocol.mts';
export type { StructuredImportOptions, StructuredExportOptions } from '../../packages/core/src/core/model';
export { createGraphClass, createPatternTools } from './standalone.mts';
export { createExpressionTools } from './expressions.mts';
export {
  PrecisionPolicy,
  canonicalDecimal,
  compareDecimal,
  DecimalError,
  roundFixed,
  roundSignificant,
  normalizeNumericText,
  parseNumericDraft,
} from '../../packages/core/src/precision';
export type {
  DecimalOptions,
  IPrecisionPolicy,
  NumericDraftOptions,
  NumericDraftResult,
} from '../../packages/core/src/precision';
export function createLinter(runtime: Pick<Runtime, 'createSession'>) {
  const lint = createSchemaLinter(runtime);
  return (schema: Schema, options: LintOptions = {}) => {
    if (options.decimal !== undefined) validateDecimalOptions(options.decimal);
    return lint(schema, options);
  };
}
export type { SchemaLintIssue, SchemaLintResult } from './calculate.mts';
export { createMigrations } from './migration.mts';
export { createRuntime, createTransportSession } from './calculate.mts';
export { EngineHistory } from '../../packages/core/src/core/history';
export { WtValidation, type ValidationPreviewView } from './validation-client';
export { AsyncValidationService } from './async-validation.mts';
export { createUniqueValidator, createRemoteValidator } from '../../packages/core/src/validation/async-validators';

// The shared publisher treats validation instances as opaque WeakMap keys.
// Its static types name the original classes, whose private fields are nominal.
export function createEngineClass(runtime: Pick<Runtime, 'createSession'>) {
  return class WtEngine extends Engine {
    readonly #options: ReturnType<typeof validateDecimalOptions>;
    constructor(options?: EngineOptions & { timeZone?: string }) {
      if (arguments.length > 1) throw new TypeError('WtEngine accepts a single options object: new WtEngine(options?)');
      const effective = validateDecimalOptions(options?.decimal);
      super(
        runtime,
        options,
        (...args) => new AdapterPublisher(...args) as unknown as Publisher,
        createDateFormatter(options?.timeZone ?? 'UTC'),
        options?.timeZone,
      );
      this.#options = effective;
    }
    getDecimalOptions() {
      return { ...this.#options };
    }
    override compile(
      input: Schema | AuthoringSchema,
      options: NonNullable<Calculation['options']> & SchemaTransformOptions = {},
    ) {
      this[compileExtensions](input, options);
    }
    override [compileExtensions](
      input: Schema | AuthoringSchema,
      options: CompileExtensions & SchemaTransformOptions,
      install?: () => void,
    ) {
      const { schemaRegistry, ...engineOptions } = options;
      // The public WtEngine adapter delegates checkpoints to EngineHistory.
      // Raw Engine and session consumers keep ABI undo and redo by default.
      engineOptions.retainHistory = false;
      if (isAuthoringSchema(input as WtSchema | AuthoringSchema)) {
        const { coreSchema, schemaVersion } = new SchemaTransform({ schemaRegistry }).transform(
          input as AuthoringSchema,
        );
        return super[compileExtensions](
          coreSchema,
          { ...engineOptions, schemaVersion: options.schemaVersion ?? schemaVersion },
          install,
        );
      }
      return super[compileExtensions](input as Schema, engineOptions, install);
    }
  };
}
