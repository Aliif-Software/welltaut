import '@angular/compiler';
import { runInInjectionContext, signal } from '@angular/core';
import {
  CommandType,
  HiddenValueBehavior,
  InvalidNumericDraftMessage,
  PrecisionMode,
  ValidationRuleName,
} from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import {
  WtCheckboxControlComponent,
  WtComputedControlComponent,
  WtNumberControlComponent,
  WtTextControlComponent,
} from '../../src/components';
import { WtFieldShellComponent } from '../../src/components/wt-field-shell.component';
import { WtFormComponent } from '../../src/components/wt-form.component';
import { WtNodeComponent } from '../../src/components/wt-node.component';
import { WtFieldType } from '../../src/constants';
import { NgWtField, NgWtSchema } from '../../src/schema-transform';
import { WtFormService } from '../../src/services/wt-form.service';
import { WT_TEXT_RESOLVER } from '../../src/services/wt-text-resolver';
import { createChildInjector, createFormScope } from '../helpers/form-scope';
import { createFieldTestHarness, sampleSchema } from './field-harness';

describe('WtFieldComponent', () => {
  it('should derive controlName, form-scoped inputId, errorId, hintId, and isRequired from field inputs', () => {
    const harness = createFieldTestHarness(sampleSchema, 'customerName');
    const expectedPrefix = `${harness.formService.getFieldIdPrefix()}-wt-field-customerName`;

    expect(harness.component.controlName()).toBe('customerName');
    expect(harness.component.inputId()).toBe(expectedPrefix);
    expect(harness.component.errorId()).toBe(`${expectedPrefix}-error`);
    expect(harness.component.hintId()).toBe(`${expectedPrefix}-hint`);
    expect(harness.component.isRequired()).toBe(true);
    expect(harness.component.activeForm()).toBe(harness.formService.getForm());

    harness.destroy();
  });

  it('should resolve an omitted [field] input from the authoring schema', () => {
    const harness = createFieldTestHarness(sampleSchema, 'customerName');

    harness.fieldSignal.set(undefined);
    expect(harness.component.resolvedField()).toStrictEqual(sampleSchema.fields['customerName']);
    expect(harness.component.isRequired()).toBe(true);
    expect(harness.component.inputType()).toBe('text');

    harness.destroy();
  });

  it('should resolve inputType for text, email, number, and date fields', () => {
    const harness = createFieldTestHarness(sampleSchema, 'customerName');
    expect(harness.component.inputType()).toBe('text');

    harness.fieldNameSignal.set('customerEmail');
    harness.fieldSignal.set(sampleSchema.fields['customerEmail']);
    expect(harness.component.inputType()).toBe('email');

    harness.fieldNameSignal.set('quantity');
    harness.fieldSignal.set(sampleSchema.fields['quantity']);
    expect(harness.component.inputType()).toBe(WtFieldType.Text);

    harness.fieldNameSignal.set('invoiceDate');
    harness.fieldSignal.set(sampleSchema.fields['invoiceDate']);
    expect(harness.component.inputType()).toBe('date');

    harness.destroy();
  });

  it('distinguishes Decimal results from identical computed text after recompilation', () => {
    const harness = createFieldTestHarness(
      {
        version: '1',
        fields: {
          amount: { type: WtFieldType.Number, value: '11.5', precision: PrecisionMode.Decimal },
          total: { type: WtFieldType.Computed, rule: 'amount + 1' },
        },
      },
      'total',
    );
    try {
      expect(harness.component.computedValue()).toBe('12.5');
      expect(harness.component.isNumericComputed()).toBe(true);
      expect(harness.component.numericComputedValue()).toBeNull();
      harness.engineService.compile({
        version: '2',
        fields: { total: { type: WtFieldType.Computed, rule: '"12.5"' } },
      });
      expect(harness.component.computedValue()).toBe('12.5');
      expect(harness.component.isNumericComputed()).toBe(false);
    } finally {
      harness.destroy();
    }
  });

  it('should distinguish numeric vs non-numeric computed fields via isNumericComputed()', () => {
    const harness = createFieldTestHarness(sampleSchema, 'lineTotal');
    harness.fieldSignal.set(sampleSchema.fields['lineTotal']);

    expect(harness.component.computedValue()).toBe(100);
    expect(harness.component.isNumericComputed()).toBe(true);

    // Non-numeric string computed field must not be treated as numeric
    harness.fieldNameSignal.set('tierLabel');
    harness.fieldSignal.set(sampleSchema.fields['tierLabel']);

    expect(harness.component.computedValue()).toBe('Standard');
    expect(harness.component.isNumericComputed()).toBe(false);

    harness.engineService.setValue('quantity', 20);
    expect(harness.component.computedValue()).toBe('Enterprise');
    expect(harness.component.isNumericComputed()).toBe(false);

    harness.destroy();
  });

  it('should report validation errors, error messages, and aria-describedby accurately', () => {
    const harness = createFieldTestHarness(sampleSchema, 'customerName');
    const expectedPrefix = `${harness.formService.getFieldIdPrefix()}-wt-field-customerName`;

    // Valid with hint -> describedBy points to hintId
    expect(harness.component.hasError()).toBe(false);
    expect(harness.component.describedBy()).toBe(`${expectedPrefix}-hint`);

    // When hideLabel is true, hint is suppressed
    harness.hideLabelSignal.set(true);
    expect(harness.component.describedBy()).toBeNull();
    harness.hideLabelSignal.set(false);

    // Trigger required error
    const field = harness.formService.getField('customerName');
    if (!field) throw new Error('Expected customerName field');
    field().value.set('');
    field().markAsTouched();

    expect(harness.component.hasError()).toBe(true);
    expect(harness.component.getErrorMessage()).toBe('Customer name is required');
    expect(harness.component.describedBy()).toBe(`${expectedPrefix}-error`);

    harness.destroy();
  });

  it('produces distinct DOM IDs for identical paths across independent form scopes', () => {
    const first = createFieldTestHarness(sampleSchema, 'customerName');
    const second = createFieldTestHarness(sampleSchema, 'customerName');

    expect(first.component.inputId()).not.toBe(second.component.inputId());
    expect(first.component.errorId()).not.toBe(second.component.errorId());
    expect(first.component.hintId()).not.toBe(second.component.hintId());
    expect(first.component.inputId()).toMatch(/^wt-form-\d+-wt-field-customerName$/);
    expect(second.component.inputId()).toMatch(/^wt-form-\d+-wt-field-customerName$/);

    first.destroy();
    second.destroy();
  });

  it('should reflect formService readonly state via isReadonly()', () => {
    const harness = createFieldTestHarness(sampleSchema, 'customerName');

    expect(harness.component.isReadonly()).toBe(false);
    harness.formService.setReadonly(true);
    expect(harness.component.isReadonly()).toBe(true);

    harness.destroy();
  });

  it('reactively resolves group and collection titles with schema and path fallbacks', () => {
    const localize = signal(false);
    const label = vi.fn((path: string, field: NgWtField) => (localize() ? `${path} (${field.type})` : undefined));
    const scope = createFormScope([{ provide: WT_TEXT_RESOLVER, useValue: { label } }]);
    const injector = createChildInjector(scope.injector, [{ provide: WtFormService, useValue: scope.formService }]);
    const schema: NgWtSchema = {
      version: '1',
      fields: {
        order: {
          type: WtFieldType.Object,
          ui: { label: 'Order details' },
          fields: {
            items: {
              type: WtFieldType.Collection,
              collection: { itemSchema: { version: '1', fields: {} } },
            },
          },
        },
      },
    };
    try {
      scope.formService.createForm(schema);
      const node = runInInjectionContext(injector, () => new WtNodeComponent());
      const path = signal('order');
      Object.assign(node, { path });
      expect(node.resolvedLabel()).toBe('Order details');
      localize.set(true);
      expect(node.resolvedLabel()).toBe(`order (${WtFieldType.Object})`);
      expect(label).toHaveBeenLastCalledWith('order', node.resolvedField());
      path.set('order.items');
      expect(node.resolvedLabel()).toBe(`order.items (${WtFieldType.Collection})`);
      expect(label).toHaveBeenLastCalledWith('order.items', node.resolvedField());
      localize.set(false);
      expect(node.resolvedLabel()).toBe('order.items');
      label.mockReturnValueOnce('');
      localize.set(true);
      expect(node.resolvedLabel()).toBe('');
    } finally {
      scope.destroy();
    }
  });

  it('should resolve strongly-typed built-in control renderers from WtFieldRegistryService and dispatch WtNodeComponent by level and type', () => {
    const nestedSchema = {
      version: '1.0',
      fields: {
        customer: {
          type: WtFieldType.Object,
          ui: { label: 'Customer Section' },
          fields: {
            name: { type: WtFieldType.Text, value: 'Acme', ui: { label: 'Name' } },
            active: { type: WtFieldType.Checkbox, value: true, ui: { label: 'Active' } },
          },
        },
        qty: { type: WtFieldType.Number, value: 3 },
        total: { type: WtFieldType.Computed, rule: 'qty * 10' },
        secretCode: {
          type: WtFieldType.Text,
          value: 'hidden',
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'qty > 10' },
        },
      },
    } satisfies NgWtSchema;

    const harness = createFieldTestHarness(nestedSchema, 'qty');
    expect(harness.component.activeRenderer()).toBe(WtNumberControlComponent);

    harness.fieldNameSignal.set('total');
    harness.fieldSignal.set(nestedSchema.fields['total']);
    expect(harness.component.activeRenderer()).toBe(WtComputedControlComponent);

    // Visibility rule automatically hides secretCode when qty <= 10
    harness.fieldNameSignal.set('secretCode');
    harness.fieldSignal.set(nestedSchema.fields['secretCode']);
    expect(harness.component.isVisible()).toBe(false);
    harness.engineService.setValue('qty', 15);
    expect(harness.component.isVisible()).toBe(true);

    // Verify WtNodeComponent resolves object groups and child entries by level
    const node = runInInjectionContext(harness.childInjector, () => new WtNodeComponent());
    Object.assign(node, {
      path: signal('customer'),
      field: signal(undefined),
      level: signal(0),
      hideLabel: signal(false),
    });
    expect(node.isObjectGroup()).toBe(true);
    expect(node.isCollection()).toBe(false);
    expect(node.childEntries().map((c) => c.path)).toEqual(['customer.name', 'customer.active']);

    // Verify WtFieldShellComponent level-based typography and checkbox label suppression
    const shell = runInInjectionContext(harness.childInjector, () => new WtFieldShellComponent());
    Object.assign(shell, {
      fieldName: signal('customer.active'),
      field: signal(nestedSchema.fields['customer'].fields['active']),
      inputId: signal('id-1'),
      errorId: signal('id-1-err'),
      hintId: signal('id-1-hint'),
      hideLabel: signal(false),
      isRequired: signal(false),
      hasError: signal(false),
      errorMessage: signal(''),
      level: signal(1),
    });
    expect(shell.showHeaderLabel()).toBe(false);
    expect(shell.labelClass()).toBe('wt-field-label-nested');

    expect(WtTextControlComponent).toBeDefined();
    expect(WtCheckboxControlComponent).toBeDefined();

    // WtFormComponent compiles only in ngOnInit/ngOnChanges, keeping form() a pure read-only signal
    const formComp = runInInjectionContext(harness.childInjector, () => new WtFormComponent());
    Object.assign(formComp, {
      schema: signal(nestedSchema),
      disabled: signal(false),
      readonly: signal(false),
    });
    expect(formComp.form()).toBeNull();
    formComp.ngOnChanges();
    expect(formComp.form()).not.toBeNull();
    expect(formComp.rootEntries().length).toBe(4);
    formComp.ngOnDestroy();

    harness.destroy();
  });

  it.each([WtFieldType.Text, WtFieldType.Textarea])(
    'clears a Decimal %s signal to null and blocks submission of incomplete edits',
    async (type) => {
      const schema: NgWtSchema = {
        version: '1',
        fields: { amount: { type, precision: PrecisionMode.Decimal, value: '12' } },
      };
      const harness = createFieldTestHarness(schema, 'amount');
      const { childInjector, engineService, formService, component } = harness;
      const form = runInInjectionContext(childInjector, () => new WtFormComponent());
      Object.assign(form, { schema: signal(schema) });
      const submitted = vi.fn();
      const invalid = vi.fn();
      form.submitted.subscribe(submitted);
      form.invalidSubmit.subscribe(invalid);
      try {
        form.ngOnInit();
        const field = formService.getField('amount');
        if (field === null) throw new Error('Expected amount');
        expect(formService.getStringField('amount')).toBeNull();
        field().value.set('');
        expect(engineService.getValue('amount')).toBeNull();
        await form.onSubmit();
        expect(submitted).toHaveBeenCalledWith({ amount: null });

        field().value.set('12');
        const changed = vi.fn();
        form.valueChange.subscribe(changed);
        field().value.set('-');
        expect(engineService.getValue('amount')).toBe('12');
        expect(changed).not.toHaveBeenCalled();
        expect(engineService.selectFieldSlice('amount')().draft?.text).toBe('-');
        expect(formService.status()).toBe('INVALID');
        await form.onSubmit();
        expect(invalid).toHaveBeenCalledOnce();
        expect(submitted).toHaveBeenCalledOnce();

        expect(component.activeRenderer()).toBe(WtNumberControlComponent);
        const control = runInInjectionContext(childInjector, () => new WtNumberControlComponent());
        Object.assign(control, {
          fieldName: signal('amount'),
          field: signal(schema.fields['amount']),
        });
        expect(control.editor.text()).toBe('-');
        control.editor.input('12.00');
        expect(control.editor.text()).toBe('12.00');
        expect(formService.status()).toBe('VALID');
        await form.onSubmit();
        expect(submitted).toHaveBeenLastCalledWith({ amount: '12' });
        const statuses: string[] = [];
        form.statusChange.subscribe((status) => statuses.push(status));
        formService.setFieldValue('amount', '1e');
        expect(formService.status()).toBe('INVALID');
        formService.setFieldValue('amount', '12');
        await Promise.resolve();
        expect(statuses).toEqual(['INVALID', 'VALID']);
        expect(changed).not.toHaveBeenCalled();
        formService.setFieldValue('amount', '');
        expect(engineService.getValue('amount')).toBeNull();
        expect(formService.status()).toBe('VALID');
      } finally {
        form.ngOnDestroy();
        harness.destroy();
      }
    },
  );

  it('shows the numeric draft message before required on the first invalid keystroke', () => {
    const amount: NgWtField = {
      type: WtFieldType.Number,
      value: null,
      validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
    };
    const harness = createFieldTestHarness({ version: '1', fields: { amount } }, 'amount');
    try {
      const control = runInInjectionContext(harness.childInjector, () => new WtNumberControlComponent());
      Object.assign(control, { fieldName: signal('amount'), field: signal(amount) });
      const event = new Event('input');
      Object.defineProperty(event, 'target', { value: { value: 'abc' } });
      control.onDraft(event);
      expect(harness.formService.getField('amount')?.().touched()).toBe(false);
      expect(harness.formService.hasError('amount')).toBe(true);
      expect(harness.component.getErrorMessage()).toBe(InvalidNumericDraftMessage);
    } finally {
      harness.destroy();
    }
  });

  it('blocks eventless submit and restores a same-value decimal edit after import', async () => {
    const schema: NgWtSchema = {
      version: '1',
      fields: {
        amount: { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: '1' },
      },
    };
    const harness = createFieldTestHarness(schema, 'amount');
    const { childInjector, engineService, formService } = harness;
    const form = runInInjectionContext(childInjector, () => new WtFormComponent());
    const control = runInInjectionContext(childInjector, () => new WtNumberControlComponent());
    Object.assign(form, {
      schema: signal(schema),
      readonly: signal(false),
      disabled: signal(false),
    });
    Object.assign(control, { fieldName: signal('amount'), field: signal(schema.fields['amount']) });
    form.ngOnInit();
    const submitted = vi.fn();
    const invalid = vi.fn();
    form.submitted.subscribe(submitted);
    form.invalidSubmit.subscribe(invalid);
    control.onDraft({ target: { value: '-' } } as unknown as Event);
    expect(formService.status()).toBe('INVALID');
    await form.onSubmit();
    expect(invalid).toHaveBeenCalledOnce();
    expect(submitted).not.toHaveBeenCalled();
    const engine = engineService.getEngine();
    if (!engine) throw new Error('Expected a compiled engine');
    engine.importState(engine.exportState());
    expect(control.editor.text()).toBe('1');
    expect(formService.status()).toBe('VALID');
    await form.onSubmit();
    expect(submitted).toHaveBeenCalledOnce();
    form.ngOnDestroy();
    harness.destroy();
  });

  it('updates scoped readiness when a draft is rejected and on engine teardown', () => {
    const harness = createFieldTestHarness(
      {
        version: '1',
        fields: { amount: { type: WtFieldType.Number, value: 1 } },
      },
      'amount',
    );
    const status = harness.engineService.selectValidationStatus(['amount']);
    expect(status()?.ready).toBe(true);
    harness.engineService.setDraft('amount', { text: '1e', message: 'Invalid draft' });
    expect(status()?.issues).toMatchObject([{ kind: 'invalid', path: 'amount' }]);
    harness.engineService.setDraft('amount', undefined);
    expect(status()?.ready).toBe(true);
    harness.destroy();
    expect(status()).toBeNull();
  });

  it('marks checkboxes required only for requiredTrue and ignores inherited schema members', () => {
    const harness = createFieldTestHarness(
      {
        version: '1',
        fields: {
          consent: {
            type: WtFieldType.Checkbox,
            value: false,
            validations: [{ rule: ValidationRuleName.Required, message: 'Provide consent' }],
          },
        },
      },
      'consent',
    );
    try {
      const { component, engineService } = harness;
      expect(component.isRequired()).toBe(false);
      expect(component.fieldTree()?.().required()).toBe(false);
      engineService.dispatch({
        type: CommandType.PatchMetadata,
        path: 'consent',
        payload: {
          validations: [{ rule: ValidationRuleName.RequiredTrue, message: 'Accept' }],
        },
      });
      expect(component.isRequired()).toBe(true);
      expect(component.fieldTree()?.().required()).toBe(true);
      const inherited = {
        validations: [{ rule: ValidationRuleName.RequiredTrue, message: 'Inherited' }],
      };
      vi.spyOn(engineService, 'getCachedSchema').mockReturnValue(Object.create({ unknown: inherited }));
      harness.fieldSignal.set(undefined);
      harness.fieldNameSignal.set('unknown');
      expect(component.isRequired()).toBe(false);
    } finally {
      harness.destroy();
    }
  });
});
