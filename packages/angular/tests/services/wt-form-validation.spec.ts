import '@angular/compiler';
import { ValidationRuleName } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import type { NgWtField } from '../../src/schema-transform';
import { toNumberOrNull } from '../../src/services/wt-form-model';
import { WtFormValidation } from '../../src/services/wt-form-validation';

function createValidation(rule: string): WtFormValidation {
  return new WtFormValidation({
    isCompiled: () => true,
    resolveField: () =>
      ({
        type: WtFieldType.Checkbox,
        validations: [{ rule, message: 'msg' }],
      }) as NgWtField,
    getCoreField: () => undefined,
    validateFieldValue: () => ({ path: '', valid: true, errors: [], warnings: [] }),
    toNumberOrNull,
  });
}

describe('WtFormValidation required semantics', () => {
  it('required accepts false and rejects empty values', () => {
    expect(
      createValidation(ValidationRuleName.Required).evaluateFieldErrors('consent', false),
    ).toBeUndefined();
    expect(
      createValidation(ValidationRuleName.Required).evaluateFieldErrors('consent', ''),
    ).toHaveLength(1);
  });

  it('requiredTrue accepts only true', () => {
    expect(
      createValidation(ValidationRuleName.RequiredTrue).evaluateFieldErrors('consent', false),
    ).toHaveLength(1);
    expect(
      createValidation(ValidationRuleName.RequiredTrue).evaluateFieldErrors('consent', true),
    ).toBeUndefined();
  });

  it('invokes validateFieldValue once per field across multiple custom/expression rules', () => {
    const validateFieldValue = vi.fn(() => ({
      path: 'score',
      valid: false,
      errors: [
        { rule: 'value >= 10', message: 'Min 10', severity: 'error' as const },
        { rule: 'value > 5', message: 'Above 5', severity: 'error' as const },
      ],
      warnings: [],
    }));

    const validation = new WtFormValidation({
      isCompiled: () => true,
      resolveField: () =>
        ({
          type: WtFieldType.Number,
          validations: [
            { rule: 'value >= 10', message: 'Min 10' },
            { rule: 'value > 5', message: 'Above 5' },
            { rule: 'value <= 100', message: 'Max 100' },
          ],
        }) as NgWtField,
      getCoreField: () => undefined,
      validateFieldValue,
      toNumberOrNull,
    });

    const errors = validation.evaluateFieldErrors('score', 2);
    expect(validateFieldValue).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([
      { kind: 'wt', message: 'Min 10' },
      { kind: 'wtRange', message: 'Min 10' },
      { kind: 'wt', message: 'Above 5' },
      { kind: 'wtRange', message: 'Above 5' },
    ]);
  });
});
