import { describe, it, expect, vi } from 'vitest';

import { CommandOrigin, CommandType, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { AsyncValidationService } from '../src/validation/async-validation';
import { WtValidation, type ValidationResult } from '../src/validation/wt-validation';

describe('validation and hidden fields', () => {
  it('settles async promises and preserves invalid summary when notification fails during finalizeRequest()', async () => {
    vi.useFakeTimers();
    try {
      const logger = { warn: vi.fn(), error: vi.fn() };
      const testEngine = new WtEngine({ logger });
      const testValidation = new WtValidation(testEngine);
      testEngine.compile({ username: { value: 'alice' } });

      const notifySpy = vi.spyOn(testValidation, 'notifyValidationListeners').mockImplementation(() => {
        throw new Error('notify boom');
      });

      const asyncService = new AsyncValidationService(testValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      asyncService.registerAsyncValidator('username', () => new Promise(() => {}));

      const pending = asyncService.validateAsync('username', 'alice');
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(25);

      const settled = await pending;
      expect(settled.valid).toBe(false);
      expect(settled.errors).toEqual([{ message: 'Async validation timed out', rule: ValidationRuleName.Async }]);
      await expect(asyncService.waitForPending()).resolves.toHaveLength(1);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalled();

      const summary = await testValidation.getValidationSummary();
      expect(summary.valid).toBe(false);
      expect(summary.ready).toBe(false);

      notifySpy.mockRestore();
      asyncService.destroy();
      testValidation.destroy();
      testEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns deeply frozen validation results, summaries, slices, and async results so mutations cannot corrupt readiness', async () => {
    const testEngine = new WtEngine();
    const testValidation = new WtValidation(testEngine);
    testEngine.compile({
      requiredField: {
        value: '',
        validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
      },
      tags: { value: ['alpha'] },
      badComputed: { rule: '1 / 0' },
      username: { value: 'taken' },
    });

    // Compile-time readonly checks for ValidationResult and ValidationSummary.
    type AssertReadonlyErrors = 'push' extends keyof ValidationResult['errors'] ? never : true;
    type AssertReadonlyResults = 'push' extends keyof Awaited<
      ReturnType<WtValidation['getValidationSummary']>
    >['results']
      ? never
      : true;
    const readonlyChecks: readonly [AssertReadonlyErrors, AssertReadonlyResults] = [true, true];
    expect(readonlyChecks).toEqual([true, true]);

    // Exact reproduction reported for cached sync validation result mutation.
    const fieldResult = testValidation.validateField('requiredField');
    expect(Object.isFrozen(fieldResult)).toBe(true);
    expect(Object.isFrozen(fieldResult.errors)).toBe(true);
    expect(Object.isFrozen(fieldResult.errors[0])).toBe(true);
    expect(Object.isFrozen(fieldResult.warnings)).toBe(true);

    const mutableResult = fieldResult as unknown as {
      valid: boolean;
      errors: Array<{ message: string; rule: string }>;
    };
    expect(() => {
      mutableResult.valid = true;
    }).toThrow(TypeError);
    expect(() => {
      mutableResult.errors.length = 0;
    }).toThrow(TypeError);
    expect(() => {
      const first = mutableResult.errors[0];
      if (first) first.message = 'tampered';
    }).toThrow(TypeError);

    // Collections returned by validateAll, validatePaths, validateSubtree, getValidationResults are frozen.
    expect(Object.isFrozen(testValidation.validateAll())).toBe(true);
    expect(Object.isFrozen(testValidation.validatePaths(['requiredField']))).toBe(true);
    expect(Object.isFrozen(testValidation.validateSubtree('requiredField'))).toBe(true);
    expect(Object.isFrozen(testValidation.validateFieldValue('requiredField', ''))).toBe(true);
    expect(Object.isFrozen(testValidation.getValidationResults())).toBe(true);

    // Cached FieldSlice value array is also deeply frozen.
    const slice = testValidation.getFieldSlice('tags');
    expect(Object.isFrozen(slice)).toBe(true);
    expect(Object.isFrozen(slice.value)).toBe(true);
    expect(() => {
      if (Array.isArray(slice.value)) {
        (slice.value as string[]).push('tampered');
      }
    }).toThrow(TypeError);

    // AsyncValidationService resolved results and waitForPending outputs are deeply frozen.
    const asyncService = new AsyncValidationService(testValidation, { debounceMs: 0 });
    asyncService.registerAsyncValidator('username', async ({ path }) => ({
      path,
      valid: false,
      message: 'Already taken',
    }));
    const emitted: Array<readonly ValidationResult[]> = [];
    const unsub = testValidation.subscribeToValidations((results) => {
      emitted.push(results);
    });

    const asyncResult = await asyncService.validateAsync('username', 'taken');
    expect(Object.isFrozen(asyncResult)).toBe(true);
    expect(Object.isFrozen(asyncResult.errors)).toBe(true);
    expect(Object.isFrozen(asyncResult.errors[0])).toBe(true);

    const resolved = asyncService.getResolvedResults();
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved[0])).toBe(true);
    expect(Object.isFrozen(resolved[0]?.errors)).toBe(true);
    expect(Object.isFrozen(resolved[0]?.errors[0])).toBe(true);
    expect(() => {
      const mutableAsync = resolved[0] as unknown as { valid: boolean; errors: unknown[] };
      mutableAsync.valid = true;
    }).toThrow(TypeError);
    expect(() => {
      const mutableAsync = resolved[0] as unknown as { errors: unknown[] };
      mutableAsync.errors.length = 0;
    }).toThrow(TypeError);
    expect(Object.isFrozen(emitted[0])).toBe(true);

    const waited = await asyncService.waitForPending();
    expect(Object.isFrozen(waited)).toBe(true);

    // Summary and all nested containers remain uncorrupted and deeply frozen.
    const summary = await testValidation.getValidationSummary();
    expect(summary.valid).toBe(false);
    expect(summary.ready).toBe(false);
    expect(summary.errorsByPath['requiredField']).toEqual(['Required']);
    expect(summary.errorsByPath['username']).toEqual(['Already taken']);
    expect(Object.isFrozen(summary)).toBe(true);
    expect(Object.isFrozen(summary.results)).toBe(true);
    expect(Object.isFrozen(summary.errorsByPath)).toBe(true);
    expect(Object.isFrozen(summary.errorsByPath['requiredField'])).toBe(true);
    expect(Object.isFrozen(summary.evaluationErrors)).toBe(true);
    expect(Object.isFrozen(summary.evaluationErrors['badComputed'])).toBe(true);

    unsub();
    asyncService.destroy();
    testValidation.destroy();
    testEngine.destroy();
  });

  it('does not re-evaluate validators during structural transaction rollback', () => {
    const testEngine = new WtEngine();
    const testValidation = new WtValidation(testEngine);
    const validatorSpy = vi.fn((value: unknown) => typeof value === 'number' && value > 0);
    testValidation.registerValidator('positive', validatorSpy);
    testEngine.compile({
      amount: {
        value: 10,
        validations: [{ rule: 'positive', message: 'Positive' }],
      },
      items: { collection: { itemSchema: { price: { value: 1 } } } },
    });

    validatorSpy.mockClear();

    expect(() =>
      testEngine.batch((dispatch) => {
        dispatch({
          type: CommandType.PatchMetadata,
          path: 'temp',
          payload: { value: 1 },
          origin: CommandOrigin.User,
        });
        throw new Error('rollback after structural backup');
      }),
    ).toThrow('rollback after structural backup');

    expect(validatorSpy).not.toHaveBeenCalled();
    expect(testValidation.validateField('amount').valid).toBe(true);
    expect(validatorSpy).toHaveBeenCalledTimes(1);

    testValidation.destroy();
    testEngine.destroy();
  });

  it('guards AsyncValidationService against abort-listener destroy and re-entrant validateAsync', async () => {
    vi.useFakeTimers();
    try {
      const testEngine = new WtEngine();
      const testValidation = new WtValidation(testEngine);
      testEngine.compile({ username: { value: 'alice' } });

      // Case 1: abort listener destroys the service during superseding validateAsync.
      const destroyOnAbort = new AsyncValidationService(testValidation, { debounceMs: 5 });
      let firstSignal: AbortSignal | undefined;
      destroyOnAbort.registerAsyncValidator('username', ({ signal }) => {
        firstSignal = signal;
        return new Promise(() => {});
      });
      const pendingDestroy = destroyOnAbort.validateAsync('username', 'first');
      await vi.advanceTimersByTimeAsync(5);
      expect(firstSignal).toBeDefined();
      firstSignal?.addEventListener('abort', () => {
        destroyOnAbort.destroy();
      });
      const secondAfterDestroy = await destroyOnAbort.validateAsync('username', 'second');
      expect(secondAfterDestroy.valid).toBe(true);
      await pendingDestroy;
      expect(destroyOnAbort.getPendingPaths()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      // Case 2: abort listener synchronously starts a newer validateAsync for the same path.
      const reentrant = new AsyncValidationService(testValidation, { debounceMs: 5 });
      const seenValues: unknown[] = [];
      let secondSignal: AbortSignal | undefined;
      reentrant.registerAsyncValidator('username', async ({ value, signal }) => {
        seenValues.push(value);
        if (value === 'initial') {
          secondSignal = signal;
          return new Promise(() => {});
        }
        return { path: 'username', valid: value === 'newest', message: 'Not newest' };
      });
      const initialPromise = reentrant.validateAsync('username', 'initial');
      await vi.advanceTimersByTimeAsync(5);
      let newestPromise: Promise<ValidationResult> | undefined;
      secondSignal?.addEventListener('abort', () => {
        newestPromise = reentrant.validateAsync('username', 'newest');
      });
      const staleResult = await reentrant.validateAsync('username', 'stale');
      expect(staleResult.valid).toBe(true);
      await initialPromise;
      await vi.advanceTimersByTimeAsync(5);
      const newestResult = await newestPromise;
      expect(newestResult?.valid).toBe(true);
      expect(seenValues).toEqual(['initial', 'newest']);

      reentrant.destroy();
      testValidation.destroy();
      testEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes the replacement results and status even if source teardown and logging throw', () => {
    const failure = new Error('Source teardown failed');
    const error = vi.fn(() => {
      throw new Error('Logger failed');
    });
    const subject = new WtEngine({ logger: { error } });
    const validator = new WtValidation(subject);
    subject.compile({ username: { value: 'alice' } });
    const destroy = vi.fn(() => {
      throw failure;
    });
    validator.setAsyncValidationSource({
      waitForPending: async () => [],
      getResolvedResults: () => [],
      destroy,
    });
    const results = vi.fn();
    const statuses: boolean[] = [];
    validator.subscribeToValidations(results);
    validator.subscribeToValidationStatus(() => statuses.push(validator.getValidationStatus().ready));
    const rejected = {
      path: 'username',
      valid: false,
      errors: [{ rule: 'available', message: 'Taken' }],
      warnings: [],
    };
    const next = {
      waitForPending: async () => [rejected],
      getResolvedResults: () => [rejected],
    };
    validator.setAsyncValidationSource(next);
    expect(destroy).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledExactlyOnceWith('Async validation source destroy error:', failure);
    expect(results).toHaveBeenCalledExactlyOnceWith([rejected]);
    expect(statuses).toEqual([false]);
    validator.clearAsyncValidationSource(next);
    expect(results).toHaveBeenLastCalledWith([]);
    expect(statuses).toEqual([false, true]);
    subject.destroy();
  });

  it('destroys replaced async validation sources and sources attached after disposal', () => {
    const testEngine = new WtEngine();
    const testValidation = new WtValidation(testEngine);
    testEngine.compile({ username: { value: 'alice' } });

    const first = new AsyncValidationService(testValidation, { debounceMs: 5 });
    const firstDestroy = vi.spyOn(first, 'destroy');
    const second = new AsyncValidationService(testValidation, { debounceMs: 5 });
    expect(firstDestroy).toHaveBeenCalledTimes(1);

    const secondDestroy = vi.spyOn(second, 'destroy');
    testValidation.destroy();
    expect(secondDestroy).toHaveBeenCalledTimes(1);

    // Attaching a new source to an already-disposed WtValidation detaches it immediately.
    const late = new AsyncValidationService(testValidation, { debounceMs: 5 });
    const pendingBefore = late.getPendingPaths();
    expect(pendingBefore).toEqual([]);
    const lateValidator = vi.fn(async () => ({ path: 'username', valid: false, message: 'Bad' }));
    late.registerAsyncValidator('username', lateValidator);
    expect(testValidation.getValidationStatus().pendingPaths).toEqual([]);
    testEngine.dispatch({
      type: CommandType.SetValue,
      path: 'username',
      payload: 'bob',
      origin: CommandOrigin.User,
    });
    expect(lateValidator).not.toHaveBeenCalled();

    testEngine.destroy();
  });
});
