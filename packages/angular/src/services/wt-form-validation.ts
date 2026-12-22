import { ValidationError, emailError, requiredError } from '@angular/forms/signals';
import { ValidationRuleName, type WtField, type EngineValue, type ValidationResult } from '@welltaut/core';

import { WtFieldType } from '../constants';
import { formatDisplayValue } from '../format-display-value';
import type { NgWtField } from '../schema-transform';
import { decimalModelValue, decodeOptionDomValue } from './wt-form-model';

interface ValidationRuleSpec {
  rule: string;
  message: string;
  severity?: 'error' | 'warning';
}

const STRICT_RANGE_PATTERN = /value\s*[><]\s*/;

/** Minimal engine/schema access needed to translate WellTaut rules into Signal Form errors. */
export interface WtValidationDeps {
  isCompiled(): boolean;
  resolveField(path: string): NgWtField | undefined;
  getCoreField(path: string): Readonly<WtField> | undefined;
  isDecimalInput?(path: string): boolean;
  validateField(path: string): ValidationResult | undefined;
  toNumberOrNull(value: unknown): number | null;
  getAsyncErrors?(path: string): readonly string[];
}

/** Translates compiled validation rules into `@angular/forms/signals` errors. */
export class WtFormValidation {
  constructor(private readonly deps: WtValidationDeps) {}

  isFieldRequired(path: string): boolean {
    const checkbox = this.deps.resolveField(path)?.type === WtFieldType.Checkbox;
    return this.getValidationsForPath(path).some(({ rule }) => {
      const name = rule.trim();
      return name === ValidationRuleName.RequiredTrue || (!checkbox && name === ValidationRuleName.Required);
    });
  }

  getValidationsForPath(path: string): ValidationRuleSpec[] {
    const field = this.deps.getCoreField(path) ?? this.deps.resolveField(path);
    return field?.validations ?? [];
  }

  evaluateFieldErrors(path: string): ValidationError.WithoutFieldTree[] | undefined {
    if (!this.deps.isCompiled()) return undefined;
    const validations = this.getValidationsForPath(path);
    const asyncMessages = this.deps.getAsyncErrors?.(path) ?? [];
    if (validations.length === 0 && asyncMessages.length === 0) return undefined;

    const errors: ValidationError.WithoutFieldTree[] = [];
    // A missing value and an explicitly cleared input can look identical in a control.
    const result = validations.length ? this.deps.validateField(path) : undefined;
    if (result) {
      for (const issue of result.errors) {
        errors.push(...this.toSignalFormErrors(issue));
      }
    }
    for (const message of asyncMessages) {
      errors.push({ kind: 'wtAsync', message });
    }
    return errors.length > 0 ? errors : undefined;
  }

  coerceEngineValue(path: string, value: unknown): EngineValue {
    if (value === null || value === undefined) return null;
    const field = this.deps.resolveField(path);
    if (this.deps.isDecimalInput?.(path)) {
      if (field?.type === WtFieldType.Select || field?.type === WtFieldType.Radio) {
        if (value === '') return null;
        return decimalModelValue(decodeOptionDomValue(value, field.ui?.options));
      }
      return decimalModelValue(value);
    }
    if (Array.isArray(value)) return value as EngineValue;
    if (field?.type === WtFieldType.Number) {
      return this.deps.toNumberOrNull(value);
    }
    if (field?.type === WtFieldType.Checkbox) {
      return Boolean(value);
    }
    if (field?.type === WtFieldType.Select || field?.type === WtFieldType.Radio) {
      return decodeOptionDomValue(value, field.ui?.options);
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }
    return formatDisplayValue(value);
  }

  private toSignalFormErrors(issue: {
    readonly rule: string;
    readonly message: string;
  }): ValidationError.WithoutFieldTree[] {
    const rule = issue.rule.trim();
    if (rule === ValidationRuleName.Required || rule === ValidationRuleName.RequiredTrue) {
      return [requiredError({ message: issue.message })];
    }
    if (rule === ValidationRuleName.Email) {
      return [emailError({ message: issue.message })];
    }

    const errors: ValidationError.WithoutFieldTree[] = [{ kind: 'wt', message: issue.message }];
    if (STRICT_RANGE_PATTERN.test(rule)) {
      errors.push({ kind: 'wtRange', message: issue.message });
    }
    return errors;
  }
}
