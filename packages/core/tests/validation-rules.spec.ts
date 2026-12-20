import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { WtSchema, HiddenValueBehavior, PrecisionMode, SetValueCommand } from '../src/core/model';
import { WtValidation } from '../src/validation/wt-validation';

describe('WtValidation', () => {
  let engine: WtEngine;
  let validation: WtValidation;

  beforeEach(() => {
    engine = new WtEngine();
    validation = new WtValidation(engine);
  });

  afterEach(() => {
    validation.destroy();
    engine.destroy();
  });

  describe('validation rules', () => {
    it('should validate field with simple rule', () => {
      const schema: WtSchema = {
        Price: {
          value: 100,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should attach cleanly to an already-compiled engine', () => {
      const precompiledEngine = new WtEngine();
      precompiledEngine.compile({
        Price: {
          value: -5,
          validations: [{ rule: 'Price > 0', message: 'Price must be positive' }],
        },
      });
      const attached = new WtValidation(precompiledEngine);
      expect(attached.validateField('Price').valid).toBe(false);
      precompiledEngine.dispatch({
        type: CommandType.SetValue,
        path: 'Price',
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(attached.validateField('Price').valid).toBe(true);
      attached.destroy();
      precompiledEngine.destroy();
    });

    it('should support value alias in validation rules', () => {
      const schema: WtSchema = {
        quantity: {
          value: 0,
          validations: [{ rule: 'value > 0', message: 'Quantity must be greater than 0' }],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('quantity').valid).toBe(false);

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'quantity',
        payload: 1,
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('quantity').valid).toBe(true);
    });

    it('should support email validation rule', () => {
      const schema: WtSchema = {
        email: {
          value: 'not-an-email',
          validations: [{ rule: ValidationRuleName.Email, message: 'Invalid email' }],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('email').valid).toBe(false);

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'email',
        payload: 'a@b.co',
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('email').valid).toBe(true);
    });

    it('should support pluggable custom validators via registerValidator', () => {
      validation.registerValidator('iban', (value) => {
        return typeof value === 'string' && /^DE\d{4}$/.test(value);
      });

      engine.compile({
        account: {
          value: 'INVALID',
          validations: [{ rule: 'iban', message: 'Invalid IBAN' }],
        },
      });

      expect(validation.hasValidator('iban')).toBe(true);
      expect(validation.validateField('account').valid).toBe(false);
      expect(validation.validateField('account').errors[0]?.message).toBe('Invalid IBAN');

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'account',
        payload: 'DE1234',
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('account').valid).toBe(true);
    });

    it('should fail validation when rule evaluates to false', () => {
      const schema: WtSchema = {
        Price: {
          value: -10,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.message).toBe('Price must be positive');
    });

    it('should support multiple validation rules', () => {
      const schema: WtSchema = {
        Price: {
          value: 150,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
            {
              rule: 'Price < 100',
              message: 'Price must be under 100',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.message).toBe('Price must be under 100');
    });

    it('should support warning severity', () => {
      const schema: WtSchema = {
        Price: {
          value: 100,
          validations: [
            {
              rule: 'Price < 50',
              message: 'Price is high',
              severity: 'warning',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(true);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]?.message).toBe('Price is high');
    });

    it('should emit validation results on dispatch', () => {
      const schema: WtSchema = {
        Price: {
          value: 100,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);

      const validationListener = vi.fn();
      validation.subscribeToValidations(validationListener);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 50,
      } as SetValueCommand);

      expect(validationListener).toHaveBeenCalled();
      const firstCall = validationListener.mock.calls[0];
      expect(firstCall).toBeDefined();
      const results = firstCall?.[0];
      expect(results).toBeInstanceOf(Array);
    });
  });

  describe('cross-field validation', () => {
    it('should validate using other field values', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
        Discount: {
          value: 20,
          validations: [
            {
              rule: 'Discount < Price',
              message: 'Discount must be less than price',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Discount');

      expect(result.valid).toBe(true);
    });

    it('should fail when cross-field rule is violated', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
        Discount: {
          value: 150,
          validations: [
            {
              rule: 'Discount < Price',
              message: 'Discount must be less than price',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Discount');

      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Discount must be less than price');
    });

    it('should update validation rules after PATCH_METADATA', () => {
      const schema: WtSchema = {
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
      };

      engine.compile(schema);
      expect(validation.validateField('Price').valid).toBe(true);

      engine.dispatch({
        path: 'Price',
        type: CommandType.PatchMetadata,
        payload: {
          validations: [
            {
              rule: 'Price < 5',
              message: 'Price must be under 5',
              severity: 'error',
            },
          ],
        },
      });

      const result = validation.validateField('Price');
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Price must be under 5');
    });

    it('should rollback validation rules on failed batch', () => {
      const schema: WtSchema = {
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
      };

      engine.compile(schema);
      expect(validation.validateField('Price').valid).toBe(true);

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({
            path: 'Price',
            type: CommandType.PatchMetadata,
            payload: {
              validations: [
                {
                  rule: 'Price < 5',
                  message: 'Price must be under 5',
                  severity: 'error',
                },
              ],
            },
          });
          throw new Error('rollback');
        });
      }).toThrow('rollback');

      const afterRollback = validation.validateField('Price');
      expect(afterRollback.valid).toBe(true);
      expect(afterRollback.errors).toHaveLength(0);
    });

    it.each(['', '   ', 'value >>> 0'])('rejects invalid validation %j before replacing the prior schema', (rule) => {
      engine.compile({ amount: { value: 1 } });
      const validations = [{ rule, message: 'Broken validation syntax' }];
      expect(() => engine.compile({ amount: { value: 10, validations } })).toThrow(
        expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }),
      );
      expect(() =>
        engine.dispatch({
          type: CommandType.PatchMetadata,
          path: 'amount',
          payload: { validations },
        }),
      ).toThrow(expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }));
      expect(engine.exportState().values).toEqual({ amount: 1 });
      expect(validation.validateField('amount').valid).toBe(true);
    });

    it('should fail closed when a rule evaluates against an empty string or null', () => {
      const schema: WtSchema = {
        Amount: {
          value: '',
          validations: [{ rule: 'value > 0', message: 'Amount must be positive' }],
        },
        NullAmount: {
          value: null,
          validations: [{ rule: 'NullAmount > 0', message: 'NullAmount must be positive' }],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('Amount').valid).toBe(false);
      expect(validation.validateField('NullAmount').valid).toBe(false);
    });

    it('should resolve collection item sibling short names and clean up rules on removeItem', () => {
      const schema: WtSchema = {
        items: {
          collection: {
            itemSchema: {
              unitPrice: { value: 100 },
              discount: {
                value: 10,
                validations: [
                  {
                    rule: 'discount <= unitPrice',
                    message: 'Discount cannot exceed unit price',
                  },
                ],
              },
            },
          },
        },
      };

      engine.compile(schema);
      engine.appendItem('items', { unitPrice: 100, discount: 20 });
      engine.appendItem('items', { unitPrice: 50, discount: 80 });

      expect(validation.validateField('items[0].discount').valid).toBe(true);
      expect(validation.validateField('items[1].discount').valid).toBe(false);
      expect(validation.validateFieldValue('items[0].discount', 120).valid).toBe(false);

      engine.removeItem('items', 1);
      const allResults = validation.validateAll();
      expect(allResults.map((r) => r.path)).toEqual(['items[0].discount']);
      expect(allResults.every((r) => r.valid)).toBe(true);
    });

    it('should pass optional guarded validations using short-circuit || and null equality', () => {
      const schema: WtSchema = {
        minLimit: { value: 10 },
        optionalAmount: {
          value: null,
          validations: [
            {
              rule: 'IS_NULL(value) || value >= minLimit',
              message: 'Amount must be at least minLimit',
            },
            {
              rule: 'value == null || value <= 100',
              message: 'Amount cannot exceed 100',
            },
          ],
        },
        flag: { value: false },
        guarded: { rule: 'flag && !IS_NULL(optionalAmount) && optionalAmount >= minLimit' },
      };

      engine.compile(schema);
      expect(validation.validateField('optionalAmount').valid).toBe(true);
      expect(engine.getBlackboard().get('guarded')).toEqual({ kind: 'value', value: false });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'optionalAmount',
        payload: 5,
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('optionalAmount').valid).toBe(false);

      // Right-hand side dependencies of short-circuit && remain tracked in the DAG
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: true,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('guarded')).toEqual({ kind: 'value', value: false });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'optionalAmount',
        payload: 25,
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('optionalAmount').valid).toBe(true);
      expect(engine.getBlackboard().get('guarded')).toEqual({ kind: 'value', value: true });
    });

    it('should evaluate decimal-precision validation expressions without IEEE-754 drift', () => {
      engine.compile({
        amount: {
          value: '0.3',
          precision: PrecisionMode.Decimal,
          validations: [
            {
              rule: 'value >= 0.1 + 0.2',
              message: 'Amount must be at least 0.30',
            },
          ],
        },
      });

      expect(validation.validateField('amount').valid).toBe(true);
      expect(validation.validateFieldValue('amount', 0.29).valid).toBe(false);
    });

    it('should support validatePaths and validateSubtree scoped validation', () => {
      engine.compile({
        showExtra: { value: false },
        'user.name': {
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Name required' }],
        },
        'user.extra': {
          value: '',
          visibility: { rule: 'showExtra == true', onHide: HiddenValueBehavior.Preserve },
          validations: [{ rule: ValidationRuleName.Required, message: 'Extra required' }],
        },
        'userProfile.bio': {
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Bio required' }],
        },
        items: {
          collection: {
            itemSchema: {
              qty: {
                value: 0,
                validations: [{ rule: 'value > 0', message: 'Qty must be positive' }],
              },
            },
          },
        },
      });
      engine.appendItem('items', { qty: 0 });

      const byPaths = validation.validatePaths(['user.name', 'user.name', 'user.extra']);
      expect(byPaths.map((r) => r.path)).toEqual(['user.name', 'user.extra']);
      expect(byPaths[0]?.valid).toBe(false);
      expect(byPaths[1]?.valid).toBe(true); // hidden

      const userSubtree = validation.validateSubtree('user');
      expect(userSubtree.map((r) => r.path)).toEqual(['user.name', 'user.extra']);
      expect(userSubtree.map((r) => r.path)).not.toContain('userProfile.bio');

      const itemsSubtree = validation.validateSubtree('items');
      expect(itemsSubtree.map((r) => r.path)).toEqual(['items[0].qty']);
      expect(itemsSubtree[0]?.valid).toBe(false);
    });
  });
});
