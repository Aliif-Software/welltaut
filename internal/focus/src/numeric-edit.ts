import { parseNumericDraft, type NumericDraftOptions, type NumericDraftResult } from '@welltaut/core';

// Only select the input syntax here. Core still enforces precision, scale
// and integer constraints, including for out-of-range ASCII decimals.
export function hasDecimalSyntax(text: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.trim());
}

// A locale parser may strip the decimal point from a canonical value as a
// grouping mark. Keep the accepted edit in that case, even after blur.
export function canClearNumericEdit(display: string, normalize?: (text: string) => string): boolean {
  if (!display || !normalize) return true;
  const normalized = normalize(display);
  return typeof normalized !== 'string' || normalized.trim() === display;
}

// Only a restored display can start a canonical edit. A user-typed grouping
// mark can also parse to the committed value, especially after a trailing dot.
export function parseNumericEdit(
  raw: string,
  previous: string,
  value: unknown,
  mode: boolean | undefined,
  options?: NumericDraftOptions,
): { canonical: boolean; parsed: NumericDraftResult } {
  const canonical =
    !!options?.normalize &&
    /^[0-9.eE+-]+$/.test(raw.trim()) &&
    (mode ??
      (previous.includes('.') &&
        !canClearNumericEdit(previous, options.normalize) &&
        (typeof value === 'string' || typeof value === 'number') &&
        previous === String(value)));
  if (!canonical) return { canonical, parsed: parseNumericDraft(raw, options) };
  const { normalize: _normalize, ...ascii } = options;
  return { canonical, parsed: parseNumericDraft(raw, ascii) };
}
