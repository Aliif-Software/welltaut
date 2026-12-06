import { ValidationError, emailError, requiredError } from '@angular/forms/signals';
import {
  ValidationRuleName,
  type WtField,
  type EngineValue,
  type ValidationResult,
} from '@welltaut/core';

import { WtFieldType } from '../constants';
import type { NgWtField } from '../schema-transform';
import { decodeOptionDomValue } from './wt-form-model';
import type { WtFormValue } from './wt-form.types';

interface ValidationRuleSpec {
  rule: string;
  message: string;
  severity?: 'error' | 'warning';
}

const MAX_EMAIL_LENGTH = 254;
const MAX_EMAIL_LOCAL_LENGTH = 64;
const WHITESPACE_CHAR_REGEX = /\s/;
const STRICT_RANGE_PATTERN = /value\s*[><]\s*/;

function isValidEmailAddress(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_LENGTH) return false;
  if (WHITESPACE_CHAR_REGEX.test(value)) return false;
  const atIndex = value.indexOf('@');
  if (atIndex <= 0 || atIndex !== value.lastIndexOf('@')) return false;
  const local = value.slice(0, atIndex);
  const domain = value.slice(atIndex + 1);
  if (local.length > MAX_EMAIL_LOCAL_LENGTH || domain.length === 0) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => label.length > 0);
}

/** Minimal engine/schema access needed to translate WellTaut rules into Signal Form errors. */
export interface WtValidationDeps {
  isCompiled(): boolean;
  resolveField(path: string): NgWtField | undefined;
  getCoreField(path: string): Readonly<WtField> | undefined;
  validateFieldValue(path: string, value: EngineValue): ValidationResult;
  toNumberOrNull(value: unknown): number | null;
  getAsyncErrors?(path: string): readonly string[];
}

/** Translates authoring-schema validation rules into `@angular/forms/signals` errors. */
export class WtFormValidation {
  constructor(private readonly deps: WtValidationDeps) {}

  isFieldRequired(path: string): boolean {
    return this.getValidationsForPath(path).some(
      (v) =>
        v.rule.trim() === ValidationRuleName.Required ||
        v.rule.trim() === ValidationRuleName.RequiredTrue,
    );
  }

  getValidationsForPath(path: string): ValidationRuleSpec[] {
    return (
      this.deps.resolveField(path)?.validations ?? this.deps.getCoreField(path)?.validations ?? []
    );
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
      errors.push(...this.evaluateSingleRule(rawValue, validation, getCoreResult));
    }
    for (const message of asyncMessages) {
      errors.push({ kind: 'wtAsync', message });
    }
    return errors.length > 0 ? errors : undefined;
  }

  coerceEngineValue(path: string, value: unknown): EngineValue {
    if (value === undefined) return null;
    if (Array.isArray(value)) return value as EngineValue;

    const field = this.deps.resolveField(path);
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
    rawValue: WtFormValue,
    validation: ValidationRuleSpec,
    getCoreResult: () => ValidationResult,
  ): ValidationError.WithoutFieldTree[] {
    if ((validation.severity ?? 'error') === 'warning') return [];

    const rule = validation.rule.trim();
    if (rule === ValidationRuleName.Required) {
      return this.isEmptyValue(rawValue) ? [requiredError({ message: validation.message })] : [];
    }
    if (rule === ValidationRuleName.RequiredTrue) {
      return rawValue === true ? [] : [requiredError({ message: validation.message })];
    }
    if (rule === ValidationRuleName.Email) {
      if (this.isEmptyValue(rawValue)) return [];
      const isValid = typeof rawValue === 'string' && isValidEmailAddress(rawValue);
      return isValid ? [] : [emailError({ message: validation.message })];
    }

    const result = getCoreResult();
    const isViolated = result.errors.some((e) => e.rule.trim() === rule);
    if (!isViolated) return [];

    const errors: ValidationError.WithoutFieldTree[] = [
      { kind: 'wt', message: validation.message },
    ];
    if (STRICT_RANGE_PATTERN.test(rule)) {
      errors.push({ kind: 'wtRange', message: validation.message });
    }
    return errors;
  }

  private isEmptyValue(value: WtFormValue): boolean {
    if (value === null || value === undefined || value === '') return true;
    return typeof value === 'number' && Number.isNaN(value);
  }
}
