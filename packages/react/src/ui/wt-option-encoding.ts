import type { EngineValue } from '@welltaut/core';
import { serializeOptionArray } from '@welltaut/internal-focus';

import { formatDisplayValue } from './format-display-value';

interface Option {
  readonly label: string;
  readonly value: EngineValue;
}

/** Detect whether any two options collide as DOM values or require typed encoding (e.g. `1` vs `'1'`, arrays). */
export function hasOptionStringCollision(options: readonly Option[] | undefined): boolean {
  if (!options || options.length === 0) return false;
  const seen = new Set<string>();
  for (const option of options) {
    if (Array.isArray(option.value)) return true;
    const key = formatDisplayValue(option.value);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function encodeOptionValue(value: EngineValue | undefined, useTypedEncoding: boolean): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) return serializeOptionArray(value);
  const text = formatDisplayValue(value);
  return useTypedEncoding ? `${typeof value}:${text}` : text;
}

export function decodeOptionValue(
  raw: string,
  options: readonly Option[] | undefined,
  useTypedEncoding: boolean,
): EngineValue {
  if (!options || options.length === 0) return raw;
  const matched = options.find((opt) => encodeOptionValue(opt.value, useTypedEncoding) === raw);
  return matched ? matched.value : raw;
}
