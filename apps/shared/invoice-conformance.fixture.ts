import { readFileSync } from 'node:fs';

import {
  PrecisionMode,
  TimeZone,
  type AuthoringSchema,
  type EngineOptions,
  type EngineValue,
  type EvalError,
  type ValidationSummary,
} from '@welltaut/core';

export const CONFORMANCE_CLOCK_MS = Date.UTC(2026, 2, 15, 12, 0, 0);
export const CONFORMANCE_TIME_ZONE = TimeZone.Utc;
export const CONFORMANCE_ID_PREFIX = 'conformance-tx';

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
  const raw = readFileSync(new URL('./invoice-conformance.fixture.json', import.meta.url), 'utf8');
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
