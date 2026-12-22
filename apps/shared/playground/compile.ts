import {
  isAuthoringSchema,
  lintSchema,
  SchemaTransform,
  type AuthoringSchema,
  type SchemaLintIssue,
  type WtSchema,
} from '@welltaut/core';
import { compileJsonSchema, type CompiledJsonSchema, type JsonSchemaIssue } from '@welltaut/json-schema';

import { SchemaFormat } from './constants';
import type { PlaygroundSchema } from './presets';
import { isRecord, nativeSchemaToViewModel, type JsonObjectSchema } from './schema-utils';
import { type SharePayload } from './share';

export interface CompiledState {
  readonly schemaFormat: SchemaFormat;
  readonly rawSchema: PlaygroundSchema;
  readonly schemaObject: JsonObjectSchema;
  readonly coreSchema: WtSchema | AuthoringSchema;
  readonly compiled: CompiledJsonSchema | null;
  readonly lintDiagnostics: readonly SchemaLintIssue[];
}

function isAuthoringSchemaInput(schema: PlaygroundSchema): schema is AuthoringSchema {
  return (
    isRecord(schema) &&
    typeof schema.version === 'string' &&
    isRecord(schema.fields) &&
    typeof schema.fields.rule !== 'string'
  );
}

function isFlatSchemaInput(schema: PlaygroundSchema): schema is WtSchema {
  if (!isRecord(schema)) return false;
  for (const value of Object.values(schema)) {
    if (!isRecord(value)) return false;
  }
  return true;
}

function toNativeSchema(schema: PlaygroundSchema): WtSchema | AuthoringSchema {
  if (isAuthoringSchemaInput(schema)) return schema;
  if (isFlatSchemaInput(schema)) return schema;
  throw new Error('Invalid WellTaut schema: each field definition must be an object.');
}

export function compileAnySchema(
  schema: PlaygroundSchema,
  format: SchemaFormat,
):
  | { readonly ok: true; readonly state: CompiledState }
  | { readonly ok: false; readonly issues: readonly JsonSchemaIssue[] } {
  if (format === SchemaFormat.WellTaut) {
    try {
      const nativeSchema = toNativeSchema(schema);
      const schemaForLint: WtSchema = isAuthoringSchema(nativeSchema)
        ? new SchemaTransform().transform(nativeSchema).coreSchema
        : nativeSchema;
      const viewModel = nativeSchemaToViewModel(nativeSchema);
      const lintDiagnostics = lintSchema(schemaForLint).issues;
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

export function compileInitialPreset(schema: PlaygroundSchema, format: SchemaFormat): CompiledState | null {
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
