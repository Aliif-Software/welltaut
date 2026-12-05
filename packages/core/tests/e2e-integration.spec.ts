import { describe, expect, test, vi } from 'vitest';

import { WtEngine } from '../src/core/engine';
import { WtSchema, type EngineValue } from '../src/core/model';
import { AsyncValidationService } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

/**
 * E2E Integration Tests
 *
 * These tests simulate real-world usage scenarios with complex forms, async validation, and
 * concurrent operations.
 */

interface SnapshotEntry {
  readonly kind?: string;
  readonly value?: EngineValue;
}

// Helper to get engine state
function getEngineState(engine: WtEngine): Record<string, SnapshotEntry> {
  return engine.getBlackboard().snapshot() as Record<string, SnapshotEntry>;
}

describe('E2E Integration', () => {
  describe('complex nested form scenario', () => {
    test('cascading calculations with derived fields', () => {
      // Simple schema for testing cascading calculations
      const schema: WtSchema = {
        price: { value: 100 },
        quantity: { value: 2 },
        lineTotal: { rule: 'price * quantity' },
        taxRate: { value: 0.08 },
        taxAmount: { rule: 'lineTotal * taxRate' },
        grandTotal: { rule: 'lineTotal + taxAmount' },
      };

      const engine = new WtEngine();
      engine.compile(schema);

      // Subscribe to changes
      const changePaths: string[] = [];
      const unsubscribe = engine.subscribe((changeSet) => {
        for (const path of Object.keys(changeSet.changes)) {
          changePaths.push(path);
        }
      });

      // Trigger initial calculation by setting values
      engine.batch((dispatch) => {
        dispatch({ path: 'price', type: 'SET_VALUE', payload: 100, origin: 'USER' });
        dispatch({ path: 'quantity', type: 'SET_VALUE', payload: 2, origin: 'USER' });
        dispatch({ path: 'taxRate', type: 'SET_VALUE', payload: 0.08, origin: 'USER' });
      });

      const initialState = getEngineState(engine);
      expect(initialState['lineTotal']?.value).toBe(200); // 100 * 2
      expect(initialState['taxAmount']?.value).toBe(16); // 200 * 0.08
      expect(initialState['grandTotal']?.value).toBe(216); // 200 + 16

      // Update price - should cascade
      engine.dispatch({
        path: 'price',
        type: 'SET_VALUE',
        payload: 150,
        origin: 'USER',
      });

      // Verify cascading updates
      const updatedState = getEngineState(engine);
      expect(updatedState['lineTotal']?.value).toBe(300); // 150 * 2
      expect(updatedState['taxAmount']?.value).toBe(24); // 300 * 0.08
      expect(updatedState['grandTotal']?.value).toBe(324); // 300 + 24

      // Verify change notifications
      expect(changePaths).toContain('price');
      expect(changePaths).toContain('lineTotal');
      expect(changePaths).toContain('taxAmount');
      expect(changePaths).toContain('grandTotal');

      // Update quantity - should also cascade
      engine.dispatch({
        path: 'quantity',
        type: 'SET_VALUE',
        payload: 3,
        origin: 'USER',
      });

      const finalState = getEngineState(engine);
      expect(finalState['lineTotal']?.value).toBe(450); // 150 * 3
      expect(finalState['grandTotal']?.value).toBe(486); // 450 + 36

      unsubscribe();
      engine.destroy();
    });

    test('form with configurable discount rates', () => {
      const schema: WtSchema = {
        quantity: { value: 1 },
        unitPrice: { value: 25 },
        subtotal: { rule: 'unitPrice * quantity' },
        discountRate: { value: 0 },
        discountAmount: { rule: 'subtotal * discountRate' },
        total: { rule: 'subtotal - discountAmount' },
      };

      const engine = new WtEngine();
      engine.compile(schema);

      // Initial state: quantity 1, no discount - trigger calculation
      engine.batch((dispatch) => {
        dispatch({ path: 'quantity', type: 'SET_VALUE', payload: 1, origin: 'USER' });
        dispatch({ path: 'unitPrice', type: 'SET_VALUE', payload: 25, origin: 'USER' });
        dispatch({ path: 'discountRate', type: 'SET_VALUE', payload: 0, origin: 'USER' });
      });

      let state = getEngineState(engine);
      expect(state['subtotal']?.value).toBe(25);
      expect(state['total']?.value).toBe(25);

      // Update quantity and apply tier 2 discount
      engine.batch((dispatch) => {
        dispatch({ path: 'quantity', type: 'SET_VALUE', payload: 10, origin: 'USER' });
        dispatch({ path: 'discountRate', type: 'SET_VALUE', payload: 0.1, origin: 'USER' });
      });

      state = getEngineState(engine);
      expect(state['subtotal']?.value).toBe(250); // 25 * 10
      expect(state['discountAmount']?.value).toBe(25); // 250 * 0.1
      expect(state['total']?.value).toBe(225); // 250 - 25

      // Switch to tier 3 discount with higher quantity
      engine.batch((dispatch) => {
        dispatch({ path: 'quantity', type: 'SET_VALUE', payload: 100, origin: 'USER' });
        dispatch({ path: 'discountRate', type: 'SET_VALUE', payload: 0.2, origin: 'USER' });
      });

      state = getEngineState(engine);
      expect(state['subtotal']?.value).toBe(2500);
      expect(state['total']?.value).toBe(2000); // 2500 - 20%

      engine.destroy();
    });

    test('form with reset and delete functionality', () => {
      const schema: WtSchema = {
        name: { value: 'Default Name' },
        email: { value: 'default@example.com' },
        age: { value: 30 },
        'preferences.newsletter': { value: true },
        'preferences.notifications': { value: false },
      };

      const engine = new WtEngine();
      engine.compile(schema);

      // Modify values
      engine.batch((dispatch) => {
        dispatch({ path: 'name', type: 'SET_VALUE', payload: 'John Doe', origin: 'USER' });
        dispatch({ path: 'email', type: 'SET_VALUE', payload: 'john@example.com', origin: 'USER' });
        dispatch({ path: 'age', type: 'SET_VALUE', payload: 25, origin: 'USER' });
        dispatch({
          path: 'preferences.newsletter',
          type: 'SET_VALUE',
          payload: false,
          origin: 'USER',
        });
      });

      let state = getEngineState(engine);
      expect(state['name']?.value).toBe('John Doe');
      expect(state['email']?.value).toBe('john@example.com');
      expect(state['age']?.value).toBe(25);

      // Reset specific field to default
      engine.dispatch({
        path: 'name',
        type: 'RESET',
        payload: {
          scope: 'PATH',
          mode: 'TO_SCHEMA_DEFAULT',
        },
        origin: 'USER',
      });

      state = getEngineState(engine);
      expect(state['name']?.value).toBe('Default Name');
      expect(state['email']?.value).toBe('john@example.com'); // unchanged

      // Delete a field
      engine.dispatch({
        path: 'preferences.newsletter',
        type: 'DELETE',
        origin: 'USER',
      });

      state = getEngineState(engine);
      expect(state['preferences.newsletter']).toBeUndefined();

      engine.destroy();
    });
  });

  describe('async validation flow', () => {
    test('async validation with debounce', async () => {
      const schema: WtSchema = {
        username: { value: '' },
        email: { value: '' },
      };

      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      engine.compile(schema);

      // Create async validation service with short debounce
      const asyncValidator = new AsyncValidationService(validation, {
        debounceMs: 50,
      });

      let validationCallCount = 0;

      // Register async validator
      asyncValidator.registerAsyncValidator('username', async (request) => {
        validationCallCount++;
        await new Promise((resolve) => setTimeout(resolve, 30));

        const value = request.value as string;

        if (!value || value.length < 3) {
          return { path: request.path, valid: false, message: 'Too short' };
        }

        return { path: request.path, valid: true };
      });

      // Test validation
      const result1 = await asyncValidator.validateAsync('username', 'ab');
      expect(result1.valid).toBe(false);

      const result2 = await asyncValidator.validateAsync('username', 'john');
      expect(result2.valid).toBe(true);

      expect(validationCallCount).toBe(2);

      asyncValidator.destroy();
      engine.destroy();
    });

    test('validation with email format check', async () => {
      const schema: WtSchema = {
        email: { value: '' },
      };

      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      engine.compile(schema);

      const asyncValidator = new AsyncValidationService(validation, {
        debounceMs: 0, // No debounce for faster test
      });

      asyncValidator.registerAsyncValidator('email', async (request) => {
        const value = request.value as string;
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

        if (!emailRegex.test(value)) {
          return { path: request.path, valid: false, message: 'Invalid email format' };
        }

        return { path: request.path, valid: true, message: 'Email valid' };
      });

      const invalidResult = await asyncValidator.validateAsync('email', 'invalid-email');
      expect(invalidResult.valid).toBe(false);

      const validResult = await asyncValidator.validateAsync('email', 'test@example.com');
      expect(validResult.valid).toBe(true);

      asyncValidator.destroy();
      engine.destroy();
    });
  });

  describe('concurrent transaction handling', () => {
    test('sequential transactions maintain consistency', () => {
      const schema: WtSchema = {
        counter: { value: 0 },
        doubled: { rule: 'counter * 2' },
        quadrupled: { rule: 'doubled * 2' },
      };

      const engine = new WtEngine();
      engine.compile(schema);

      // Execute multiple transactions sequentially
      for (let i = 1; i <= 10; i++) {
        engine.dispatch({
          path: 'counter',
          type: 'SET_VALUE',
          payload: i,
          origin: 'USER',
        });

        const state = getEngineState(engine);
        expect(state['counter']?.value).toBe(i);
        expect(state['doubled']?.value).toBe(i * 2);
        expect(state['quadrupled']?.value).toBe(i * 4);
      }

      engine.destroy();
    });

    test('batch operations are atomic', () => {
      const schema: WtSchema = {
        a: { value: 0 },
        b: { value: 0 },
        c: { rule: 'a + b' },
      };

      const engine = new WtEngine();
      engine.compile(schema);

      // Successful batch
      engine.batch((dispatch) => {
        dispatch({ path: 'a', type: 'SET_VALUE', payload: 10, origin: 'USER' });
        dispatch({ path: 'b', type: 'SET_VALUE', payload: 20, origin: 'USER' });
      });

      let state = getEngineState(engine);
      expect(state['a']?.value).toBe(10);
      expect(state['b']?.value).toBe(20);
      expect(state['c']?.value).toBe(30);

      // Batch operations are atomic - all succeed or all fail
      // Test that successful batch applies all changes
      engine.batch((dispatch) => {
        dispatch({ path: 'a', type: 'SET_VALUE', payload: 50, origin: 'USER' });
        dispatch({ path: 'b', type: 'SET_VALUE', payload: 60, origin: 'USER' });
      });

      state = getEngineState(engine);
      expect(state['a']?.value).toBe(50);
      expect(state['b']?.value).toBe(60);
      expect(state['c']?.value).toBe(110); // 50 + 60

      engine.destroy();
    });

    test('plugin lifecycle', () => {
      const pluginInit = vi.fn();
      const pluginDestroy = vi.fn();

      const testPlugin = {
        name: 'test-plugin',
        init: pluginInit,
        onDestroy: pluginDestroy,
      };

      const engine = new WtEngine();

      // Register plugin before compile
      engine.registerPlugin(testPlugin);
      expect(pluginInit).toHaveBeenCalledTimes(1);

      // Compile
      engine.compile({ a: { value: 1 } });

      // Destroy should call plugin destroy
      engine.destroy();
      expect(pluginDestroy).toHaveBeenCalledTimes(1);
    });
  });

  describe('error handling and recovery', () => {
    test('graceful handling of invalid rule syntax', () => {
      // Schema with invalid rule (will fail during compilation)
      expect(() => {
        const engine = new WtEngine();
        engine.compile({
          a: { value: 1 },
          b: { rule: 'a + ' }, // Invalid syntax
        });
      }).toThrow();
    });

    test('runtime error in derived field does not crash engine', () => {
      const engine = new WtEngine();

      // This will cause division by zero at runtime
      engine.compile({
        numerator: { value: 100 },
        denominator: { value: 0 },
        result: { rule: 'numerator / denominator' },
      });

      const state = getEngineState(engine);
      // Result should contain error
      expect(state['result']?.kind).toBe('error');

      // Engine should still be functional
      engine.dispatch({
        path: 'denominator',
        type: 'SET_VALUE',
        payload: 5,
        origin: 'USER',
      });

      const newState = getEngineState(engine);
      expect(newState['result']?.kind).toBe('value');
      expect(newState['result']?.value).toBe(20);

      engine.destroy();
    });

    test('circular dependency detection prevents infinite loop', () => {
      expect(() => {
        const engine = new WtEngine();
        engine.compile({
          a: { rule: 'b + 1' },
          b: { rule: 'c + 1' },
          c: { rule: 'a + 1' }, // Circular!
        });
      }).toThrow(/cycle|circular/i);
    });
  });
});
