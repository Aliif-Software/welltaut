import type { Calculation, Runtime, Schema, SchemaLintResult } from './calculate.mts';
import { plainRecord } from './delivery.mts';
import { WtProtocolError } from './errors.mts';
import { builtinIdentity } from './functions.mts';
import { request } from './request.mts';
import { prepareSchema } from './schema-input.mts';
import { isInput } from './value-input.mts';

// Recover malformed fields on the linter's private copy so sibling diagnostics
// survive. Engine compilation uses the strict path and never needs this code.
function prepareLintField(normalized: Record<string, unknown>, path: string, issues: SchemaLintResult['issues']) {
  if (normalized.precision !== undefined && normalized.precision !== 'STANDARD' && normalized.precision !== 'DECIMAL') {
    issues.push({
      path,
      code: 'INVALID_PRECISION',
      severity: 'error',
      message: 'Invalid precision at "' + path + '"',
    });
    delete normalized.precision;
  }
  if (plainRecord(normalized.collection) && !plainRecord(normalized.collection.itemSchema)) {
    issues.push({
      path,
      code: 'INVALID_COLLECTION_FIELD',
      severity: 'error',
      message: 'Expected an item schema at "' + path + '"',
    });
    delete normalized.collection;
  }
  if (plainRecord(normalized.visibility) && typeof normalized.visibility.rule !== 'string') {
    normalized.visibility = { ...normalized.visibility, rule: '' };
  }
  // Retain whether a malformed rule was supplied as a computed declaration.
  // Both spellings are empty after the rule parser trims whitespace.
  if (normalized.rule !== undefined && typeof normalized.rule !== 'string')
    normalized.rule = normalized.rule ? ' ' : '';
  if (normalized.value !== undefined && !isInput(normalized.value)) {
    issues.push({
      code: 'INVALID_DEFAULT_VALUE',
      severity: 'error',
      path,
      message: 'Invalid default value at "' + path + '"',
    });
    if (normalized.rule)
      issues.push({
        path,
        code: 'REDUNDANT_FIELD_VALUE',
        severity: 'warning',
        message: 'Computed field "' + path + '" also declares a value',
      });
    delete normalized.value;
  }
}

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
      schema = prepareSchema(schema, undefined, (field, path) => prepareLintField(field, path, issues)).schema;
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
