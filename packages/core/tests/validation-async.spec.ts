import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { CommandType } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior, SetValueCommand } from '../src/core/model';
import { AsyncValidationService, createUniqueValidator } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

describe('AsyncValidationService', () => {
  let engine: WtEngine;
  let validation: WtValidation;
  let asyncService: AsyncValidationService;

  beforeEach(() => {
    engine = new WtEngine();
    validation = new WtValidation(engine);
    asyncService = new AsyncValidationService(validation, { debounceMs: 10 });
  });

  afterEach(() => {
    asyncService.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('reads async hits and misses by path without enumerating all results', async () => {
    engine.compile({ price: { value: 1 }, other: { value: 2 } });
    asyncService.registerAsyncValidator('price', async ({ path }) => ({ path, valid: false, message: 'Too low' }));
    await asyncService.validateAsync('price', 1);
    const all = vi.spyOn(asyncService, 'getResolvedResults');
    expect(validation.getFieldSlice('price').error).toBe('Too low');
    expect(validation.getValidationState('price')?.valid).toBe(false);
    expect(validation.getFieldSlice('other').isValid).toBe(true);
    expect(validation.getValidationState('other')?.valid).toBe(true);
    expect(all).not.toHaveBeenCalled();
  });

  describe('basic async validation', () => {
    it('should validate after debounce period', async () => {
      let callCount = 0;
      const validator = async () => {
        callCount++;
        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      // Start validation
      const promise = asyncService.validateAsync('Price', 1);

      // Wait for debounce + validation
      await new Promise((r) => setTimeout(r, 50));

      const result = await promise;
      expect(result.valid).toBe(true);
      expect(callCount).toBe(1);
    });

    it('should debounce and validate latest value', async () => {
      const validatedValues: number[] = [];

      const validator = async ({ value }: { value: unknown }) => {
        validatedValues.push(Number(value));
        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      // Rapid fire validations
      asyncService.validateAsync('Price', 1);
      asyncService.validateAsync('Price', 2);
      const finalResult = await asyncService.validateAsync('Price', 3);

      // Wait for debounce
      await new Promise((r) => setTimeout(r, 50));

      // Final result should be valid
      expect(finalResult.valid).toBe(true);

      // Due to debounce and superseding, we may not get all 3 validations
      // But we should definitely get the last one
      expect(validatedValues).toContain(3);
    });

    it('should return neutral result for superseded request', async () => {
      const validator = async ({ value }: { value: unknown }) => {
        await new Promise((r) => setTimeout(r, value === 1 ? 80 : 10));
        return {
          path: 'Price',
          valid: value !== 1,
          ...(value === 1 ? { message: 'stale error' } : {}),
        };
      };

      asyncService.registerAsyncValidator('Price', validator);

      const first = asyncService.validateAsync('Price', 1);
      const second = asyncService.validateAsync('Price', 2);

      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(firstResult.path).toBe('Price');
      expect(firstResult.valid).toBe(true);
      expect(firstResult.errors).toHaveLength(0);
      expect(secondResult.valid).toBe(true);
    });

    it('should evaluate sync rules against candidate async value', async () => {
      engine.compile({
        Price: {
          value: 10,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      });

      const validator = async () => ({ path: 'Price', valid: true });
      asyncService.registerAsyncValidator('Price', validator);

      const result = await asyncService.validateAsync('Price', -1);
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Price must be positive');
    });

    it('should treat async invalid response without message as error', async () => {
      const validator = async () => ({ path: 'Price', valid: false });
      asyncService.registerAsyncValidator('Price', validator);

      const result = await asyncService.validateAsync('Price', 123);
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Async validation failed');
    });
  });

  describe('cancellation', () => {
    it('should cancel pending validation', async () => {
      const validator = async ({ signal }: { signal: AbortSignal }) => {
        await new Promise((r) => setTimeout(r, 50));

        if (signal.aborted) {
          throw new Error('Validation aborted');
        }

        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      const validationPromise = asyncService.validateAsync('Price', 100);

      // Cancel immediately
      asyncService.cancelPendingValidation('Price');

      // Cancelled validations return neutral result (no unhandled rejection)
      const result = await validationPromise;
      expect(result.path).toBe('Price');
      expect(result.valid).toBe(true);
    });
  });

  describe('unique validator', () => {
    it('should validate uniqueness', async () => {
      const existingValues = new Set(['existing1', 'existing2']);
      const validator = createUniqueValidator(existingValues);

      asyncService.registerAsyncValidator('Username', validator);

      const result1 = await asyncService.validateAsync('Username', 'newvalue');
      expect(result1.valid).toBe(true);

      const result2 = await asyncService.validateAsync('Username', 'existing1');
      expect(result2.valid).toBe(false);
      expect(result2.errors[0]?.message).toBe('Value must be unique');
    });
  });

  describe('automatic race safety on dispatch', () => {
    it('should automatically cancel in-flight validation on direct dispatch', async () => {
      engine.compile({
        Price: { value: 100 },
      });

      let validationStarted = false;
      const validator = async () => {
        validationStarted = true;
        await new Promise((r) => setTimeout(r, 100));
        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      // Start validation
      asyncService.validateAsync('Price', 100);

      // Wait for validation to start
      await new Promise((r) => setTimeout(r, 20));
      expect(validationStarted).toBe(true);

      // Direct engine.dispatch automatically invalidates and cancels the in-flight check
      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 50,
      } as SetValueCommand);

      expect(asyncService['pendingValidations'].has('Price')).toBe(false);
    });

    it('skips hidden fields outside a transaction so showing the field later has no stale result', async () => {
      engine.compile({
        show: { value: false },
        name: { value: 'good', visibility: { rule: 'show == true', onHide: HiddenValueBehavior.Preserve } },
      });
      validation.setAsyncValidationSource(asyncService);
      const validator = vi.fn(async ({ path, value }: { path: string; value: unknown }) => ({
        path,
        valid: value === 'good',
        message: 'bad',
      }));
      asyncService.registerAsyncValidator('name', validator);

      const hiddenResult = await asyncService.validateAsync('name', 'bad');
      expect(hiddenResult.valid).toBe(true);
      expect(validator).not.toHaveBeenCalled();
      expect(asyncService.getResolvedResults()).toEqual([]);

      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: true });
      expect(validation.getValidationResults()).toEqual([]);
      expect(validation.getValidationStatus(['name']).valid).toBe(true);
      expect(validation.getValidationStatus({ scopes: [{ kind: 'field', path: 'name' }] }).valid).toBe(true);
    });
  });
});
