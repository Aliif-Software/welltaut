import { EngineLimit, RoundingMode } from '../constants';

export interface ValidatedDecimalOptions {
  readonly maxInputDigits: number;
  readonly maxScale: number;
  readonly maxIntermediateDigits: number;
  readonly maxExponent: number;
  readonly divisionScale: number;
  readonly roundingMode: RoundingMode;
}

const DECIMAL_OPTION_KEYS = new Set([
  'maxInputDigits',
  'maxScale',
  'maxIntermediateDigits',
  'maxExponent',
  'divisionScale',
  'roundingMode',
]);

function validateDecimalOptionRange(name: string, value: number, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function validateDecimalOptions(options?: {
  readonly maxInputDigits?: number;
  readonly maxScale?: number;
  readonly maxIntermediateDigits?: number;
  readonly maxExponent?: number;
  readonly divisionScale?: number;
  readonly roundingMode?: RoundingMode;
}): ValidatedDecimalOptions {
  if (
    options !== undefined &&
    (Array.isArray(options) || Object.prototype.toString.call(options) !== '[object Object]')
  ) {
    throw new TypeError('Decimal options must be an object');
  }
  for (const key of Object.keys(options ?? {})) {
    if (!DECIMAL_OPTION_KEYS.has(key)) throw new TypeError(`Unknown decimal option: ${key}`);
  }
  const hardLimit = EngineLimit.MaxDecimalPrecisionDigits;
  const maxInputDigits = validateDecimalOptionRange(
    'maxInputDigits',
    options?.maxInputDigits ?? EngineLimit.MaxDecimalInputDigits,
    1,
    hardLimit,
  );
  const maxScale = validateDecimalOptionRange(
    'maxScale',
    options?.maxScale ?? EngineLimit.MaxDecimalScale,
    0,
    hardLimit,
  );
  const maxIntermediateDigits = validateDecimalOptionRange(
    'maxIntermediateDigits',
    options?.maxIntermediateDigits ?? Math.max(maxInputDigits, EngineLimit.MaxDecimalIntermediateDigits),
    maxInputDigits,
    hardLimit,
  );
  const maxExponent = validateDecimalOptionRange(
    'maxExponent',
    options?.maxExponent ?? EngineLimit.DefaultDecimalExponentMagnitude,
    0,
    EngineLimit.MaxDecimalExponentMagnitude,
  );
  const divisionScale = validateDecimalOptionRange(
    'divisionScale',
    options?.divisionScale ?? Math.min(maxScale, EngineLimit.DecimalDivisionScale),
    0,
    maxScale,
  );
  const roundingMode = options?.roundingMode ?? RoundingMode.HalfUp;
  if (!Object.values(RoundingMode).includes(roundingMode)) {
    throw new RangeError('Invalid decimal rounding mode');
  }
  return { maxInputDigits, maxScale, maxIntermediateDigits, maxExponent, divisionScale, roundingMode };
}

/** Raw decimal parts shared by expression evaluation and display rounding. */
export function parseDecimalLexeme(text: string) {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match || match[0] !== text || (!match[2] && !match[3])) return null;
  return {
    negative: match[1] === '-',
    integer: match[2] ?? '',
    fraction: match[3] ?? '',
    exponent: match[4] === undefined ? 0 : Number(match[4]),
  };
}

export const MAX_DECIMAL_SOURCE_LENGTH = EngineLimit.MaxDecimalPrecisionDigits * 4;

export function parseNormalizedDecimal(
  text: string,
  maxInputDigits: number = EngineLimit.MaxDecimalInputDigits,
  maxScale: number = EngineLimit.MaxDecimalScale,
  maxExponent: number = EngineLimit.DefaultDecimalExponentMagnitude,
): { readonly negative: boolean; readonly coefficient: string; readonly scale: number } | 'overflow' | 'syntax' {
  // Bound parser work independently of the normalized coefficient and scale limits.
  if (text.length > MAX_DECIMAL_SOURCE_LENGTH) return 'overflow';
  const lexeme = parseDecimalLexeme(text);
  if (!lexeme) return 'syntax';
  if (Math.abs(lexeme.exponent) > maxExponent) return 'overflow';
  let scale = lexeme.fraction.length - lexeme.exponent;
  let coefficient = (lexeme.integer + lexeme.fraction).replace(/^0+/, '');
  if (coefficient.length === 0) return { negative: false, coefficient: '0', scale: 0 };
  if (scale < 0) {
    if (coefficient.length - scale > maxInputDigits) return 'overflow';
    coefficient += '0'.repeat(-scale);
    scale = 0;
  }
  while (scale > 0 && coefficient.endsWith('0')) {
    coefficient = coefficient.slice(0, -1);
    scale -= 1;
  }
  if (scale > maxScale || coefficient.length > maxInputDigits) return 'overflow';
  return { negative: lexeme.negative, coefficient, scale };
}
