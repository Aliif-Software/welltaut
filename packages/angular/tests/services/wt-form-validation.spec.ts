import '@angular/compiler';
import { ValidationRuleName, WtEngine, WtValidation } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import type { NgWtField } from '../../src/schema-transform';
import { toNumberOrNull } from '../../src/services/wt-form-model';
import { WtFormValidation } from '../../src/services/wt-form-validation';

function createValidation(rule: string, field: NgWtField): WtFormValidation {
  const engine = new WtEngine();
  const coreValidation = new WtValidation(engine);
  engine.compile({
    consent: {
      value: field.value ?? null,
      validations: [{ rule, message: 'msg' }],
    },
  });
  return new WtFormValidation({
    isCompiled: () => engine.isCompiled(),
    resolveField: () => ({
      ...field,
      validations: [{ rule, message: 'msg' }],
    }),
    getCoreField: (path) => engine.getSchema()[path],
    validateFieldValue: (path, value) => coreValidation.validateFieldValue(path, value),
    toNumberOrNull,
  });
}

describe('WtFormValidation required semantics', () => {
  it('required accepts false and rejects empty values via Core validation', () => {
    expect(
      createValidation(ValidationRuleName.Required, {
        type: WtFieldType.Checkbox,
        value: false,
      }).evaluateFieldErrors('consent', false),
    ).toBeUndefined();
    expect(
      createValidation(ValidationRuleName.Required, {
        type: WtFieldType.Text,
        value: '',
      }).evaluateFieldErrors('consent', ''),
    ).toHaveLength(1);
  });

  it('requiredTrue accepts only boolean true, including decoded boolean radio options', () => {
    const checkbox = createValidation(ValidationRuleName.RequiredTrue, {
      type: WtFieldType.Checkbox,
      value: false,
    });
    expect(checkbox.evaluateFieldErrors('consent', false)).toHaveLength(1);
    expect(checkbox.evaluateFieldErrors('consent', true)).toBeUndefined();

    const radio = createValidation(ValidationRuleName.RequiredTrue, {
      type: WtFieldType.Radio,
      value: true,
      ui: {
        options: [
          { label: 'Yes', value: true },
          { label: 'No', value: false },
        ],
      },
    });
    expect(radio.evaluateFieldErrors('consent', 'true')).toBeUndefined();
    expect(radio.evaluateFieldErrors('consent', 'false')).toHaveLength(1);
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
