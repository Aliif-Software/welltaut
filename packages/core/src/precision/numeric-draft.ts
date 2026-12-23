import { DecimalArithmetic, DecimalError, type DecimalOptions } from './big-decimal';

export interface NumericDraftOptions {
  readonly exact?: boolean;
  readonly integer?: boolean;
  readonly decimal?: DecimalOptions;
  readonly normalize?: (raw: string) => string;
}

export type NumericDraftResult =
  | { readonly kind: 'empty'; readonly value: null }
  | { readonly kind: 'incomplete' | 'invalid' }
  | { readonly kind: 'value'; readonly value: number | string };

/** Convert common Arabic digits and the explicitly supplied decimal separator. */
export function normalizeNumericText(raw: string, decimalSeparator = '.'): string {
  const digits = raw.replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (digit) => String(digit.charCodeAt(0) & 15));
  if (decimalSeparator === '' || decimalSeparator === '.') return digits;
  // A second separator should fail the decimal grammar rather than silently becoming a grouping mark.
  return digits.includes('.') ? digits : digits.replaceAll(decimalSeparator, '.');
}

export function parseNumericDraft(raw: string, options?: NumericDraftOptions): NumericDraftResult {
  const normalized = options?.normalize?.(raw);
  const text = (typeof normalized === 'string' ? normalized : raw).trim();
  if (text === '') return raw.trim() === '' ? { kind: 'empty', value: null } : { kind: 'invalid' };
  if (options?.integer) {
    if (text === '+' || text === '-') return { kind: 'incomplete' };
    if (!/^[+-]?\d+$/.test(text)) return { kind: 'invalid' };
  } else if (/^[+-]?(?:\.|(?:\d+(?:\.\d*)?|\.\d+)[eE][+-]?)?$/.test(text)) {
    return { kind: 'incomplete' };
  } else if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    return { kind: 'invalid' };
  }
  if (!options?.exact) {
    const value = Number(text);
    if (!Number.isFinite(value) || (options?.integer && !Number.isSafeInteger(value))) {
      return { kind: 'invalid' };
    }
    return { kind: 'value', value: value === 0 ? 0 : value };
  }
  try {
    const parsed = new DecimalArithmetic(options.decimal).parse(text);
    return { kind: 'value', value: parsed.toString() };
  } catch (error) {
    if (!(error instanceof DecimalError)) throw error;
    return { kind: 'invalid' };
  }
}
