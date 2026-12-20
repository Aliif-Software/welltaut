import { describe, it, expect, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior } from '../src/core/model';
import { AsyncValidationService } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

describe('validation and hidden fields', () => {
  it('skips hidden fields during validation', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      flag: { value: false },
      hiddenRequired: {
        value: '',
        visibility: { onHide: HiddenValueBehavior.Omit, rule: 'flag' },
        validations: [{ rule: ValidationRuleName.Required, message: 'required' }],
      },
    });

    expect(engine.isFieldVisible('hiddenRequired')).toBe(false);
    const results = validation.validateAll();
    expect(results.find((result) => result.path === 'hiddenRequired')?.valid).toBe(true);
    validation.destroy();
    engine.destroy();
  });

  it('does not duplicate errors when submitting during an in-flight check', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'bad' } });
    service.registerAsyncValidator('name', async () => ({
      path: 'name',
      valid: false,
      message: 'Taken',
    }));
    validation.setAsyncValidationSource(service);

    const pending = service.validateAsync('name', 'bad');
    const summary = await validation.getValidationSummary();
    expect(summary.errorsByPath['name']).toEqual(['Taken']);
    await pending;

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('ignores a late stale async response after a newer failure', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'slow' } });
    service.registerAsyncValidator('name', async ({ value }) => {
      if (value === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { path: 'name', valid: true };
      }
      return { path: 'name', valid: false, message: 'Taken' };
    });
    validation.setAsyncValidationSource(service);

    const first = service.validateAsync('name', 'slow');
    const second = service.validateAsync('name', 'fast');
    await Promise.all([first, second]);
    const summary = await validation.getValidationSummary();
    expect(summary.errorsByPath['name']).toContain('Taken');

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('cancels an in-flight async check when the path is edited', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'taken' } });
    service.registerAsyncValidator('name', async ({ value }) => {
      if (value === 'taken') {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { path: 'name', valid: false, message: 'Taken' };
      }
      return { path: 'name', valid: true };
    });
    validation.setAsyncValidationSource(service);

    const pending = service.validateAsync('name', 'taken');
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'name',
      payload: 'available',
      origin: CommandOrigin.User,
    });
    const summary = await validation.getValidationSummary();
    expect(summary.errorsByPath['name']).toBeUndefined();
    await pending;

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('includes resolved async failures in synchronous validation results', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'bad' } });
    service.registerAsyncValidator('name', async () => ({
      path: 'name',
      valid: false,
      message: 'Taken',
    }));
    validation.setAsyncValidationSource(service);

    const hasFailure = () =>
      validation.getValidationResults().some((result) => result.path === 'name' && !result.valid);
    expect(hasFailure()).toBe(false);

    await service.validateAsync('name', 'bad');
    expect(hasFailure()).toBe(true);

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('keeps resolved async failures in the submit summary', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'bad' } });
    service.registerAsyncValidator('name', async () => ({
      path: 'name',
      valid: false,
      message: 'Taken',
    }));
    validation.setAsyncValidationSource(service);

    await service.validateAsync('name', 'bad');
    const summary = await validation.getValidationSummary();
    expect(summary.valid).toBe(false);
    expect(summary.errorsByPath['name']).toContain('Taken');

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('aligns required and requiredTrue with explicit semantics', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      zero: { value: 0, validations: [{ rule: ValidationRuleName.Required, message: 'required' }] },
      falsy: {
        value: false,
        validations: [{ rule: ValidationRuleName.Required, message: 'required' }],
      },
      consent: {
        value: false,
        validations: [{ rule: ValidationRuleName.RequiredTrue, message: 'must agree' }],
      },
    });

    expect(validation.validateField('zero').valid).toBe(true);
    expect(validation.validateField('falsy').valid).toBe(true);
    expect(validation.validateField('consent').valid).toBe(false);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'consent',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('consent').valid).toBe(true);
    validation.destroy();
    engine.destroy();
  });

  it('clones array values before passing them to custom validators', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    validation.registerValidator('mutatingListCheck', (value) => {
      if (Array.isArray(value)) {
        value.push('mutated');
        return value.length === 3;
      }
      return false;
    });
    validation.registerValidator('cleanListCheck', (value) => {
      return Array.isArray(value) && value.length === 2;
    });
    engine.compile({
      tags: {
        value: ['a', 'b'],
        validations: [
          { rule: 'mutatingListCheck', message: 'first failed' },
          { rule: 'cleanListCheck', message: 'second saw mutation' },
        ],
      },
    });

    const result = validation.validateField('tags');
    expect(result.valid).toBe(true);
    expect(engine.getBlackboard().get('tags')).toEqual({ kind: 'value', value: ['a', 'b'] });

    validation.destroy();
    engine.destroy();
  });

  it('skips unaffected validators when editing an unrelated field and updates on dependency edits', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const targetSpy = vi.fn((value) => typeof value === 'string' && value.length >= 2);
    const unrelatedSpy = vi.fn((value) => typeof value === 'number' && value >= 0);

    validation.registerValidator('targetCheck', targetSpy);
    validation.registerValidator('unrelatedCheck', unrelatedSpy);

    engine.compile({
      targetField: {
        value: 'ok',
        validations: [{ rule: 'targetCheck', message: 'Target too short' }],
      },
      unrelatedField: {
        value: 1,
        validations: [{ rule: 'unrelatedCheck', message: 'Negative unrelated' }],
      },
      cap: { value: 10 },
      capped: {
        value: 8,
        validations: [{ rule: 'value <= cap', message: 'Exceeds cap' }],
      },
    });

    targetSpy.mockClear();
    unrelatedSpy.mockClear();

    const listener = vi.fn();
    const unsub = validation.subscribeToValidations(listener);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'unrelatedField',
      payload: 5,
      origin: CommandOrigin.User,
    });

    expect(unrelatedSpy).toHaveBeenCalledTimes(1);
    expect(targetSpy).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(validation.getValidationResults().every((r) => r.valid)).toBe(true);

    unrelatedSpy.mockClear();
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'cap',
      payload: 4,
      origin: CommandOrigin.User,
    });

    expect(targetSpy).not.toHaveBeenCalled();
    expect(unrelatedSpy).not.toHaveBeenCalled();
    const cappedState = validation.getValidationState('capped');
    expect(cappedState?.valid).toBe(false);
    expect(cappedState?.errors[0]?.message).toBe('Exceeds cap');

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'cap',
      payload: 12,
      origin: CommandOrigin.User,
    });
    expect(validation.getValidationState('capped')?.valid).toBe(true);

    unsub();
    validation.destroy();
    engine.destroy();
  });

  it('re-evaluates affected validation rules on visibility dependency and collection row edits', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const contactSpy = vi.fn((value) => typeof value === 'string' && value.includes('@'));
    const sideNoteSpy = vi.fn((value) => typeof value === 'string');

    validation.registerValidator('contactCheck', contactSpy);
    validation.registerValidator('sideNoteCheck', sideNoteSpy);

    engine.compile({
      showContact: { value: true },
      contactEmail: {
        value: 'invalid-email',
        visibility: { rule: 'showContact == true', onHide: HiddenValueBehavior.Preserve },
        validations: [{ rule: 'contactCheck', message: 'Invalid email' }],
      },
      sideNote: {
        value: 'hello',
        validations: [{ rule: 'sideNoteCheck', message: 'Must be string' }],
      },
      items: {
        collection: {
          itemSchema: {
            amount: { value: 5 },
          },
        },
      },
      orderTag: {
        value: 'standard',
        validations: [{ rule: 'SUM(items[*].amount) >= 10', message: 'Minimum order is 10' }],
      },
    });

    contactSpy.mockClear();
    sideNoteSpy.mockClear();

    const listener = vi.fn();
    validation.subscribeToValidations(listener);

    // Unrelated field edit does not re-run contactEmail validator
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'sideNote',
      payload: 'updated',
      origin: CommandOrigin.User,
    });
    expect(sideNoteSpy).toHaveBeenCalledTimes(1);
    expect(contactSpy).not.toHaveBeenCalled();
    expect(validation.getValidationState('contactEmail')?.valid).toBe(false);
    expect(validation.getValidationState('orderTag')?.valid).toBe(false);

    // Visibility dependency hide skips validator cleanly
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'showContact',
      payload: false,
      origin: CommandOrigin.User,
    });
    expect(validation.getValidationState('contactEmail')?.valid).toBe(true);
    expect(contactSpy).not.toHaveBeenCalled();

    // Visibility dependency show re-evaluates contactEmail validator accurately
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'showContact',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(contactSpy).toHaveBeenCalledTimes(1);
    expect(validation.getValidationState('contactEmail')?.valid).toBe(false);

    // Collection row append/edit/remove re-evaluates wildcard validation on orderTag
    contactSpy.mockClear();
    engine.appendItem('items', { amount: 12 });
    expect(contactSpy).not.toHaveBeenCalled();
    expect(validation.getValidationState('orderTag')?.valid).toBe(true);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].amount',
      payload: 4,
      origin: CommandOrigin.User,
    });
    expect(validation.getValidationState('orderTag')?.valid).toBe(false);

    engine.appendItem('items', { amount: 6 });
    expect(validation.getValidationState('orderTag')?.valid).toBe(true);

    engine.removeItem('items', 1);
    expect(validation.getValidationState('orderTag')?.valid).toBe(false);

    validation.destroy();
    engine.destroy();
  });

  it('bypasses syncResultCache for impure TODAY() validation rules when clock advances', () => {
    let nowMs = Date.UTC(2026, 5, 15, 23, 59, 0);
    const engine = new WtEngine({ clock: () => nowMs });
    const validation = new WtValidation(engine);

    engine.compile({
      dueDate: {
        value: '2026-06-15',
        validations: [{ rule: 'DATE_DIFF(value, TODAY()) >= 0', message: 'Cannot be in the past' }],
      },
    });

    expect(validation.validateField('dueDate').valid).toBe(true);

    nowMs = Date.UTC(2026, 5, 16, 0, 1, 0);
    expect(validation.validateField('dueDate').valid).toBe(false);

    validation.destroy();
    engine.destroy();
  });

  it('notifies subscribeToValidations once on validation-only PatchMetadata without emitting a fake ChangeSet or duplicate notifications', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      age: { value: 15 },
    });

    const validationListener = vi.fn();
    const stateListener = vi.fn();
    const unsubValidation = validation.subscribeToValidations(validationListener);
    const unsubState = engine.subscribe(stateListener);

    // 1. Validation-only PatchMetadata failing current value -> notifies validation once, zero state emissions
    const cs1 = engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'age',
      payload: {
        validations: [{ rule: 'value >= 18', message: 'Must be at least 18' }],
      },
      origin: CommandOrigin.User,
    });
    expect(cs1.changes).toEqual({});
    expect(stateListener).not.toHaveBeenCalled();
    expect(validationListener).toHaveBeenCalledTimes(1);
    const firstBatch = validationListener.mock.calls[0]?.[0] as
      | Array<{ path: string; valid: boolean; errors: Array<{ message: string }> }>
      | undefined;
    expect(firstBatch?.find((r) => r.path === 'age')?.valid).toBe(false);
    expect(firstBatch?.find((r) => r.path === 'age')?.errors[0]?.message).toBe('Must be at least 18');

    // 2. Value + validation PatchMetadata changing both -> emits state once and notifies validation ONCE (no duplicate)
    validationListener.mockClear();
    stateListener.mockClear();
    const cs2 = engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'age',
      payload: {
        value: 21,
        validations: [{ rule: 'value >= 21', message: 'Must be 21+' }],
      },
      origin: CommandOrigin.User,
    });
    expect(cs2.changes['age']).toBeDefined();
    expect(stateListener).toHaveBeenCalledTimes(1);
    expect(validationListener).toHaveBeenCalledTimes(1);
    const secondBatch = validationListener.mock.calls[0]?.[0] as Array<{ path: string; valid: boolean }> | undefined;
    expect(secondBatch?.find((r) => r.path === 'age')?.valid).toBe(true);

    // 3. Validation-only PatchMetadata clearing rules -> notifies validation once with empty list, zero state emissions
    validationListener.mockClear();
    stateListener.mockClear();
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'age',
      payload: { validations: [] },
      origin: CommandOrigin.User,
    });
    expect(stateListener).not.toHaveBeenCalled();
    expect(validationListener).toHaveBeenCalledTimes(1);
    expect(validationListener.mock.calls[0]?.[0]).toEqual([]);

    unsubState();
    unsubValidation();
    validation.destroy();
    engine.destroy();
  });

  it('tracks visible blackboard evaluation errors in ValidationSummary.ready while keeping valid strictly rule-based', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      showRatio: { value: true },
      divisor: { value: 0 },
      ratio: {
        rule: '10 / divisor',
        visibility: {
          rule: 'showRatio == true',
          onHide: HiddenValueBehavior.Preserve,
        },
      },
    });

    const summaryWithError = await validation.getValidationSummary();
    expect(summaryWithError.valid).toBe(true);
    expect(summaryWithError.ready).toBe(false);
    expect(summaryWithError.evaluationErrors['ratio']?.code).toBe(ErrorCode.EvalDivisionByZero);

    // Hiding the error node excludes it from submission readiness.
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'showRatio',
      payload: false,
      origin: CommandOrigin.User,
    });
    const hiddenSummary = await validation.getValidationSummary();
    expect(hiddenSummary.valid).toBe(true);
    expect(hiddenSummary.ready).toBe(true);
    expect(hiddenSummary.evaluationErrors).toEqual({});

    validation.destroy();
    engine.destroy();
  });
});
