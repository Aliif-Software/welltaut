import type { EngineValue } from '@welltaut/core';

import { formatDisplayValue } from './format-display-value';
import type { WtSelectOption } from './wt-field.types';

/** Detect whether any two options stringify to the same HTML DOM attribute value (e.g. `1` vs `'1'`). */
export function hasOptionStringCollision(options: readonly WtSelectOption[] | undefined): boolean {
  if (!options || options.length < 2) return false;
  const seen = new Set<string>();
  for (const option of options) {
    const key = String(option.value);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function encodeOptionValue(value: EngineValue | undefined, useTypedEncoding: boolean): string {
  if (value === null || value === undefined) return '';
  const text = formatDisplayValue(value);
  return useTypedEncoding ? `${typeof value}:${text}` : text;
}

export function decodeOptionValue(
  raw: string,
  options: readonly WtSelectOption[] | undefined,
  useTypedEncoding: boolean,
): EngineValue {
  if (!options || options.length === 0) return raw;
  if (useTypedEncoding) {
    const exact = options.find((opt) => `${typeof opt.value}:${String(opt.value)}` === raw);
    if (exact) return exact.value;
  }
  const matched = options.find((opt) => String(opt.value) === raw);
  return matched ? matched.value : raw;
}
