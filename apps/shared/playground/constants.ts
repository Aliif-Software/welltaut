import { TimeZone } from '@welltaut/core';
import { publishConfig, version as coreVersion } from '@welltaut/core/package.json';

const releaseTag = (publishConfig as { readonly tag?: string } | undefined)?.tag ?? 'latest';
export const PLAYGROUND_VERSION_LABEL = releaseTag === 'blood' ? `${coreVersion} / 0.3.1` : `${coreVersion} / 0.0.2`;
export const PLAYGROUND_VERSION_NOTE =
  releaseTag === 'blood'
    ? `Running Blood ${coreVersion}. Same rules and results as TypeScript 0.3.1.`
    : `Running TypeScript ${coreVersion}. Same rules and results as Blood SDK 0.0.2.`;

export const PLAYGROUND_CLOCK_EPOCH_MS = Date.UTC(2026, 0, 15, 12, 0, 0);
export const PLAYGROUND_TIME_ZONE = TimeZone.Utc;
export const SCHEMA_COMPILE_DEBOUNCE_MS = 200;

export const SHARE_PAYLOAD_VERSION = 1;
export const SHARE_MAX_COMPRESSED_BYTES = 16 * 1024;
export const SHARE_MAX_DECOMPRESSED_BYTES = 128 * 1024;
export const JSON_FILE_MAX_BYTES = 16 * 1024 * 1024;
export const JSON_FILE_MAX_NODES = 1_000_000;
export const SHARE_HASH_PREFIX = '#pg=';

export const ShareMode = {
  Inputs: 'inputs',
  State: 'state',
} as const;
export type ShareMode = (typeof ShareMode)[keyof typeof ShareMode];

export const SchemaFormat = {
  JsonSchema: 'json-schema',
  WellTaut: 'welltaut',
} as const;
export type SchemaFormat = (typeof SchemaFormat)[keyof typeof SchemaFormat];

export const InputTab = {
  Schema: 'schema',
  Data: 'data',
} as const;
export type InputTab = (typeof InputTab)[keyof typeof InputTab];

export const OutputTab = {
  Form: 'form',
  Inspect: 'inspect',
  Validation: 'validation',
} as const;
export type OutputTab = (typeof OutputTab)[keyof typeof OutputTab];

export const PresetId = {
  DecimalInvoice: 'decimal-invoice',
  ConditionalVisibility: 'conditional-visibility',
  BoundedMatch: 'bounded-match',
  ScopedPreview: 'scoped-preview',
  BlankStarter: 'blank-starter',
  NativeInvoice: 'native-invoice',
  NativeFlat: 'native-flat',
} as const;
export type PresetId = (typeof PresetId)[keyof typeof PresetId];

export const JSON_SCHEMA_DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema';

export const STRESS_MATCH_PATTERN = '(a+)+$';
export const STRESS_MATCH_INPUT = `${'a'.repeat(30)}!`;
export const STRESS_MATCH_LONG_INPUT = `${'a'.repeat(200)}!`;
