import type { StructuredValue, UiMetadata, WtSchema } from '@welltaut/core';

export type JsonSchemaCode =
  | 'schema'
  | 'dialect'
  | 'keyword'
  | 'placement'
  | 'type'
  | 'path'
  | 'openObject'
  | 'ref'
  | 'refCycle'
  | 'refSibling'
  | 'limit'
  | 'pattern'
  | 'precision'
  | 'extension'
  | 'conflict'
  | 'expression'
  | 'required'
  | 'additional'
  | 'enum'
  | 'const'
  | 'bound'
  | 'multiple'
  | 'length'
  | 'items'
  | 'unique';

export interface JsonSchemaIssue {
  readonly code: JsonSchemaCode;
  readonly keyword: string;
  readonly schemaPointer: string;
  readonly instancePointer?: string;
  readonly refTrace?: readonly string[];
  readonly message: string;
}

export interface JsonSchemaAnnotations {
  readonly title?: string;
  readonly description?: string;
  readonly default?: StructuredValue;
  readonly readOnly?: boolean;
  readonly format?: 'email';
  readonly ui?: Pick<UiMetadata, 'label' | 'hint' | 'placeholder'>;
}

export interface CompiledJsonSchema {
  readonly coreSchema: WtSchema;
  readonly annotations: Readonly<Record<string, JsonSchemaAnnotations>>;
  check(data: unknown): readonly JsonSchemaIssue[];
}

export type JsonSchemaCompilation =
  | { readonly ok: true; readonly value: CompiledJsonSchema }
  | { readonly ok: false; readonly issues: readonly JsonSchemaIssue[] };
