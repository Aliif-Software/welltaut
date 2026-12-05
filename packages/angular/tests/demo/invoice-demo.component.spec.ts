import '@angular/compiler';
import { Injector, StaticProvider, Type, runInInjectionContext } from '@angular/core';
import { HiddenValueBehavior } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { NgWtSchema } from '../../src/schema-transform';
import {
  WtFieldRegistryService,
  provideWtFieldRenderers,
} from '../../src/services/wt-field-registry.service';
import { createFormScope } from '../helpers/form-scope';

const invoiceSchemaFixture: NgWtSchema = {
  version: '2.0',
  fields: {
    customerName: {
      type: 'text',
      value: 'Acme Corporation',
      validations: [{ rule: 'required', message: 'Customer name is required' }],
    },
    customerEmail: {
      type: 'email',
      value: 'billing@acme.com',
      validations: [
        { rule: 'required', message: 'Email is required' },
        { rule: 'email', message: 'Invalid email address' },
      ],
    },
    items: {
      type: 'collection',
      collection: {
        itemSchema: {
          version: '2.0',
          fields: {
            description: {
              type: 'text',
              value: '',
              validations: [{ rule: 'required', message: 'Description is required' }],
            },
            quantity: {
              type: 'number',
              value: 1,
              validations: [{ rule: 'value > 0', message: 'Quantity must be greater than 0' }],
            },
            unitPrice: {
              type: 'number',
              value: 0,
              validations: [{ rule: 'value >= 0', message: 'Price cannot be negative' }],
            },
            lineTotal: {
              type: 'computed',
              rule: 'quantity * unitPrice',
            },
          },
        },
      },
    },
    itemCount: {
      type: 'computed',
      rule: 'COUNT(items[*].description)',
    },
    subtotal: {
      type: 'computed',
      rule: 'SUM(items[*].lineTotal)',
    },
    discountRate: {
      type: 'number',
      value: 0,
      visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'subtotal > 1000' },
    },
    discountAmount: {
      type: 'computed',
      rule: 'IF(subtotal > 1000, subtotal * discountRate, 0)',
    },
    taxableAmount: {
      type: 'computed',
      rule: 'subtotal - discountAmount',
    },
    taxRate: {
      type: 'number',
      value: 0.08,
    },
    taxAmount: {
      type: 'computed',
      rule: 'taxableAmount * taxRate',
    },
    total: {
      type: 'computed',
      rule: 'taxableAmount + taxAmount',
    },
  },
};

function createInvoiceFormScope() {
  const scope = createFormScope();
  const form = scope.formService.createForm(invoiceSchemaFixture);
  return { ...scope, form };
}

describe('Invoice workflow & WtFieldRegistryService integration', () => {
  it('should compile invoice schema with version stamped on exported state', () => {
    const scope = createInvoiceFormScope();

    expect(scope.engineService.getSchemaVersion()).toBe('2.0');
    expect(scope.engineService.exportState()?.schemaVersion).toBe('2.0');
    expect(scope.engineService.getValue('customerName')).toBe('Acme Corporation');
    expect(scope.engineService.getValue('taxRate')).toBe(0.08);
    expect(scope.engineService.getValue('total')).toBe(0);

    scope.destroy();
  });

  it('should keep discountRate hidden when subtotal <= 1000 and show it when subtotal > 1000', () => {
    const scope = createInvoiceFormScope();

    expect(scope.engineService.isFieldVisible('discountRate')).toBe(false);
    expect(scope.formService.getField('discountRate')!().hidden()).toBe(true);

    scope.engineService.appendItem('items', {
      description: 'Consulting',
      quantity: 10,
      unitPrice: 100,
    });
    expect(scope.engineService.getValue('subtotal')).toBe(1000);
    expect(scope.engineService.isFieldVisible('discountRate')).toBe(false);
    expect(scope.formService.getField('discountRate')!().hidden()).toBe(true);

    scope.formService.getField('items[0].quantity')!().value.set(11);
    expect(scope.engineService.getValue('subtotal')).toBe(1100);
    expect(scope.engineService.isFieldVisible('discountRate')).toBe(true);
    expect(scope.formService.getField('discountRate')!().hidden()).toBe(false);

    scope.destroy();
  });

  it('should calculate line totals, discountAmount, taxableAmount, taxAmount, and total across items', () => {
    const scope = createInvoiceFormScope();

    scope.engineService.appendItem('items', {
      description: 'Architecture Review',
      quantity: 10,
      unitPrice: 150,
    });
    scope.engineService.appendItem('items', {
      description: 'Implementation',
      quantity: 5,
      unitPrice: 100,
    });

    expect(scope.engineService.getValue('itemCount')).toBe(2);
    expect(scope.engineService.getValue('subtotal')).toBe(2000);

    scope.formService.getField('discountRate')!().value.set(0.1);
    expect(scope.engineService.getValue('discountAmount')).toBe(200);
    expect(scope.engineService.getValue('taxableAmount')).toBe(1800);
    expect(scope.engineService.getValue('taxAmount')).toBe(144);
    expect(scope.engineService.getValue('total')).toBe(1944);

    scope.destroy();
  });

  it('should register and resolve custom field renderers via provideWtFieldRenderers', () => {
    class MockCurrencyRenderer {}
    const providers = provideWtFieldRenderers({
      currency: MockCurrencyRenderer as Type<unknown>,
    }).map((p) =>
      typeof p === 'function'
        ? ({ provide: p, useClass: p, deps: [] } as StaticProvider)
        : (p as StaticProvider),
    );
    const injector = Injector.create({ providers });
    const registry = runInInjectionContext(injector, () => new WtFieldRegistryService());

    expect(registry.has('currency')).toBe(true);
    expect(registry.get('currency')).toBe(MockCurrencyRenderer);
    expect(registry.get('nonexistent')).toBeUndefined();
  });
});
