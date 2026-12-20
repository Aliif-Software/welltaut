import '@angular/compiler';
import { DestroyRef, computed } from '@angular/core';
import { ValidationRuleName } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import { NgWtSchema } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFormService, provideWtForm } from '../../src/services/wt-form.service';
import { createFormScope } from '../helpers/form-scope';
import { createTestInjector } from '../helpers/test-injector';

describe('WtFormService (Angular Signal Forms)', () => {
  it('should resolve named collection $ref with setTransformOptions and build item fields with validators', () => {
    const scope = createFormScope();
    const lineItemSchema: NgWtSchema = {
      version: '1.0',
      fields: {
        description: {
          type: 'text',
          value: '',
          validations: [{ rule: 'required', message: 'Item description is required' }],
        },
        qty: {
          type: 'number',
          value: 1,
          validations: [{ rule: 'value > 0', message: 'Qty must be > 0' }],
        },
      },
    };

    scope.formService.setTransformOptions({
      schemaRegistry: { LineItem: lineItemSchema },
    });

    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        items: {
          type: 'collection',
          collection: { itemSchema: 'LineItem' },
        },
      },
    };

    scope.formService.createForm(schema);

    const resolvedUiSchema = scope.formService.getUiSchema();
    expect(typeof resolvedUiSchema?.fields.items?.collection?.itemSchema).toBe('object');
    expect(scope.engineService.getUiSchema()).toBe(resolvedUiSchema);

    scope.engineService.appendItem('items', { description: '', qty: 0 });

    const descField = scope.requireField('items[0].description');
    const qtyField = scope.requireField('items[0].qty');
    expect(descField).not.toBeNull();
    expect(qtyField).not.toBeNull();
    expect(descField().invalid()).toBe(true);
    expect(descField().errors()[0]?.message).toBe('Item description is required');
    expect(qtyField().invalid()).toBe(true);
    expect(qtyField().errors()[0]?.message).toBe('Qty must be > 0');

    scope.destroy();
  });

  it('should recompile engine and update Signal Form fields (including same-named fields) on dynamic schema swap', () => {
    const scope = createFormScope();
    const schemaA: NgWtSchema = {
      version: '1.0',
      fields: {
        firstField: { type: 'text', value: 'Hello' },
        sharedPrice: { type: 'number', value: 10 },
      },
    };
    const schemaB: NgWtSchema = {
      version: '2.0',
      fields: {
        secondField: { type: 'number', value: 42 },
        sharedPrice: {
          type: 'number',
          value: 99,
          validations: [{ rule: 'value >= 100', message: 'Min 100 in v2' }],
        },
      },
    };

    scope.formService.createForm(schemaA);
    expect(scope.formService.hasField('firstField')).toBe(true);
    expect(scope.formService.hasField('secondField')).toBe(false);
    expect(scope.requireField('sharedPrice')().value()).toBe(10);
    expect(scope.requireField('sharedPrice')().valid()).toBe(true);

    scope.formService.createForm(schemaB);
    expect(scope.formService.hasField('firstField')).toBe(false);
    expect(scope.formService.hasField('secondField')).toBe(true);
    expect(scope.formService.getFieldValue('secondField')).toBe(42);
    expect(scope.requireField('sharedPrice')().value()).toBe(99);
    expect(scope.requireField('sharedPrice')().invalid()).toBe(true);
    expect(scope.requireField('sharedPrice')().errors()[0]?.message).toBe('Min 100 in v2');

    scope.destroy();
  });

  it('should re-evaluate cross-field validations when a sibling dependency changes', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        price: { type: 'number', value: 100 },
        discount: {
          type: 'number',
          value: 80,
          validations: [{ rule: 'discount < price', message: 'Discount must be less than price' }],
        },
      },
    };

    scope.formService.createForm(schema);
    const priceField = scope.requireField('price');
    const discountField = scope.requireField('discount');

    expect(discountField().valid()).toBe(true);

    // Lowering price below discount invalidates discount field automatically
    priceField().value.set(50);
    expect(discountField().invalid()).toBe(true);
    expect(discountField().errors()[0]?.message).toBe('Discount must be less than price');

    // Raising price above discount makes discount valid again
    priceField().value.set(120);
    expect(discountField().valid()).toBe(true);

    scope.destroy();
  });

  it('rechecks the readonly policy when the field type changes at the same path', () => {
    const scope = createFormScope();
    const { formService } = scope;
    const text: NgWtSchema = {
      version: '1',
      fields: { field: { type: WtFieldType.Text, value: 'x' } },
    };
    try {
      formService.setReadonly(true);
      formService.createForm(text);
      expect(scope.requireField('field')().disabled()).toBe(false);
      formService.createForm({
        version: '2',
        fields: { field: { type: WtFieldType.Checkbox, value: true } },
      });
      expect(scope.requireField('field')().disabled()).toBe(true);
      scope.engineService.compile(text);
      expect(scope.requireField('field')().disabled()).toBe(false);
    } finally {
      scope.destroy();
    }
  });

  it('should track readonly and disabled state on Signal Form fields', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        customerName: { type: 'text', value: 'Acme' },
      },
    };
    scope.formService.createForm(schema);
    const field = scope.requireField('customerName');

    expect(scope.formService.isReadonly()).toBe(false);
    expect(field().readonly()).toBe(false);
    scope.formService.setReadonly(true);
    expect(scope.formService.isReadonly()).toBe(true);
    expect(field().readonly()).toBe(true);
    scope.formService.setReadonly(false);
    expect(scope.formService.isReadonly()).toBe(false);
    expect(field().readonly()).toBe(false);

    expect(scope.formService.isDisabled()).toBe(false);
    expect(field().disabled()).toBe(false);
    scope.formService.setDisabled(true);
    expect(scope.formService.isDisabled()).toBe(true);
    expect(field().disabled()).toBe(true);
    expect(scope.formService.status()).toBe('DISABLED');

    scope.destroy();
  });

  it('should completely isolate two separate provideWtForm() injector scopes', () => {
    const scopeA = createFormScope();
    const scopeB = createFormScope();

    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        customerName: { type: 'text', value: 'Initial' },
      },
    };

    scopeA.formService.createForm(schema);
    scopeB.formService.createForm(schema);

    scopeA.requireField('customerName')().value.set('Customer A');

    expect(scopeA.formService.getFieldValue('customerName')).toBe('Customer A');
    expect(scopeB.formService.getFieldValue('customerName')).toBe('Initial');
    expect(scopeB.requireField('customerName')().value()).toBe('Initial');

    scopeA.destroy();
    scopeB.destroy();
  });

  it('should populate engineService.getUiSchema() and resolveUiField() after formService.createForm()', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        customerName: { type: 'text', value: 'Acme', ui: { label: 'Customer Name' } },
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                description: { type: 'text', value: '', ui: { label: 'Line Item' } },
              },
            },
          },
        },
      },
    };

    scope.formService.createForm(schema);

    expect(scope.engineService.getUiSchema()).toBeDefined();
    expect(scope.engineService.getUiSchema()).toBe(scope.formService.getUiSchema());
    expect(scope.engineService.resolveUiField('customerName')?.ui?.label).toBe('Customer Name');
    expect(scope.engineService.resolveUiField('items[0].description')?.ui?.label).toBe('Line Item');

    scope.destroy();
  });

  it('should register DestroyRef teardown when created through provideWtForm() factory providers', () => {
    const injector = createTestInjector(provideWtForm());
    const destroyRef = injector.get(DestroyRef);
    const registeredCallbacks: Array<() => void> = [];
    const origOnDestroy = destroyRef.onDestroy.bind(destroyRef);
    vi.spyOn(destroyRef, 'onDestroy').mockImplementation((cb) => {
      registeredCallbacks.push(cb);
      return origOnDestroy(cb);
    });

    try {
      const engineService = injector.get(WtEngineService);
      const countBeforeForm = registeredCallbacks.length;
      const formService = injector.get(WtFormService);
      expect(registeredCallbacks.length).toBe(countBeforeForm + 1);

      const formDestroyCallback = registeredCallbacks.at(-1);
      expect(formDestroyCallback).toBeDefined();

      formService.createForm({
        version: '1.0',
        fields: {
          customerName: { type: 'text', value: 'Acme' },
        },
      });
      expect(formService.value()['customerName']).toBe('Acme');

      // Invoke only the DestroyRef callback registered by WtFormService (simulating component NodeInjector teardown)
      formDestroyCallback?.();

      // Engine updates after DestroyRef teardown must no longer sync into the destroyed form service
      engineService.setValue('customerName', 'Updated After Destroy');
      expect(formService.value()['customerName']).toBe('Acme');

      // Calling ngOnDestroy again stays idempotent
      expect(() => formService.ngOnDestroy()).not.toThrow();
    } finally {
      injector.destroy();
    }
  });

  it('reuses cached schema across value edits and refreshes only when compiled schema changes', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        price: {
          type: WtFieldType.Number,
          value: 10,
          validations: [{ rule: 'value > 0', message: 'Positive' }],
        },
        note: { type: WtFieldType.Text },
        items: {
          type: WtFieldType.Collection,
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                qty: { type: WtFieldType.Number, value: 1 },
              },
            },
          },
        },
      },
    };

    scope.formService.createForm(schema);
    const engine = scope.engineService.getEngine();
    expect(engine).not.toBeNull();
    if (!engine) return;
    const getSchemaSpy = vi.spyOn(engine, 'getSchema');

    // Repeated cached schema reads and hot-path keystrokes must not invoke engine.getSchema()
    scope.engineService.getCachedSchema();
    scope.formService.setFieldValue('price', 25);
    scope.formService.setFieldValue('note', 'hello');
    scope.formService.setFieldValue('price', -5);
    expect(scope.formService.getErrors('price')).toHaveLength(2);
    expect(getSchemaSpy).toHaveBeenCalledTimes(0);

    // Structural collection mutation bumps schemaRevision and refreshes cache once
    scope.engineService.appendItem('items', { qty: 3 });
    expect(scope.engineService.getCachedSchema()['items[0].qty']).toBeDefined();
    expect(getSchemaSpy).toHaveBeenCalledTimes(1);
    expect(scope.formService.value()['items[0].qty']).toBe(3);
    expect(getSchemaSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps form status disabled and invalid after engine destruction', () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: {
        email: {
          type: WtFieldType.Text,
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Email required' }],
        },
      },
    });
    expect(scope.formService.status()).toBe('INVALID');
    expect(scope.formService.valid()).toBe(false);

    scope.engineService.ngOnDestroy();

    expect(scope.formService.status()).toBe('DISABLED');
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.invalid()).toBe(false);
  });

  it('tracks collection field availability reactively in getField/hasField and syncs flat WtSchema edits', () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: {
        items: {
          type: WtFieldType.Collection,
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                qty: { type: WtFieldType.Number, value: 2 },
              },
            },
          },
        },
      },
    });

    const hasFirstRowQty = computed(() => scope.formService.hasField('items[0].qty'));
    expect(hasFirstRowQty()).toBe(false);

    scope.engineService.appendItem('items', { qty: 5 });
    expect(hasFirstRowQty()).toBe(true);

    scope.engineService.removeItem('items', 0);
    expect(hasFirstRowQty()).toBe(false);

    // Recompiling directly with a flat WtSchema clears uiSchema; subsequent engine edits must still sync.
    scope.engineService.compile({
      amount: { value: 10 },
      total: { rule: 'amount * 2' },
    });
    expect(scope.formService.value()['amount']).toBe(10);

    scope.engineService.setValue('amount', 25);
    expect(scope.formService.value()['amount']).toBe(25);
    expect(scope.engineService.getValue('total')).toBe(50);
  });
});
