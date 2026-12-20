import { describe, it, expect, vi } from 'vitest';

import { ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { AsyncValidationService } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

describe('validation and hidden fields', () => {
  it('enforces execution timeoutMs separately from debounceMs, handles timeoutMs: 0, and clears timers on external cancellation', async () => {
    vi.useFakeTimers();
    try {
      const testEngine = new WtEngine();
      const testValidation = new WtValidation(testEngine);
      expect(() => new AsyncValidationService(testValidation, { timeoutMs: -1 })).toThrow(RangeError);
      expect(() => new AsyncValidationService(testValidation, { timeoutMs: Number.NaN })).toThrow(RangeError);

      testEngine.compile(
        {
          username: {
            value: 'alice',
            validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
          },
        },
        { schemaVersion: '1.0' },
      );

      // 1. Timeout excludes debounceMs, notifies once, settles validateAsync/getValidationSummary,
      // aborts signal, removes pending entry, and discards late completions.
      const timedService = new AsyncValidationService(testValidation, {
        debounceMs: 50,
        timeoutMs: 25,
      });

      let resolveHung: (resp: { path: string; valid: boolean; message?: string }) => void = () => {};
      let settleHung: () => void = () => {};
      let started = false;
      let capturedSignal: AbortSignal | undefined;
      let hungSettledPromise = new Promise<void>((resolve) => {
        settleHung = resolve;
      });

      timedService.registerAsyncValidator('username', async ({ path, signal }) => {
        started = true;
        capturedSignal = signal;
        const response = await new Promise<{ path: string; valid: boolean; message?: string }>((resolve) => {
          resolveHung = resolve;
        });
        settleHung();
        return { ...response, path };
      });

      const validationEvents: Array<Array<{ path: string; valid: boolean }>> = [];
      const unsub = testValidation.subscribeToValidations((results) => {
        validationEvents.push(results.map((r) => ({ path: r.path, valid: r.valid })));
      });

      const pendingTimeout = timedService.validateAsync('username', 'alice');

      // Debounce is 50ms: at 49ms validator has not started and no timeout has armed.
      await vi.advanceTimersByTimeAsync(49);
      expect(started).toBe(false);

      // At 50ms validator starts; at +24ms (total 74ms) execution has not timed out yet.
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toBe(true);
      expect(capturedSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(24);
      expect(capturedSignal?.aborted).toBe(false);

      // At +1ms more (25ms execution elapsed), timeout fires cleanly.
      await vi.advanceTimersByTimeAsync(1);
      const timedOutResult = await pendingTimeout;
      expect(capturedSignal?.aborted).toBe(true);
      expect(timedOutResult.valid).toBe(false);
      expect(timedOutResult.errors).toEqual([
        { message: 'Async validation timed out', rule: ValidationRuleName.Async },
      ]);
      expect(validationEvents).toEqual([[{ path: 'username', valid: false }]]);

      const summary = await testValidation.getValidationSummary();
      expect(summary.valid).toBe(false);
      expect(summary.ready).toBe(false);
      expect(summary.errorsByPath['username']).toEqual(['Async validation timed out']);

      // Late completion of the hung validator after timeout is discarded cleanly with zero extra notifications.
      resolveHung({ path: 'username', valid: true });
      await hungSettledPromise;
      await Promise.resolve();
      await Promise.resolve();
      expect(validationEvents).toHaveLength(1);
      expect(timedService.getResolvedResults()).toHaveLength(1);
      expect(timedService.getResolvedResults()[0]?.errors[0]?.message).toBe('Async validation timed out');

      // 2. timeoutMs: 0 disables service-level execution timeouts cleanly.
      unsub();
      timedService.destroy();
      const disabledService = new AsyncValidationService(testValidation, {
        debounceMs: 10,
        timeoutMs: 0,
      });
      let resolveSlow: (resp: { path: string; valid: boolean; message?: string }) => void = () => {};
      let slowStarted = false;
      disabledService.registerAsyncValidator('username', async ({ path }) => {
        slowStarted = true;
        const resp = await new Promise<{ path: string; valid: boolean; message?: string }>((resolve) => {
          resolveSlow = resolve;
        });
        return { ...resp, path };
      });
      const slowPromise = disabledService.validateAsync('username', 'bob');
      await vi.advanceTimersByTimeAsync(10);
      expect(slowStarted).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      resolveSlow({ path: 'username', valid: true });
      expect((await slowPromise).valid).toBe(true);
      disabledService.destroy();

      // 3. Active timeout timer is cleared cleanly with zero spurious timeout error/notification on:
      // (a) superseding edit / cancelPendingValidation, (b) compile(), (c) importState(), (d) destroy()
      const clearTestService = new AsyncValidationService(testValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      let clearResolve: (resp: { path: string; valid: boolean }) => void = () => {};
      clearTestService.registerAsyncValidator('username', () => {
        return new Promise<{ path: string; valid: boolean }>((resolve) => {
          clearResolve = resolve;
        });
      });

      const cancelEvents: Array<Array<{ path: string; valid: boolean }>> = [];
      const unsubCancel = testValidation.subscribeToValidations((results) => {
        cancelEvents.push(results.map((r) => ({ path: r.path, valid: r.valid })));
      });

      // (a) cancelPendingValidation() / superseding edit
      const pEdit = clearTestService.validateAsync('username', 'v1');
      await vi.advanceTimersByTimeAsync(10);
      clearTestService.cancelPendingValidation('username');
      expect((await pEdit).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(clearTestService.getResolvedResults()).toEqual([]);

      // (b) engine.compile()
      const pCompile = clearTestService.validateAsync('username', 'v2');
      await vi.advanceTimersByTimeAsync(10);
      testEngine.compile({ username: { value: 'v2' } }, { schemaVersion: '2.0' });
      expect((await pCompile).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(clearTestService.getResolvedResults()).toEqual([]);

      // (c) engine.importState()
      const pImport = clearTestService.validateAsync('username', 'v3');
      await vi.advanceTimersByTimeAsync(10);
      testEngine.importState({
        version: 1,
        schemaVersion: '2.0',
        values: { username: 'imported' },
        errors: {},
      });
      expect((await pImport).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(clearTestService.getResolvedResults()).toEqual([]);

      // (d) asyncService.destroy()
      const pDestroy = clearTestService.validateAsync('username', 'v4');
      await vi.advanceTimersByTimeAsync(10);
      clearTestService.destroy();
      expect((await pDestroy).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(cancelEvents.flat().some((entry) => entry.valid === false)).toBe(false);

      clearResolve({ path: 'username', valid: true });
      unsubCancel();
      testValidation.destroy();
      testEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles cleanly when a sync validator throws on timeout and discards timeout output if abort() imports state', async () => {
    vi.useFakeTimers();
    try {
      // (a) Throwing custom sync validator on the same field does not prevent timeout settlement
      // or leak pending promises.
      const crashEngine = new WtEngine();
      const crashValidation = new WtValidation(crashEngine);
      let shouldThrowSync = false;
      crashValidation.registerValidator('syncCrash', () => {
        if (shouldThrowSync) {
          throw new Error('Sync validator crashed');
        }
        return true;
      });
      crashEngine.compile({
        username: { value: 'alice', validations: [{ rule: 'syncCrash', message: 'Sync failed' }] },
      });
      shouldThrowSync = true;

      const crashService = new AsyncValidationService(crashValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      crashService.registerAsyncValidator('username', () => new Promise(() => {}));

      const pendingCrash = crashService.validateAsync('username', 'alice');
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(25);

      const crashResult = await pendingCrash;
      expect(crashResult.valid).toBe(false);
      expect(crashResult.errors).toEqual([
        { message: 'Validation rule "syncCrash" threw an unexpected error', rule: 'syncCrash' },
        { message: 'Async validation timed out', rule: ValidationRuleName.Async },
      ]);
      await expect(crashService.waitForPending()).resolves.toHaveLength(1);

      crashService.destroy();
      crashValidation.destroy();
      crashEngine.destroy();

      // (b) An abort listener on request.signal that calls engine.importState() during timeout
      // finalization prevents the stale timeout error from publishing onto the newly imported state.
      const abortEngine = new WtEngine();
      const abortValidation = new WtValidation(abortEngine);
      abortEngine.compile({ username: { value: 'old' } }, { schemaVersion: '1.0' });

      const abortService = new AsyncValidationService(abortValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      abortService.registerAsyncValidator('username', ({ signal }) => {
        signal.addEventListener('abort', () => {
          abortEngine.importState({
            version: 1,
            schemaVersion: '1.0',
            values: { username: 'reimported' },
            errors: {},
          });
        });
        return new Promise(() => {});
      });

      const publishedEvents: Array<Array<{ path: string; valid: boolean }>> = [];
      const unsub = abortValidation.subscribeToValidations((results) => {
        publishedEvents.push(results.map((r) => ({ path: r.path, valid: r.valid })));
      });

      const pendingImport = abortService.validateAsync('username', 'pending');
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(25);

      const abortResult = await pendingImport;
      expect(abortResult.valid).toBe(true);
      expect(abortEngine.getBlackboard().get('username')).toEqual({
        kind: 'value',
        value: 'reimported',
      });
      expect(abortService.getResolvedResults()).toEqual([]);
      expect(abortValidation.getValidationResults()).toEqual([]);
      expect(publishedEvents.flat()).toEqual([]);

      const summary = await abortValidation.getValidationSummary();
      expect(summary.valid).toBe(true);
      expect(summary.ready).toBe(true);

      unsub();
      abortService.destroy();
      abortValidation.destroy();
      abortEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches throwing sync validators consistently across validateField, validateFieldValue, validateAll, and getValidationSummary', async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const testEngine = new WtEngine({ logger });
    const testValidation = new WtValidation(testEngine);
    const boom = new Error('sync boom');

    testValidation.registerValidator('crashRule', () => {
      throw boom;
    });
    testEngine.compile({
      fieldA: {
        value: 'hello',
        validations: [{ rule: 'crashRule', message: 'Fallback message', severity: 'warning' }],
      },
    });

    const expectedError = {
      message: 'Validation rule "crashRule" threw an unexpected error',
      rule: 'crashRule',
    };
    const expectedResult = {
      path: 'fieldA',
      valid: false,
      errors: [expectedError],
      warnings: [],
    };

    expect(testValidation.validateField('fieldA')).toEqual(expectedResult);
    expect(testValidation.validateFieldValue('fieldA', 'hello')).toEqual(expectedResult);
    expect(testValidation.validateAll()).toEqual([expectedResult]);

    const summary = await testValidation.getValidationSummary();
    expect(summary.valid).toBe(false);
    expect(summary.ready).toBe(false);
    expect(summary.errorsByPath['fieldA']).toEqual([expectedError.message]);
    expect(logger.error).toHaveBeenCalled();

    testValidation.destroy();
    testEngine.destroy();
  });
});
