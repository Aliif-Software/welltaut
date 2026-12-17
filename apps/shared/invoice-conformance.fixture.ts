import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyMigrations,
  migrateLegacyDecimalState,
  PrecisionMode,
  SchemaTransform,
  TimeZone,
  type AuthoringSchema,
  type EngineOptions,
  type EngineStateV1,
  type EngineStateV2,
  type EngineValue,
  type EvalError,
  type ExportedEngineState,
  type ValidationSummary,
} from '@welltaut/core';

export const CONFORMANCE_CLOCK_MS = Date.UTC(2026, 2, 15, 12, 0, 0);
export const CONFORMANCE_TIME_ZONE = TimeZone.Utc;
export const CONFORMANCE_ID_PREFIX = 'conformance-tx';
const fixtureDirectory = dirname(fileURLToPath(import.meta.url));

export function createSequentialIdGenerator(prefix: string = CONFORMANCE_ID_PREFIX): () => string {
  let sequence = 0;
  return () => {
    sequence += 1;
    return `${prefix}-${sequence}`;
  };
}

export function createConformanceEngineOptions(
  prefix: string = CONFORMANCE_ID_PREFIX,
): EngineOptions {
  return {
    defaultPrecision: PrecisionMode.Decimal,
    clock: () => CONFORMANCE_CLOCK_MS,
    timeZone: CONFORMANCE_TIME_ZONE,
    idGenerator: createSequentialIdGenerator(prefix),
  };
}

export interface InvoiceConformanceCase {
  readonly id:
    | 'standard-discount-decimal'
    | 'monetary-rounding-half-away'
    | 'decimal-overflow'
    | 'validation-failure';
  readonly invoiceDate: string;
  readonly items: readonly Readonly<Record<string, EngineValue>>[];
  readonly inputs: Readonly<Record<string, EngineValue>>;
  readonly expected: {
    readonly valid: boolean;
    readonly ready: boolean;
    readonly discountRateVisible: boolean;
    readonly values: Readonly<Record<string, EngineValue>>;
    readonly evaluationErrorCodes: Readonly<Record<string, string>>;
    readonly errorsByPath: Readonly<Record<string, readonly string[]>>;
  };
}

export interface InvoiceConformanceFixtureData {
  readonly clockMs: number;
  readonly timeZone: string;
  readonly idPrefix: string;
  readonly schema: AuthoringSchema;
  readonly cases: readonly InvoiceConformanceCase[];
}

export function loadInvoiceConformanceFixture(): InvoiceConformanceFixtureData {
  const raw = readFileSync(join(fixtureDirectory, 'invoice-conformance.fixture.json'), 'utf8');
  return JSON.parse(raw) as InvoiceConformanceFixtureData;
}

export interface NormalizedInvoiceConformanceResult {
  readonly valid: boolean;
  readonly ready: boolean;
  readonly discountRateVisible: boolean;
  readonly values: Readonly<Record<string, EngineValue>>;
  readonly evaluationErrorCodes: Readonly<Record<string, string>>;
  readonly errorsByPath: Readonly<Record<string, readonly string[]>>;
}

export const INVOICE_CONFORMANCE_KEY_FIELDS = [
  'subtotal',
  'discountAmount',
  'taxableAmount',
  'taxAmount',
  'total',
] as const;

export function pickConformanceValues(
  values: Readonly<Record<string, EngineValue>>,
): Record<string, EngineValue> {
  const picked: Record<string, EngineValue> = {};
  for (const key of INVOICE_CONFORMANCE_KEY_FIELDS) {
    if (Object.hasOwn(values, key) && values[key] !== undefined) {
      picked[key] = values[key];
    }
  }
  return picked;
}

export function normalizeConformanceResult(params: {
  readonly summary: ValidationSummary;
  readonly discountRateVisible: boolean;
  readonly values: Readonly<Record<string, EngineValue>>;
}): NormalizedInvoiceConformanceResult {
  return {
    valid: params.summary.valid,
    ready: params.summary.ready,
    discountRateVisible: params.discountRateVisible,
    values: pickConformanceValues(params.values),
    evaluationErrorCodes: extractEvaluationErrorCodes(params.summary.evaluationErrors),
    errorsByPath: params.summary.errorsByPath,
  };
}

export function extractEvaluationErrorCodes(
  evaluationErrors?: Readonly<Record<string, EvalError>>,
): Record<string, string> {
  const codes: Record<string, string> = {};
  if (!evaluationErrors) return codes;
  for (const [path, err] of Object.entries(evaluationErrors)) {
    codes[path] = err.code;
  }
  return codes;
}

export const INVOICE_CONFORMANCE_CASES: readonly InvoiceConformanceCase[] =
  loadInvoiceConformanceFixture().cases;

export function loadMigratedInvoiceFixture() {
  // Exported by v0.1.0 after removing a line and two nested adjustments.
  const source = readFileSync(join(fixtureDirectory, 'legacy-invoice-state.fixture.json'), 'utf8');
  const { legacy, schema, expectedValues, expectedV2 } = JSON.parse(source) as {
    expectedValues: ExportedEngineState['values'];
    expectedV2: Pick<EngineStateV2, 'version' | 'order' | 'presentContainers'>;
    legacy: EngineStateV1;
    schema: AuthoringSchema;
  };
  const invoiceDate = legacy.values['invoiceDate'];
  if (typeof invoiceDate !== 'string') throw new Error('The legacy invoice is missing its date');
  const { coreSchema, schemaVersion } = new SchemaTransform().transform(schema);
  const { state: migrated } = applyMigrations(legacy, coreSchema, schemaVersion, [
    {
      from: '2.0',
      to: schemaVersion,
      migrate: (state, target) =>
        migrateLegacyDecimalState(state, target, createConformanceEngineOptions()),
    },
  ]);
  return { legacy, schema, migrated, invoiceDate, expectedValues, expectedV2 };
}
