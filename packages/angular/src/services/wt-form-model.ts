import {
  canonicalDecimal,
  DecimalError,
  ErrorCode,
  WtProtocolError,
  type DecimalOptions,
  type EngineValue,
  type WtSchema,
} from '@welltaut/core';
import { serializeOptionArray } from '@welltaut/internal-focus';

import { WtFieldType } from '../constants';
import { formatDisplayValue } from '../format-display-value';
import type { NgWtField } from '../schema-transform';
import type { WtFormModel, WtFormValue } from './wt-form.types';

export interface WtModelDeps {
  getSchema(): Readonly<WtSchema>;
  getValue(path: string): unknown;
  isDecimalInput?(path: string): boolean;
  getDecimalOptions?(): DecimalOptions | undefined;
  resolveField(path: string): NgWtField | undefined;
}

export function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === '' || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function decimalModelValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  throw new WtProtocolError(ErrorCode.InvalidCommand, 'Decimal inputs require a decimal string or null');
}

export function isTextInput(type: string | undefined): boolean {
  return type === WtFieldType.Text || type === WtFieldType.Textarea;
}

export interface TypedOptionLike {
  readonly value: EngineValue;
}

export function hasOptionValueCollision(options: readonly TypedOptionLike[] | undefined): boolean {
  if (!options || options.length === 0) return false;
  let zero = false;
  for (const { value } of options) {
    if (value === undefined) throw new TypeError('An option must have a defined value.');
    if (value === 0) {
      if (zero)
        throw new TypeError('Options cannot contain duplicate zero values. The engine stores both signs as zero.');
      zero = true;
    }
  }
  const seen = new Set<string>();
  for (const opt of options) {
    if (
      opt.value === null ||
      opt.value === '' ||
      Array.isArray(opt.value) ||
      (typeof opt.value === 'string' && (opt.value.startsWith('array:') || opt.value.startsWith('graph:')))
    ) {
      return true;
    }
    const key = formatDisplayValue(opt.value);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function encodeOptionDomValueWithMode(value: unknown, useTyped: boolean): string {
  if (value === undefined) return '';
  if (value === null) return useTyped ? 'null:' : '';
  if (Array.isArray(value)) return serializeOptionArray(value);
  const text = formatDisplayValue(value);
  return useTyped ? `${typeof value}:${text}` : text;
}

export function encodeOptionDomValue(value: unknown, options: readonly TypedOptionLike[] | undefined): string {
  return encodeOptionDomValueWithMode(value, hasOptionValueCollision(options));
}

export function decodeOptionDomValue(value: unknown, options: readonly TypedOptionLike[] | undefined): EngineValue {
  if (!options || options.length === 0) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    return formatDisplayValue(value);
  }
  const useTyped = hasOptionValueCollision(options);
  if (typeof value === 'string') {
    if (useTyped) {
      const exact = options.find((opt) => encodeOptionDomValueWithMode(opt.value, true) === value);
      if (exact) return exact.value;
      return value;
    }
    const exactString = options.find((opt) => typeof opt.value === 'string' && opt.value === value);
    if (exactString) return exactString.value;
    const matched = options.find((opt) => encodeOptionDomValueWithMode(opt.value, false) === value);
    if (matched) return matched.value;
    return value;
  }
  if (Array.isArray(value)) {
    const encoded = encodeOptionDomValueWithMode(value, useTyped);
    const matched = options.find((opt) => encodeOptionDomValueWithMode(opt.value, useTyped) === encoded);
    if (matched) return matched.value;
    return formatDisplayValue(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return formatDisplayValue(value);
}

/** Builds and normalizes the flat Signal Form model from committed engine values. */
export class WtFormModelBuilder {
  constructor(private readonly deps: WtModelDeps) {}

  buildModel(): WtFormModel {
    const model: WtFormModel = {};
    for (const [path, field] of Object.entries(this.deps.getSchema())) {
      if (field.rule || field.collection || field.group) continue;
      model[path] = this.getDisplayValue(path);
    }
    return model;
  }

  // Signal Forms omits undefined children. Only the controls need display placeholders.
  getDisplayValue(path: string): WtFormValue {
    const value = this.deps.getValue(path);
    const resolved = this.deps.resolveField(path);
    const type = resolved?.type;
    if (isTextInput(type) && this.deps.isDecimalInput?.(path)) return decimalModelValue(value);
    if (type === WtFieldType.Number) {
      if (this.deps.isDecimalInput?.(path)) return decimalModelValue(value);
      return toNumberOrNull(value);
    }
    if (type === WtFieldType.Checkbox) return Boolean(value);
    if (type === WtFieldType.Select || type === WtFieldType.Radio) {
      const options = resolved?.ui?.options;
      if (this.deps.isDecimalInput?.(path) && typeof value === 'string') {
        const decimalOptions = this.deps.getDecimalOptions?.();
        const match = options?.find((option) => {
          if (typeof option.value !== 'string' || option.value === '') return false;
          try {
            return canonicalDecimal(option.value, decimalOptions) === value;
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
            return false;
          }
        });
        return encodeOptionDomValue(match?.value ?? value, options);
      }
      return encodeOptionDomValue(value, options);
    }
    if (value === null || value === undefined) return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    return formatDisplayValue(value);
  }
}
