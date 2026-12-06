import type { WtField, WtSchema } from '@welltaut/core';

import { WtFieldType } from '../constants';
import type { NgWtField } from '../schema-transform';
import type { WtFormModel, WtFormValue } from './wt-form.types';

export interface WtModelDeps {
  getSchema(): Readonly<WtSchema>;
  getValue(path: string): unknown;
  resolveField(path: string): NgWtField | undefined;
}

export function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === '' || value === undefined) return null;
  if (typeof value === 'number') return Number.isNaN(value) ? null : value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isNaN(parsed) ? null : parsed;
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

  normalizeValue(path: string, value: unknown): WtFormValue {
    const type = this.deps.resolveField(path)?.type;
    if (type === WtFieldType.Number) return toNumberOrNull(value);
    if (type === WtFieldType.Checkbox) return Boolean(value);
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
