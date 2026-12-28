import type { Calculation, Runtime, Schema, SchemaLintResult } from './calculate.mts';
import { request } from './engine.mts';
import { WtProtocolError } from './errors.mts';
import { checkSchemaDepth } from './schema-input.mts';

interface RegistryView {
  get(name: string): { pure?: boolean; evaluate: unknown } | undefined;
}

export type LintOptions = Calculation['options'] & { registry?: RegistryView };

const builtinName = Symbol.for('welltaut.builtin.v1');

// The registry is a lookup-only view. Ask Blood which names actually occur
// (including in dormant templates), then send only the relevant metadata.
export function createLinter(runtime: Pick<Runtime, 'createSession'>) {
  return function lintSchema(schema: Schema, { registry, ...options }: LintOptions = {}): SchemaLintResult {
    try {
      checkSchemaDepth(schema);
    } catch (error) {
      if (!(error instanceof WtProtocolError)) throw error;
      return {
        ok: false,
        issues: [
          {
            code: String(error.details.reason ?? error.code),
            severity: 'error',
            path: String(error.details.path ?? ''),
            message: error.message,
          },
        ],
      };
    }
    const session = runtime.createSession();
    try {
      const result = request(session, { lint: { schema, options } });
      if (!registry || !result.functionNames.length) return result.lint;
      const custom: string[] = [];
      const impure: string[] = [];
      for (const name of result.functionNames) {
        const definition = registry.get(name);
        if (definition?.pure === false) impure.push(name);
        if (
          !definition ||
          typeof definition.evaluate !== 'function' ||
          Object.getOwnPropertyDescriptor(definition.evaluate, builtinName)?.value !== name
        )
          custom.push(name);
      }
      return request(session, { lint: { schema, options, custom, impure } }).lint;
    } finally {
      session.dispose();
    }
  };
}
