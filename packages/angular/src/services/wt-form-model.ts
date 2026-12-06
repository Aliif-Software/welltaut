import {
  canonicalDecimal,
  DecimalError,
  ErrorCode,
  WtProtocolError,
  type DecimalOptions,
  type WtField,
  type WtSchema,
} from '@welltaut/core';

import { WtFieldType } from '../constants';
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
  throw new WtProtocolError(
    ErrorCode.InvalidCommand,
    'Decimal inputs require a decimal string or null',
  );
}

export interface TypedOptionLike {
  readonly value: string | number | boolean;
}

export function hasOptionValueCollision(options: readonly TypedOptionLike[] | undefined): boolean {
  if (!options || options.length < 2) return false;
  const seen = new Set<string>();
  for (const opt of options) {
    const key = String(opt.value);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

export function encodeOptionDomValue(
  value: unknown,
  options: readonly TypedOptionLike[] | undefined,
): string {
  if (value === null || value === undefined) return '';
  if (hasOptionValueCollision(options)) {
    return `${typeof value}:${String(value)}`;
  }
  return String(value);
}

export function decodeOptionDomValue(
  value: unknown,
  options: readonly TypedOptionLike[] | undefined,
): string | number | boolean {
  if (!options || options.length === 0) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    return String(value ?? '');
  }
  const useTyped = hasOptionValueCollision(options);
  if (typeof value === 'string') {
    if (useTyped) {
      const exact = options.find((opt) => `${typeof opt.value}:${String(opt.value)}` === value);
      if (exact) return exact.value;
    }
    const exactString = options.find((opt) => typeof opt.value === 'string' && opt.value === value);
    if (exactString) return exactString.value;
    const matched = options.find((opt) => String(opt.value) === value);
    if (matched) return matched.value;
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  return String(value ?? '');
}

/** Builds and normalizes the flat Signal Form model from engine values and schema defaults. */
export class WtFormModelBuilder {
  constructor(private readonly deps: WtModelDeps) {}

  buildModel(): WtFormModel {
    const model: WtFormModel = {};
    for (const [path, field] of Object.entries(this.deps.getSchema())) {
      if (field.rule || field.collection || field.group) continue;
      model[path] = this.getEffectiveValue(path, field);
    }
    return model;
  }

  getEffectiveValue(path: string, coreField?: WtField): WtFormValue {
    const raw = this.deps.getValue(path);
    if (raw !== undefined) return this.normalizeValue(path, raw);
    const field = coreField ?? this.deps.getSchema()[path];
    if (field?.value !== undefined) return this.normalizeValue(path, field.value);
    return this.getDefaultValue(path);
  }

  normalizeModelValue(path: string, value: unknown): WtFormValue {
    const resolved = this.deps.resolveField(path);
    const type = resolved?.type;
    if (type === WtFieldType.Select || type === WtFieldType.Radio) {
      if (value === null || value === undefined || value === '') return '';
      if (this.deps.isDecimalInput?.(path)) decimalModelValue(value);
      const options = resolved?.ui?.options;
      if (
        typeof value === 'string' &&
        hasOptionValueCollision(options) &&
        options?.some((opt) => `${typeof opt.value}:${String(opt.value)}` === value)
      ) {
        return value;
      }
      return encodeOptionDomValue(value, options);
    }
    return this.normalizeValue(path, value);
  }

  normalizeValue(path: string, value: unknown): WtFormValue {
    const resolved = this.deps.resolveField(path);
    const type = resolved?.type;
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
    return String(value);
  }

  private getDefaultValue(path: string): WtFormValue {
    const type = this.deps.resolveField(path)?.type;
    if (type === WtFieldType.Number) return null;
    if (type === WtFieldType.Checkbox) return false;
    return '';
  }
}
