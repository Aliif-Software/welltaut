import { lintSchema, type AuthoringSchema, type SchemaLintIssue, type WtSchema } from '@welltaut/core';
import { compileJsonSchema, type CompiledJsonSchema, type JsonSchemaIssue } from '@welltaut/json-schema';

import { SchemaFormat } from './constants';
import { nativeSchemaToViewModel, type JsonObjectSchema } from './schema-utils';
import { type SharePayload } from './share';

export interface CompiledState {
  readonly schemaFormat: SchemaFormat;
  readonly rawSchema: Record<string, unknown>;
  readonly schemaObject: JsonObjectSchema;
  readonly coreSchema: WtSchema | AuthoringSchema;
  readonly compiled: CompiledJsonSchema | null;
  readonly lintDiagnostics: readonly SchemaLintIssue[];
}

export function compileAnySchema(
  schema: Record<string, unknown>,
  format: SchemaFormat,
):
  | { readonly ok: true; readonly state: CompiledState }
  | { readonly ok: false; readonly issues: readonly JsonSchemaIssue[] } {
  if (format === SchemaFormat.WellTaut) {
    try {
      const nativeSchema = schema as unknown as WtSchema | AuthoringSchema;
      const viewModel = nativeSchemaToViewModel(nativeSchema);
      const lintDiagnostics = lintSchema(nativeSchema as WtSchema).issues;
      return {
        ok: true,
        state: {
          schemaFormat: format,
          rawSchema: schema,
          schemaObject: viewModel,
          coreSchema: nativeSchema,
          compiled: null,
          lintDiagnostics,
        },
      };
    } catch (error) {
      return {
        ok: false,
        issues: [
          {
            code: 'schema',
            keyword: 'compile',
            schemaPointer: '#',
            message: error instanceof Error ? error.message : 'Invalid WellTaut schema.',
          },
        ],
      };
    }
  }

  const result = compileJsonSchema(schema);
  if (!result.ok) return { ok: false, issues: result.issues };
  const lintDiagnostics = lintSchema(result.value.coreSchema).issues;
  return {
    ok: true,
    state: {
      schemaFormat: format,
      rawSchema: schema,
      schemaObject: schema as JsonObjectSchema,
      coreSchema: result.value.coreSchema,
      compiled: result.value,
      lintDiagnostics,
    },
  };
}

export function compileInitialPreset(schema: Record<string, unknown>, format: SchemaFormat): CompiledState | null {
  const result = compileAnySchema(schema, format);
  return result.ok ? result.state : null;
}

export function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

export function triggerJsonDownload(filename: string, payload: SharePayload): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}
