import { describe, expect, it, vi } from 'vitest';

import {
  ArityKind,
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  WtEngine,
  WtValidation,
  createRemoteValidator,
} from '../src';

describe('async validation failures', () => {
  it('fails closed when createRemoteValidator hits internal timeout and cleans up AsyncValidationService on engine.destroy()', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    try {
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      engine.compile({ email: { value: 'a@b.com' } });
      const asyncService = new AsyncValidationService(validation, {
        debounceMs: 0,
        timeoutMs: 5000,
      });
      asyncService.registerAsyncValidator(
        'email',
        createRemoteValidator('https://example.invalid/check', { timeoutMs: 15 }),
      );
      const res = await asyncService.validateAsync('email', 'a@b.com');
      const summary = await validation.getValidationSummary();
      expect(res.valid).toBe(false);
      expect(summary.valid).toBe(false);
      expect(summary.ready).toBe(false);

      const postDestroyValidator = vi.fn(async () => ({ path: 'email', valid: true }));
      asyncService.registerAsyncValidator('email', postDestroyValidator);
      engine.destroy();
      const afterDestroy = await asyncService.validateAsync('email', 'b@c.com');
      expect(afterDestroy.valid).toBe(true);
      expect(postDestroyValidator).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('isolates throwing custom functions in expression validation during compile, dispatch, and async timeout', async () => {
    const logged: unknown[][] = [];
    const engine = new WtEngine({
      logger: { error: (...args: unknown[]) => logged.push(args) },
    });
    engine.registerFunction('BOOM_VAL', { kind: ArityKind.Exact, count: 1 }, ([v]) => {
      if (v === 2) throw new Error('expr boom');
      return true;
    });
    const validation = new WtValidation(engine);
    const onCompile = vi.fn();
    const afterTransaction = vi.fn();
    const subListener = vi.fn();
    engine.registerPlugin({
      name: 'observer',
      init: () => {},
      onCompile,
      afterTransaction,
      onDestroy: () => {},
    });
    const compileListener = vi.fn();
    engine.subscribeToCompiles(compileListener);
    engine.subscribe(subListener);
    validation.subscribeToValidations(() => {});

    expect(() =>
      engine.compile({
        a: { value: 2, validations: [{ rule: 'BOOM_VAL(a)', message: 'invalid a' }] },
      }),
    ).not.toThrow();
    expect(onCompile).toHaveBeenCalledTimes(1);
    expect(compileListener).toHaveBeenCalledTimes(1);
    expect(validation.validateField('a').valid).toBe(false);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 1,
      origin: CommandOrigin.User,
    });
    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 2,
        origin: CommandOrigin.User,
      }),
    ).not.toThrow();
    expect(afterTransaction).toHaveBeenCalledTimes(2);
    expect(subListener).toHaveBeenCalledTimes(2);
    expect(logged.length).toBeGreaterThan(0);

    const asyncService = new AsyncValidationService(validation, { debounceMs: 0, timeoutMs: 20 });
    asyncService.registerAsyncValidator(
      'a',
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const timedOut = await asyncService.validateAsync('a', 2);
    expect(timedOut.valid).toBe(false);
    await expect(asyncService.waitForPending()).resolves.toHaveLength(1);
    asyncService.destroy();
  });

  it('requires strict boolean true from async validators', async () => {
    const engine = new WtEngine({ logger: {} });
    const validation = new WtValidation(engine);
    engine.compile({ code: { value: 'abc' } });
    const asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
    asyncService.registerAsyncValidator('code', async () => ({
      path: 'code',
      valid: 'false' as unknown as boolean,
      message: 'not boolean true',
    }));
    const res = await asyncService.validateAsync('code', 'abc');
    expect(res.valid).toBe(false);
    asyncService.destroy();
  });
});
