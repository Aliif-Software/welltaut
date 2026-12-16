import '@angular/compiler';
import { CommandType, ValidationRuleName, WtEngine, WtValidation } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import type { NgWtField } from '../../src/schema-transform';
import { toNumberOrNull } from '../../src/services/wt-form-model';
import { WtFormValidation } from '../../src/services/wt-form-validation';

function createValidation(rule: string, field: NgWtField) {
  const engine = new WtEngine();
  const coreValidation = new WtValidation(engine);
  engine.compile({
    consent: {
      value: field.value ?? null,
      validations: [{ rule, message: 'msg' }],
    },
  });
  const validation = new WtFormValidation({
    isCompiled: () => engine.isCompiled(),
    resolveField: () => ({
      ...field,
      validations: [{ rule, message: 'msg' }],
    }),
    getCoreField: (path) => engine.getSchema()[path],
    validateField: (path) => coreValidation.validateField(path),
    toNumberOrNull,
  });
  return (value: string | boolean) => {
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'consent',
      payload: validation.coerceEngineValue('consent', value),
    });
    return validation.evaluateFieldErrors('consent');
  };
}

describe('WtFormValidation required semantics', () => {
  it('required accepts false and rejects empty values via Core validation', () => {
    expect(
      createValidation(ValidationRuleName.Required, {
        type: WtFieldType.Checkbox,
        value: false,
      })(false),
    ).toBeUndefined();
    expect(
      createValidation(ValidationRuleName.Required, {
        type: WtFieldType.Text,
        value: '',
      })(''),
    ).toHaveLength(1);
  });

  it('requiredTrue accepts only boolean true, including decoded boolean radio options', () => {
    const checkbox = createValidation(ValidationRuleName.RequiredTrue, {
      type: WtFieldType.Checkbox,
      value: false,
    });
    expect(checkbox(false)).toHaveLength(1);
    expect(checkbox(true)).toBeUndefined();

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
    expect(radio('true')).toBeUndefined();
    expect(radio('false')).toHaveLength(1);
  });

  it('reads committed validation once per field across multiple custom or expression rules', () => {
    const validateField = vi.fn(() => ({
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
      validateField,
      toNumberOrNull,
    });

    const errors = validation.evaluateFieldErrors('score');
    expect(validateField).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([
      { kind: 'wt', message: 'Min 10' },
      { kind: 'wtRange', message: 'Min 10' },
      { kind: 'wt', message: 'Above 5' },
      { kind: 'wtRange', message: 'Above 5' },
    ]);
  });

  it('surfaces blocking errors thrown by warning-severity validators', () => {
    const engine = new WtEngine();
    const coreValidation = new WtValidation(engine);
    coreValidation.registerValidator('explodes', () => {
      throw new Error('validator crashed');
    });
    engine.compile({
      code: {
        value: 'A',
        validations: [{ rule: 'explodes', message: 'Soft warning', severity: 'warning' }],
      },
    });

    const validation = new WtFormValidation({
      isCompiled: () => engine.isCompiled(),
      resolveField: () => ({
        type: WtFieldType.Text,
        validations: [{ rule: 'explodes', message: 'Soft warning', severity: 'warning' }],
      }),
      getCoreField: (path) => engine.getSchema()[path],
      validateField: (path) => coreValidation.validateField(path),
      toNumberOrNull,
    });

    const errors = validation.evaluateFieldErrors('code');
    expect(errors).toEqual([
      { kind: 'wt', message: 'Validation rule "explodes" threw an unexpected error' },
    ]);
    coreValidation.destroy();
    engine.destroy();
  });
});
