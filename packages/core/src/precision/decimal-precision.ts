/**
 * Deterministic decimal and significant-figure precision utilities for @welltaut/core. Avoids IEEE-754 binary rounding
 * drift (e.g., 1.005 * 100 = 100.49999999999999) using exact decimal string scaling with BigInt arithmetic.
 */

import { EngineLimit, RoundingMode } from '../constants';
import type { RoundingMode as RoundingModeType } from '../constants';
import { parseDecimalLexeme } from './decimal-lexeme';

interface ParsedDecimal {
  negative: boolean;
  digits: string; // unsigned integer digits without leading zeros (or "0")
  scale: number; // number of fractional digits
}

function parseDecimal(input: number | string): ParsedDecimal {
  if (typeof input === 'number' && !Number.isFinite(input)) {
    throw new RangeError(`Invalid finite decimal value: "${String(input)}"`);
  }
  const raw = typeof input === 'number' ? input.toString() : input.trim();
  if (!raw || raw === 'NaN' || raw === 'Infinity' || raw === '-Infinity') {
    throw new RangeError(`Invalid finite decimal value: "${raw}"`);
  }

  if (raw.length > EngineLimit.MaxDecimalPrecisionDigits * 2 + 8) {
    throw new RangeError('Decimal text exceeds the supported length');
  }
  const lexeme = parseDecimalLexeme(raw);
  if (!lexeme) throw new RangeError('Malformed decimal string');
  const { negative, integer: intPart, fraction: fracPart, exponent: exp } = lexeme;
  if (!Number.isFinite(exp) || Math.abs(exp) > EngineLimit.MaxDecimalExponentMagnitude) {
    throw new RangeError(`Exponent magnitude exceeds ${EngineLimit.MaxDecimalExponentMagnitude}`);
  }
  let digits = (intPart + fracPart).replace(/^0+/, '') || '0';
  if (Math.max(digits.length, fracPart.length) > EngineLimit.MaxDecimalPrecisionDigits) {
    throw new RangeError(`Input digit count exceeds ${EngineLimit.MaxDecimalPrecisionDigits}`);
  }
  let scale = fracPart.length - exp;

  if (digits === '0') {
    return { negative: false, digits: '0', scale: 0 };
  }

  if (Math.abs(scale) > EngineLimit.MaxDecimalExponentMagnitude + EngineLimit.MaxDecimalPrecisionDigits) {
    throw new RangeError(`Decimal scale exceeds safe limit`);
  }

  if (scale < 0) {
    digits = digits + '0'.repeat(-scale);
    scale = 0;
  }

  return { negative, digits, scale };
}

function assertRoundingMode(mode: RoundingModeType): void {
  if (
    mode !== RoundingMode.HalfUp &&
    mode !== RoundingMode.HalfEven &&
    mode !== RoundingMode.Floor &&
    mode !== RoundingMode.Ceil
  ) {
    throw new RangeError(`Unsupported rounding mode: "${String(mode)}"`);
  }
}

function divideAndRound(numerator: bigint, divisor: bigint, negative: boolean, mode: RoundingModeType): bigint {
  const quotient = numerator / divisor;
  const remainder = numerator % divisor;
  if (remainder === 0n) return quotient;

  const twiceRem = remainder * 2n;
  switch (mode) {
    case RoundingMode.HalfUp:
      return twiceRem >= divisor ? quotient + 1n : quotient;
    case RoundingMode.HalfEven:
      if (twiceRem > divisor) return quotient + 1n;
      if (twiceRem < divisor) return quotient;
      return quotient % 2n === 0n ? quotient : quotient + 1n;
    case RoundingMode.Floor:
      return negative ? quotient + 1n : quotient;
    case RoundingMode.Ceil:
      return negative ? quotient : quotient + 1n;
    default:
      throw new RangeError(`Unsupported rounding mode: "${String(mode)}"`);
  }
}

function formatScaled(intVal: bigint, scale: number, negative: boolean): string {
  if (intVal === 0n) {
    return scale > 0 ? `0.${'0'.repeat(scale)}` : '0';
  }
  const sign = negative ? '-' : '';
  const str = intVal.toString();
  if (scale <= 0) {
    return `${sign}${str}${'0'.repeat(-scale)}`;
  }
  if (str.length <= scale) {
    return `${sign}0.${'0'.repeat(scale - str.length)}${str}`;
  }
  const split = str.length - scale;
  return `${sign}${str.slice(0, split)}.${str.slice(split)}`;
}

/** Rounds a decimal value to a fixed number of fractional places deterministically. */
export function roundFixed(
  value: number | string,
  fractionDigits: number,
  mode: RoundingModeType = RoundingMode.HalfUp,
): string {
  if (
    !Number.isInteger(fractionDigits) ||
    fractionDigits < 0 ||
    fractionDigits > EngineLimit.MaxDecimalPrecisionDigits
  ) {
    throw new RangeError(
      `fractionDigits must be an integer between 0 and ${EngineLimit.MaxDecimalPrecisionDigits}, received ${fractionDigits}`,
    );
  }
  assertRoundingMode(mode);

  const parsed = parseDecimal(value);
  if (parsed.digits === '0') {
    return formatScaled(0n, fractionDigits, false);
  }

  const rawBig = BigInt(parsed.digits);
  if (parsed.scale <= fractionDigits) {
    const scaled = rawBig * 10n ** BigInt(fractionDigits - parsed.scale);
    return formatScaled(scaled, fractionDigits, parsed.negative);
  }

  const drop = parsed.scale - fractionDigits;
  const divisor = 10n ** BigInt(drop);
  const rounded = divideAndRound(rawBig, divisor, parsed.negative, mode);
  return formatScaled(rounded, fractionDigits, parsed.negative);
}

/** Rounds a decimal value to `sigFigs` significant figures deterministically. */
export function roundSignificant(
  value: number | string,
  sigFigs: number,
  mode: RoundingModeType = RoundingMode.HalfUp,
): string {
  if (!Number.isInteger(sigFigs) || sigFigs < 1 || sigFigs > EngineLimit.MaxDecimalPrecisionDigits) {
    throw new RangeError(
      `sigFigs must be an integer between 1 and ${EngineLimit.MaxDecimalPrecisionDigits}, received ${sigFigs}`,
    );
  }
  assertRoundingMode(mode);

  const parsed = parseDecimal(value);
  if (parsed.digits === '0') {
    return sigFigs > 1 ? `0.${'0'.repeat(sigFigs - 1)}` : '0';
  }

  const digitCount = parsed.digits.length;
  // Magnitude of the leading digit (10^mag)
  const magnitude = digitCount - 1 - parsed.scale;
  const targetScale = sigFigs - 1 - magnitude;

  const rawBig = BigInt(parsed.digits);
  const drop = parsed.scale - targetScale;

  if (drop <= 0) {
    const scaled = rawBig * 10n ** BigInt(-drop);
    return formatScaled(scaled, Math.max(0, targetScale), parsed.negative);
  }

  const divisor = 10n ** BigInt(drop);
  const rounded = divideAndRound(rawBig, divisor, parsed.negative, mode);

  // Handle carry overflow (e.g., 9.99 -> 10.0 at 3 sig figs)
  const roundedStr = rounded.toString();
  if (roundedStr.length > sigFigs) {
    const adjusted = rounded / 10n;
    const adjustedScale = targetScale - 1;
    return formatScaled(adjusted, adjustedScale, parsed.negative);
  }

  return formatScaled(rounded, targetScale, parsed.negative);
}
