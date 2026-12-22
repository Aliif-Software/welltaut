import { EngineLimit } from '../constants';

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
