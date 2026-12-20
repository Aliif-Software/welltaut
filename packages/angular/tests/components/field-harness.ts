import '@angular/compiler';
import { DestroyRef, StaticProvider, WritableSignal, runInInjectionContext, signal } from '@angular/core';

import { WtFieldComponent } from '../../src/components/wt-field.component';
import { WtFieldType } from '../../src/constants';
import { NgWtField, NgWtSchema } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFieldRegistryService } from '../../src/services/wt-field-registry.service';
import { WtFormService } from '../../src/services/wt-form.service';
import { createChildInjector, createFormScope } from '../helpers/form-scope';
export function createFieldTestHarness(schema: NgWtSchema, initialFieldName: string) {
  const scope = createFormScope([
    {
      provide: WtFieldRegistryService,
      useClass: WtFieldRegistryService,
      deps: [],
    } as StaticProvider,
  ]);
  const { injector, engineService, formService, destroyRef } = scope;

  const childInjector = createChildInjector(injector, [
    { provide: WtEngineService, useValue: engineService },
    { provide: WtFormService, useValue: formService },
    { provide: WtFieldRegistryService, useValue: injector.get(WtFieldRegistryService) },
    { provide: DestroyRef, useValue: destroyRef },
  ]);

  formService.createForm(schema);

  const component = runInInjectionContext(childInjector, () => new WtFieldComponent());
  const fieldNameSignal: WritableSignal<string> = signal(initialFieldName);
  const fieldSignal: WritableSignal<NgWtField | undefined> = signal(schema.fields[initialFieldName]);
  const hideLabelSignal: WritableSignal<boolean> = signal(false);

  Object.assign(component, {
    fieldName: fieldNameSignal,
    field: fieldSignal,
    hideLabel: hideLabelSignal,
  });

  return {
    component,
    childInjector,
    engineService,
    formService,
    fieldNameSignal,
    fieldSignal,
    hideLabelSignal,
    destroy: scope.destroy,
  };
}

export const sampleSchema = {
  version: '1.0',
  fields: {
    customerName: {
      type: WtFieldType.Text,
      value: 'Acme',
      validations: [{ rule: 'required', message: 'Customer name is required' }],
      ui: { label: 'Customer Name', hint: 'Legal entity name' },
    },
    customerEmail: {
      type: WtFieldType.Email,
      value: 'billing@acme.com',
      validations: [{ rule: 'email', message: 'Invalid email' }],
    },
    quantity: {
      type: WtFieldType.Number,
      value: 2,
      validations: [{ rule: 'value > 0', message: 'Must be positive' }],
    },
    invoiceDate: {
      type: WtFieldType.Date,
      value: '2026-01-01',
    },
    lineTotal: {
      type: WtFieldType.Computed,
      rule: 'quantity * 50',
    },
    tierLabel: {
      type: WtFieldType.Computed,
      rule: 'IF(quantity > 10, "Enterprise", "Standard")',
    },
  },
} satisfies NgWtSchema;
