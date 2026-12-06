import { EngineLimit } from '../constants';
import { parseDecimalLexeme } from './decimal-lexeme';

const MAX_ROUND_DIGITS = EngineLimit.MaxRoundDigits;
const DIGIT_FIVE = 53;

interface ParsedDecimal {
  readonly negative: boolean;
  readonly digits: string;
  readonly integerLength: number;
  readonly exponent: number;
}

function parseDecimal(value: number): ParsedDecimal | null {
  if (!Number.isFinite(value)) return null;
  const lexeme = parseDecimalLexeme(String(value));
  if (!lexeme) return null;
  const { negative, integer: integerDigits, fraction: fractionDigits, exponent } = lexeme;
  return {
    negative,
    digits: `${integerDigits}${fractionDigits}`,
    integerLength: integerDigits.length,
    exponent,
  };
}

function roundDigits(digits: string, keep: number): bigint {
  if (keep < 0) return 0n;
  if (keep === 0) {
    return digits.length > 0 && digits.charCodeAt(0) >= DIGIT_FIVE ? 1n : 0n;
  }
  if (keep >= digits.length) {
    return BigInt(digits + '0'.repeat(keep - digits.length));
  }
  const kept = digits.slice(0, keep);
  const next = digits.charCodeAt(keep);
  return BigInt(kept) + (next >= DIGIT_FIVE ? 1n : 0n);
}

/** Scale a finite number to an integer using half-away-from-zero string math. */
export function scaleDecimal(value: number, places: number): bigint | null {
  const parsed = parseDecimal(value);
  if (!parsed) return null;
  const keep = parsed.integerLength + parsed.exponent + places;
  const rounded = roundDigits(parsed.digits, keep);
  return parsed.negative ? -rounded : rounded;
}

/** Format an integer scaled by `places` as a JS number without double rounding. */
export function formatScaled(scaled: bigint, places: number): number {
  const negative = scaled < 0n;
  const magnitude = negative ? -scaled : scaled;
  let text: string;
  if (places > 0) {
    const factor = 10n ** BigInt(places);
    const integerPart = magnitude / factor;
    const fractionPart = magnitude % factor;
    text = `${integerPart}.${fractionPart.toString().padStart(places, '0')}`;
  } else if (places < 0) {
    text = (magnitude * 10n ** BigInt(-places)).toString();
  } else {
    text = magnitude.toString();
  }
  const result = Number(text) * (negative ? -1 : 1);
  return result === 0 ? 0 : result;
}

/** Round a number to an integer digit count using half-away-from-zero. */
export function roundDecimal(value: number, digits: number): number {
  if (!Number.isFinite(value) || !Number.isInteger(digits) || Math.abs(digits) > MAX_ROUND_DIGITS) {
    return NaN;
  }
  if (value === 0) return 0;
  const scaled = scaleDecimal(value, digits);
  if (scaled === null) return NaN;
  return formatScaled(scaled, digits);
}
