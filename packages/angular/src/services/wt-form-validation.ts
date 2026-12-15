import { ValidationError, emailError, requiredError } from '@angular/forms/signals';
import {
  ValidationRuleName,
  type WtField,
  type EngineValue,
  type ValidationResult,
} from '@welltaut/core';

import { WtFieldType } from '../constants';
import type { NgWtField } from '../schema-transform';
import { decimalModelValue, decodeOptionDomValue } from './wt-form-model';
import type { WtFormValue } from './wt-form.types';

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
  validateFieldValue(path: string, value: EngineValue): ValidationResult;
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
      return (
        name === ValidationRuleName.RequiredTrue ||
        (!checkbox && name === ValidationRuleName.Required)
      );
    });
  }

  getValidationsForPath(path: string): ValidationRuleSpec[] {
    const field = this.deps.getCoreField(path) ?? this.deps.resolveField(path);
    return field?.validations ?? [];
  }

  evaluateFieldErrors(
    path: string,
    rawValue: WtFormValue,
  ): ValidationError.WithoutFieldTree[] | undefined {
    if (!this.deps.isCompiled()) return undefined;
    const validations = this.getValidationsForPath(path);
    const asyncMessages = this.deps.getAsyncErrors?.(path) ?? [];
    if (validations.length === 0 && asyncMessages.length === 0) return undefined;

    const errors: ValidationError.WithoutFieldTree[] = [];
    let coreResult: ValidationResult | undefined;
    const getCoreResult = (): ValidationResult => {
      if (coreResult === undefined) {
        coreResult = this.deps.validateFieldValue(path, this.coerceEngineValue(path, rawValue));
      }
      return coreResult;
    };

    for (const validation of validations) {
      errors.push(...this.evaluateSingleRule(validation, getCoreResult));
    }
    for (const message of asyncMessages) {
      errors.push({ kind: 'wtAsync', message });
    }
    return errors.length > 0 ? errors : undefined;
  }

  coerceEngineValue(path: string, value: unknown): EngineValue {
    const field = this.deps.resolveField(path);
    if (this.deps.isDecimalInput?.(path)) {
      if (field?.type === WtFieldType.Select || field?.type === WtFieldType.Radio) {
        if (value === '' || value == null) return null;
        return decimalModelValue(decodeOptionDomValue(value, field.ui?.options));
      }
      return decimalModelValue(value);
    }
    if (value === undefined) return null;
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
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      return value;
    }
    return String(value);
  }

  private evaluateSingleRule(
    validation: ValidationRuleSpec,
    getCoreResult: () => ValidationResult,
  ): ValidationError.WithoutFieldTree[] {
    if ((validation.severity ?? 'error') === 'warning') return [];

    const rule = validation.rule.trim();
    const result = getCoreResult();
    const isViolated = result.errors.some((e) => e.rule.trim() === rule);
    if (!isViolated) return [];

    if (rule === ValidationRuleName.Required || rule === ValidationRuleName.RequiredTrue) {
      return [requiredError({ message: validation.message })];
    }
    if (rule === ValidationRuleName.Email) {
      return [emailError({ message: validation.message })];
    }

    const errors: ValidationError.WithoutFieldTree[] = [
      { kind: 'wt', message: validation.message },
    ];
    if (STRICT_RANGE_PATTERN.test(rule)) {
      errors.push({ kind: 'wtRange', message: validation.message });
    }
    return errors;
  }
}
