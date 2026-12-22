import '@angular/compiler';
import { runInInjectionContext, signal } from '@angular/core';
import { AsyncValidationService, CommandType } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFormComponent } from '../src/components';
import { WtFieldType } from '../src/constants';
import { bindInput } from './helpers/bind-input';
import { createFormScope } from './helpers/form-scope';

describe('validation updates', () => {
  it('publishes direct validator replacements to the Angular signal and observable before status', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      engineService.registerValidator('check', () => true);
      formService.createForm({
        version: '1',
        fields: {
          code: {
            type: WtFieldType.Text,
            value: 'a',
            validations: [{ rule: 'check', message: 'Invalid' }],
          },
        },
      });
      const validation = engineService.getValidation();
      if (!validation) throw new Error('Missing validation');
      const events: string[] = [];
      const subscription = engineService.validations$.subscribe((results) =>
        events.push(`results ${results[0]?.valid}`),
      );
      const stop = validation.subscribeToValidationStatus(() => {
        events.push(`status ${engineService.validations()[0]?.valid} ${formService.valid()}`);
      });
      expect(formService.valid()).toBe(true);
      events.length = 0;
      validation.registerValidator('check', () => false);
      validation.registerValidator('check', () => false);
      expect(events).toEqual(['results false', 'status false false']);
      stop();
      subscription.unsubscribe();
    } finally {
      scope.destroy();
    }
  });

  it('publishes post-compile validator changes immediately and skips equivalent replacements', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      engineService.registerValidator('allowed', () => true);
      formService.createForm({
        version: '1',
        fields: {
          code: {
            type: WtFieldType.Text,
            value: 'A',
            validations: [{ rule: 'allowed', message: 'Rejected' }],
          },
        },
      });
      const slice = engineService.selectFieldSlice('code');
      const listener = vi.fn();
      const subscription = engineService.validations$.subscribe(listener);
      const onResults = vi.fn();
      const unsubscribe = engineService.getValidation()?.subscribeToValidations(onResults);
      onResults.mockClear();
      expect(formService.valid()).toBe(true);
      expect(slice().isValid).toBe(true);
      listener.mockClear();
      engineService.registerValidator(' allowed ', () => false);
      expect(engineService.validations()).toMatchObject([{ path: 'code', valid: false }]);
      expect(listener).toHaveBeenCalledExactlyOnceWith(engineService.validations());
      expect(onResults).toHaveBeenCalledExactlyOnceWith(engineService.validations());
      expect(slice().isValid).toBe(false);
      expect(formService.valid()).toBe(false);
      engineService.registerValidator('allowed', () => false);
      expect(listener).toHaveBeenCalledTimes(1);
      engineService.registerValidator('allowed', () => true);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(onResults).toHaveBeenCalledTimes(2);
      unsubscribe?.();
      expect(formService.valid()).toBe(true);
      expect(slice().isValid).toBe(true);
      subscription.unsubscribe();
    } finally {
      scope.destroy();
    }
  });

  it('surfaces async validation errors and computed-field validation/evaluation errors in formService validity', async () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: {
        username: { type: WtFieldType.Text, value: 'ada' },
        divisor: { type: WtFieldType.Number, value: 2 },
        ratio: {
          type: WtFieldType.Computed,
          rule: '10 / divisor',
          validations: [{ rule: 'value <= 10', message: 'Ratio too high' }],
        },
      },
    });

    expect(scope.formService.valid()).toBe(true);
    expect(scope.formService.status()).toBe('VALID');

    // Computed field validation error
    scope.engineService.setValue('divisor', 0.5);
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.status()).toBe('INVALID');
    expect(scope.formService.hasError('ratio')).toBe(true);
    expect(scope.formService.getErrors('ratio')[0]?.message).toBe('Ratio too high');

    // Computed field evaluation error (division by zero)
    scope.engineService.setValue('divisor', 0);
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.hasError('ratio')).toBe(true);
    expect(
      scope.formService
        .getErrors('ratio')
        .some((e) => e.kind === 'wtEval' && /division by zero/i.test(e.message ?? '')),
    ).toBe(true);

    // Restore valid ratio, then fail async validation on editable field
    scope.engineService.setValue('divisor', 2);
    expect(scope.formService.valid()).toBe(true);

    const validationInstance = scope.engineService.getValidation();
    expect(validationInstance).not.toBeNull();
    if (!validationInstance) return;
    const asyncService = new AsyncValidationService(validationInstance, { debounceMs: 0 });
    asyncService.registerAsyncValidator('username', async ({ path }) => ({
      path,
      valid: false,
      message: 'Already taken',
    }));

    scope.engineService.setValue('username', 'taken-name');
    await asyncService.validateAsync('username', 'taken-name');
    await scope.engineService.getValidationSummary();
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.hasError('username')).toBe(true);
    expect(scope.formService.getErrors('username').some((e) => e.message === 'Already taken')).toBe(true);
  });

  it('clears async results in the signal and observable immediately on cancellation', async () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: { code: { type: WtFieldType.Text, value: 'A' } },
    });
    const validation = scope.engineService.getValidation();
    if (!validation) throw new Error('Expected a compiled form');
    const checks = new AsyncValidationService(validation, { debounceMs: 0 });
    checks.registerAsyncValidator('code', async ({ path }) => ({
      path,
      valid: false,
      message: 'Taken',
    }));
    const seen: boolean[] = [];
    const sub = scope.engineService.validations$.subscribe((results) =>
      seen.push(results.every((result) => result.valid)),
    );
    await checks.validateAsync('code', 'A');
    expect(seen.at(-1)).toBe(false);
    checks.cancelAllPending();
    expect(scope.engineService.validations()).toEqual(validation.getValidationResults());
    expect(seen.at(-1)).toBe(true);
    expect(scope.formService.valid()).toBe(true);
    sub.unsubscribe();
    checks.destroy();
    scope.destroy();
  });

  it('keeps observing async validation status after an identical PatchMetadata write', async () => {
    const scope = createFormScope();
    const formComp = runInInjectionContext(scope.injector, () => new WtFormComponent());
    bindInput(
      formComp,
      'schema',
      signal({
        version: '1',
        fields: { code: { type: WtFieldType.Text, value: 'A' } },
      }),
    );
    formComp.ngOnInit();
    const statuses: string[] = [];
    formComp.statusChange.subscribe((status) => statuses.push(status));

    scope.engineService.getEngine()?.dispatch({
      type: CommandType.PatchMetadata,
      path: 'code',
      payload: { value: 'A' },
    });

    const validation = scope.engineService.getValidation();
    if (!validation) throw new Error('Expected validation');
    const checks = new AsyncValidationService(validation, { debounceMs: 0 });
    checks.registerAsyncValidator('code', async ({ path }) => ({
      path,
      valid: false,
      message: 'Taken',
    }));
    await checks.validateAsync('code', 'A');
    expect(statuses.at(-1)).toBe('INVALID');

    checks.destroy();
    formComp.ngOnDestroy();
    scope.destroy();
  });
});
