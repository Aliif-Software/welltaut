import { ErrorCode } from '../constants';
import { WtProtocolError } from '../core/errors';
import { PrecisionMode, type EngineValue, type WtField, type WtSchema } from '../core/model';
import { DecimalArithmetic, DecimalError, type DecimalOptions } from './big-decimal';

export function isDecimalInput(field: WtField | undefined, defaultPrecision?: PrecisionMode): boolean {
  return (
    field !== undefined &&
    field.rule === undefined &&
    field.collection === undefined &&
    field.group !== true &&
    (field.precision === PrecisionMode.Decimal ||
      (field.precision === undefined && field.numericInput === true && defaultPrecision === PrecisionMode.Decimal))
  );
}

export function normalizeDecimalInput(
  value: EngineValue,
  arithmetic: DecimalArithmetic,
  errorCode: ErrorCode,
): string | null {
  if (value === null) return null;
  if (typeof value !== 'string') {
    throw new WtProtocolError(errorCode, 'Decimal inputs require a decimal string or null');
  }
  try {
    return arithmetic.parse(value).toString();
  } catch (error) {
    if (!(error instanceof DecimalError)) throw error;
    throw new WtProtocolError(errorCode, error.message);
  }
}

/** Normalize defaults on a cloned schema, including templates with no materialized rows. */
export function normalizeDecimalDefaults(
  schema: WtSchema,
  defaultPrecision: PrecisionMode | undefined,
  arithmetic: DecimalArithmetic,
): void {
  for (const field of Object.values(schema)) {
    if (isDecimalInput(field, defaultPrecision) && field.value !== undefined) {
      field.value = normalizeDecimalInput(field.value, arithmetic, ErrorCode.CompileInvalidMetadata);
    }
    if (field.collection) normalizeDecimalDefaults(field.collection.itemSchema, defaultPrecision, arithmetic);
  }
}

/** Parse and canonicalize a decimal input before sending it to an engine. */
export function canonicalDecimal(value: string, options?: DecimalOptions): string {
  return new DecimalArithmetic(options).parse(value).toString();
}

/**
 * Compare two decimal strings exactly, using the same syntax and limits as canonicalDecimal. Returns -1 when left is
 * smaller, 0 when equal and 1 when left is larger.
 *
 * @throws DecimalError if either string is malformed or exceeds the configured limits.
 */
export function compareDecimal(left: string, right: string, options?: DecimalOptions): -1 | 0 | 1 {
  const arithmetic = new DecimalArithmetic(options);
  return arithmetic.compare(arithmetic.parse(left), arithmetic.parse(right));
}
