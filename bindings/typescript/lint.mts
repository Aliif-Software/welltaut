import type { Calculation, Runtime, Schema, SchemaLintResult } from './calculate.mts';
import { WtProtocolError } from './errors.mts';
import { builtinIdentity } from './functions.mts';
import { request } from './request.mts';
import { prepareSchema } from './schema-input.mts';

interface RegistryView {
  get(name: string): { mode?: string; pure?: boolean; evaluate: unknown } | undefined;
}

export type LintOptions = Calculation['options'] & { registry?: RegistryView };

// The registry is a lookup-only view. Ask Blood which names actually occur
// (including in dormant templates), then send only the relevant metadata.
export function createLinter(runtime: Pick<Runtime, 'createSession'>) {
  let shared: ReturnType<Runtime['createSession']> | undefined;
  let inUse = false;
  return function lintSchema(schema: Schema, { registry, ...options }: LintOptions = {}): SchemaLintResult {
    const issues: SchemaLintResult['issues'] = [];
    const finish = (lint: SchemaLintResult) =>
      issues.length ? { ok: false, issues: [...issues, ...lint.issues] } : lint;
    try {
      schema = prepareSchema(schema, undefined, issues).schema;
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
    const pooled = !inUse;
    if (pooled) inUse = true;
    let session;
    try {
      if (pooled && shared?.closed) {
        shared.dispose();
        shared = undefined;
      }
      session = pooled ? (shared ??= runtime.createSession()) : runtime.createSession();
      const result = request(session, { lint: { schema, options } });
      if (!registry || !result.functionNames.length) return finish(result.lint);
      const custom: string[] = [];
      const matchers: string[] = [];
      const impure: string[] = [];
      for (const name of result.functionNames) {
        const definition = registry.get(name);
        if (definition?.pure === false) impure.push(name);
        const builtin = definition && builtinIdentity(definition);
        if (builtin !== name) custom.push(name);
        if (builtin === 'MATCH' && definition?.mode !== 'lazy') matchers.push(name);
      }
      return finish(request(session, { lint: { schema, options, custom, matchers, impure } }).lint);
    } catch (error) {
      if (pooled && session === shared) {
        shared = undefined;
        session?.dispose();
      }
      throw error;
    } finally {
      if (pooled) inUse = false;
      else session?.dispose();
    }
  };
}
