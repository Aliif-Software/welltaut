import '@angular/compiler';
import {
  DestroyRef,
  Injectable,
  StaticProvider,
  WritableSignal,
  runInInjectionContext,
  signal,
} from '@angular/core';
import {
  AsyncValidationService,
  CommandType,
  EngineHistory,
  HiddenValueBehavior,
  InvalidNumericDraftMessage,
  PrecisionMode,
  ValidationRuleName,
  type ValidationSummary,
} from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import {
  WtCheckboxControlComponent,
  WtComputedControlComponent,
  WtNumberControlComponent,
  WtRadioControlComponent,
  WtSelectControlComponent,
  WtTextControlComponent,
} from '../../src/components';
import { WtFieldShellComponent } from '../../src/components/wt-field-shell.component';
import { WtFieldComponent } from '../../src/components/wt-field.component';
import { WtFormComponent } from '../../src/components/wt-form.component';
import { WtNodeComponent } from '../../src/components/wt-node.component';
import { WtFieldType } from '../../src/constants';
import { NgWtField, NgWtSchema } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFieldRegistryService } from '../../src/services/wt-field-registry.service';
import { WtFormService } from '../../src/services/wt-form.service';
import {
  WT_TEXT_RESOLVER,
  WtTextResolver,
  provideWtTextResolver,
} from '../../src/services/wt-text-resolver';
import { createChildInjector, createFormScope } from '../helpers/form-scope';

function createFieldTestHarness(schema: NgWtSchema, initialFieldName: string) {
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
  const fieldSignal: WritableSignal<NgWtField | undefined> = signal(
    schema.fields[initialFieldName],
  );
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

describe('WtFieldComponent', () => {
  const sampleSchema = {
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
    const label = vi.fn((path: string, field: NgWtField) =>
      localize() ? `${path} (${field.type})` : undefined,
    );
    const scope = createFormScope([{ provide: WT_TEXT_RESOLVER, useValue: { label } }]);
    const injector = createChildInjector(scope.injector, [
      { provide: WtFormService, useValue: scope.formService },
    ]);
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
      const control = runInInjectionContext(
        harness.childInjector,
        () => new WtNumberControlComponent(),
      );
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
      vi.spyOn(engineService, 'getCachedSchema').mockReturnValue(
        Object.create({ unknown: inherited }),
      );
      harness.fieldSignal.set(undefined);
      harness.fieldNameSignal.set('unknown');
      expect(component.isRequired()).toBe(false);
    } finally {
      harness.destroy();
    }
  });

  it('reads required state and errors from live rules through patch, undo and redo', () => {
    const harness = createFieldTestHarness(sampleSchema, 'customerName');
    const { engineService, formService, component } = harness;
    const engine = engineService.getEngine();
    if (!engine) throw new Error('Missing compiled engine');
    const history = new EngineHistory(engine);
    history.attach();
    try {
      expect(component.isRequired()).toBe(true);
      expect(component.fieldTree()?.().required()).toBe(true);
      expect(formService.valid()).toBe(true);
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'customerName',
        payload: { validations: [{ rule: 'LEN(value) > 5', message: 'Too short' }] },
      });
      expect(engineService.getValidation()?.getValidationStatus().ready).toBe(false);
      expect(formService.valid()).toBe(false);
      expect(formService.getErrors('customerName').map((error) => error.message)).toEqual([
        'Too short',
      ]);
      expect(component.isRequired()).toBe(false);
      expect(component.fieldTree()?.().required()).toBe(false);
      history.undo();
      expect(component.isRequired()).toBe(true);
      expect(formService.valid()).toBe(true);
      history.redo();
      expect(formService.valid()).toBe(false);
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'customerName',
        payload: { validations: undefined },
      });
      expect(component.isRequired()).toBe(false);
      expect(formService.valid()).toBe(true);
    } finally {
      history.detach();
      harness.destroy();
    }
  });

  it('reads the replacement host inputs when a form remounts on the same injector', async () => {
    const scope = createFormScope();
    const mount = () => {
      const form = runInInjectionContext(scope.injector, () => new WtFormComponent());
      Object.assign(form, { schema: signal(sampleSchema) });
      form.ngOnInit();
      return form;
    };
    const first = mount();
    const service = first.formServiceRef;
    const disabled = signal(true);
    const readonly = signal(true);
    service.bindHostInputs({ disabled, readonly });
    expect(service.status()).toBe('DISABLED');
    expect(service.getField('customerName')?.().readonly()).toBe(true);
    first.ngOnDestroy();
    const next = mount();
    try {
      expect(next.formServiceRef).toBe(service);
      expect(service.status()).toBe('VALID');
      expect(service.getField('customerName')?.().disabled()).toBe(false);
      expect(service.getField('customerName')?.().readonly()).toBe(false);
      const submitted = vi.fn();
      next.submitted.subscribe(submitted);
      await next.onSubmit();
      expect(submitted).toHaveBeenCalledOnce();
    } finally {
      next.ngOnDestroy();
      scope.destroy();
    }
  });

  it('publishes status with the committed model and a single value per direct compile', () => {
    const scope = createFormScope();
    const form = runInInjectionContext(scope.injector, () => new WtFormComponent());
    const schema = (value: string): NgWtSchema => ({
      version: '1',
      fields: {
        code: {
          type: WtFieldType.Text,
          value,
          validations: [{ rule: ValidationRuleName.Required, message: 'Missing' }],
        },
      },
    });
    Object.assign(form, { schema: signal(schema('')) });
    const status = vi.fn();
    const values = vi.fn();
    form.statusChange.subscribe((next) =>
      status(next, form.formServiceRef.value()['code'], form.engine.getValue('code')),
    );
    form.valueChange.subscribe(values);
    try {
      form.ngOnInit();
      form.formServiceRef.setFieldValue('code', 'A');
      expect(status).toHaveBeenLastCalledWith('VALID', 'A', 'A');
      form.engine.setValue('code', '');
      expect(status).toHaveBeenLastCalledWith('INVALID', '', '');
      values.mockClear();
      form.engine.compile(schema('B'));
      expect(values).toHaveBeenCalledExactlyOnceWith({ code: 'B' });
      expect(status).toHaveBeenLastCalledWith('VALID', 'B', 'B');
      values.mockClear();
      form.engine.compile(schema(''), { engineOptions: { logger: {} } });
      expect(values).toHaveBeenCalledExactlyOnceWith({ code: '' });
      expect(status).toHaveBeenLastCalledWith('INVALID', '', '');
    } finally {
      form.ngOnDestroy();
      scope.destroy();
    }
  });

  it('publishes the new model when a compile cancels a pending check', async () => {
    const scope = createFormScope();
    const form = runInInjectionContext(scope.injector, () => new WtFormComponent());
    Object.assign(form, { schema: signal(sampleSchema) });
    const status = vi.fn();
    form.statusChange.subscribe((next) =>
      status(
        next,
        form.formServiceRef.value()['customerName'],
        form.engine.getValue('customerName'),
      ),
    );
    try {
      form.ngOnInit();
      const validation = form.engine.getValidation();
      if (validation === null) throw new Error('Expected validation');
      const checks = new AsyncValidationService(validation, { debounceMs: 0 });
      checks.registerAsyncValidator('customerName', async ({ path }) => ({ path, valid: true }));
      const check = checks.validateAsync('customerName', 'Acme');
      expect(status).toHaveBeenLastCalledWith('PENDING', 'Acme', 'Acme');
      form.engine.compile({
        version: '2',
        fields: { customerName: { type: WtFieldType.Text, value: 'New' } },
      });
      await check;
      expect(status).toHaveBeenLastCalledWith('VALID', 'New', 'New');
      expect(status).toHaveBeenCalledTimes(2);
    } finally {
      form.ngOnDestroy();
      scope.destroy();
    }
  });

  it('emits pending, settled and disabled states once across engine replacements', async () => {
    const scope = createFormScope();
    const component = runInInjectionContext(scope.injector, () => new WtFormComponent());
    const schema: NgWtSchema = {
      version: '1',
      fields: { code: { type: WtFieldType.Text, value: 'A' } },
    };
    Object.assign(component, { schema: signal(schema) });
    const statuses: string[] = [];
    const values = vi.fn();
    component.statusChange.subscribe((status) => statuses.push(status));
    component.valueChange.subscribe(values);
    try {
      component.ngOnInit();
      const form = component.formServiceRef;
      const validation = component.engine.getValidation();
      if (!validation) throw new Error('Expected validation');
      const checks = new AsyncValidationService(validation, { debounceMs: 0 });
      checks.registerAsyncValidator('code', async () => ({ path: 'code', valid: true }));
      const result = checks.validateAsync('code', 'A');
      expect(statuses).toEqual(['PENDING']);
      await result;
      form.setDisabled(true);
      form.setDisabled(true);
      form.setDisabled(false);
      expect(statuses).toEqual(['PENDING', 'VALID', 'DISABLED', 'VALID']);
      expect(values).not.toHaveBeenCalled();

      component.engine.compile(schema, { engineOptions: { logger: {} } });
      const next = component.engine.getValidation();
      if (!next || next === validation) throw new Error('Expected replacement validation');
      const nextChecks = new AsyncValidationService(next, { debounceMs: 0 });
      nextChecks.registerAsyncValidator('code', async () => ({
        path: 'code',
        valid: false,
        message: 'Rejected',
      }));
      await nextChecks.validateAsync('code', 'A');
      expect(statuses).toEqual(['PENDING', 'VALID', 'DISABLED', 'VALID', 'PENDING', 'INVALID']);
      component.ngOnDestroy();
      form.setDisabled(true);
      form.setDisabled(false);
      await nextChecks.validateAsync('code', 'A');
      expect(statuses).toHaveLength(6);
    } finally {
      component.ngOnDestroy();
      scope.destroy();
    }
  });

  it('should gate WtFormComponent.onSubmit() on ValidationSummary.ready and emit valueChange and statusChange', async () => {
    const scope = createFormScope();
    const formComp = runInInjectionContext(scope.injector, () => new WtFormComponent());
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        name: {
          type: WtFieldType.Text,
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Name is required' }],
        },
        divisor: {
          type: WtFieldType.Number,
          value: 2,
        },
        ratio: {
          type: WtFieldType.Computed,
          rule: '10 / divisor',
        },
      },
    };
    Object.assign(formComp, {
      schema: signal(schema),
      disabled: signal(false),
      readonly: signal(false),
    });

    const submittedValues: unknown[] = [];
    const invalidSummaries: ValidationSummary[] = [];
    const valueEvents: unknown[] = [];
    const statusEvents: string[] = [];
    formComp.submitted.subscribe((value) => submittedValues.push(value));
    formComp.invalidSubmit.subscribe((summary) => invalidSummaries.push(summary));
    formComp.valueChange.subscribe((value) => valueEvents.push(value));
    formComp.statusChange.subscribe((status) => statusEvents.push(status));

    try {
      formComp.ngOnChanges();

      // Invalid required field blocks submitted and emits invalidSubmit
      await formComp.onSubmit();
      expect(submittedValues).toHaveLength(0);
      expect(invalidSummaries).toHaveLength(1);
      expect(invalidSummaries[0]?.valid).toBe(false);
      expect(invalidSummaries[0]?.ready).toBe(false);

      // Satisfying required field emits valueChange and statusChange
      scope.engineService.setValue('name', 'Ada');
      expect(valueEvents.length).toBeGreaterThan(0);
      expect(statusEvents).toContain('VALID');

      // Active blackboard evaluation error (10 / 0) still blocks submitted even when rules are valid
      scope.engineService.setValue('divisor', 0);
      await formComp.onSubmit();
      expect(submittedValues).toHaveLength(0);
      expect(invalidSummaries).toHaveLength(2);
      expect(invalidSummaries[1]?.valid).toBe(true);
      expect(invalidSummaries[1]?.ready).toBe(false);
      expect(invalidSummaries[1]?.evaluationErrors['ratio']).toBeDefined();

      // Restoring valid computation allows submitted emission
      scope.engineService.setValue('divisor', 5);
      await formComp.onSubmit();
      expect(submittedValues).toHaveLength(1);
      expect(submittedValues[0]).toMatchObject({ name: 'Ada', divisor: 5 });
      expect(scope.engineService.getValue('ratio')).toBe(2);

      // Prototype keys return undefined via shared resolveAuthoringUiField
      expect(scope.formService.resolveField('toString')).toBeUndefined();
      expect(scope.formService.resolveField('__proto__')).toBeUndefined();
    } finally {
      formComp.ngOnDestroy();
      scope.destroy();
    }
  });

  it('should emit post-sync valueChange after onHide reset during Signal Form edits', () => {
    const scope = createFormScope();
    const childInjector = createChildInjector(scope.injector, [
      { provide: WtEngineService, useValue: scope.engineService },
      { provide: WtFormService, useValue: scope.formService },
      { provide: DestroyRef, useValue: scope.destroyRef },
    ]);
    const formComp = runInInjectionContext(childInjector, () => new WtFormComponent());
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        showSecret: { type: WtFieldType.Checkbox, value: true },
        secret: {
          type: WtFieldType.Text,
          value: 'top-secret',
          visibility: {
            rule: 'showSecret == true',
            onHide: HiddenValueBehavior.Reset,
          },
        },
      },
    };
    Object.assign(formComp, {
      schema: signal(schema),
      disabled: signal(false),
      readonly: signal(false),
    });

    const emittedValues: Array<Record<string, unknown>> = [];
    formComp.valueChange.subscribe((value) => emittedValues.push({ ...value }));

    try {
      formComp.ngOnChanges();
      const showSecretField = scope.formService.getField('showSecret');
      expect(showSecretField).toBeDefined();
      showSecretField?.().value.set(false);

      expect(emittedValues).toHaveLength(1);
      expect(emittedValues[0]?.['showSecret']).toBe(false);
      expect(emittedValues[0]?.['secret']).toBe('');
      expect(scope.engineService.getValue('secret')).toBeNull();
    } finally {
      formComp.ngOnDestroy();
      scope.destroy();
    }
  });

  it('should not emit submitted or invalidSubmit when WtFormComponent is destroyed during async onSubmit()', async () => {
    const scope = createFormScope();
    const formComp = runInInjectionContext(scope.injector, () => new WtFormComponent());
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        username: { type: WtFieldType.Text, value: 'ada' },
      },
    };
    Object.assign(formComp, {
      schema: signal(schema),
      disabled: signal(false),
      readonly: signal(false),
    });

    const submittedValues: unknown[] = [];
    const invalidSummaries: ValidationSummary[] = [];
    formComp.submitted.subscribe((value) => submittedValues.push(value));
    formComp.invalidSubmit.subscribe((summary) => invalidSummaries.push(summary));

    const deferred: {
      resolve: ((value: { path: string; valid: boolean }) => void) | undefined;
    } = { resolve: undefined };
    const asyncPromise = new Promise<{ path: string; valid: boolean }>((resolve) => {
      deferred.resolve = resolve;
    });
    let asyncService: AsyncValidationService | null = null;
    try {
      formComp.ngOnChanges();
      const validation = scope.engineService.getValidation();
      expect(validation).not.toBeNull();
      if (!validation) return;

      asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
      asyncService.registerAsyncValidator('username', () => asyncPromise);
      void asyncService.validateAsync('username', 'ada');

      const pendingSubmit = formComp.onSubmit();
      formComp.ngOnDestroy();
      deferred.resolve?.({ path: 'username', valid: true });
      await pendingSubmit;

      expect(submittedValues).toHaveLength(0);
      expect(invalidSummaries).toHaveLength(0);
    } finally {
      asyncService?.destroy();
      formComp.ngOnDestroy();
      scope.destroy();
    }
  });

  it('should treat trimmed required and requiredTrue rules as required on WtFieldComponent', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        paddedReq: {
          type: WtFieldType.Text,
          value: '',
          validations: [{ rule: `  ${ValidationRuleName.Required}  `, message: 'Required' }],
        },
        consent: {
          type: WtFieldType.Checkbox,
          value: false,
          validations: [{ rule: ` ${ValidationRuleName.RequiredTrue} `, message: 'Must agree' }],
        },
      },
    };
    scope.formService.createForm(schema);
    const childInjector = createChildInjector(scope.injector, [
      { provide: WtEngineService, useValue: scope.engineService },
      { provide: WtFormService, useValue: scope.formService },
      { provide: DestroyRef, useValue: scope.destroyRef },
    ]);

    const paddedComp = runInInjectionContext(childInjector, () => new WtFieldComponent());
    Object.assign(paddedComp, { fieldName: signal('paddedReq') });
    expect(paddedComp.isRequired()).toBe(true);

    const consentComp = runInInjectionContext(childInjector, () => new WtFieldComponent());
    Object.assign(consentComp, { fieldName: signal('consent') });
    expect(consentComp.isRequired()).toBe(true);

    scope.destroy();
  });

  it('should reactively resolve labels, hints, errors, and option labels via signal-backed WT_TEXT_RESOLVER', () => {
    @Injectable()
    class TestI18nResolver implements WtTextResolver {
      readonly locale = signal<'en' | 'ar'>('en');

      label(path: string, field: NgWtField): string | undefined {
        if (this.locale() === 'ar' && path === 'madhhab') return 'المذهب';
        if (this.locale() === 'ar' && path === 'agreed') return 'موافق';
        return field.ui?.label;
      }

      hint(path: string, field: NgWtField): string | undefined {
        if (this.locale() === 'ar' && path === 'madhhab') return 'اختر المذهب';
        return field.ui?.hint;
      }

      error(messageOrCode: string): string | undefined {
        if (this.locale() === 'ar' && messageOrCode === 'err.required') return 'مطلوب';
        return messageOrCode;
      }

      option(value: string | number | boolean, fallbackLabel: string): string | undefined {
        if (this.locale() === 'ar' && value === 'hanafi') return 'حنفي';
        return fallbackLabel;
      }
    }

    const i18nSchema = {
      version: '1.0',
      fields: {
        madhhab: {
          type: WtFieldType.Select,
          value: '',
          validations: [{ rule: 'required', message: 'err.required' }],
          ui: {
            label: 'School',
            hint: 'Choose a school',
            options: [{ label: 'Hanafi', value: 'hanafi' }],
          },
        },
        agreed: {
          type: WtFieldType.Checkbox,
          value: false,
          ui: { label: 'Agreed' },
        },
      },
    } satisfies NgWtSchema;

    const i18n = new TestI18nResolver();
    expect(provideWtTextResolver(TestI18nResolver)).toEqual({
      provide: WT_TEXT_RESOLVER,
      useExisting: TestI18nResolver,
    });
    expect(provideWtTextResolver(i18n)).toEqual({
      provide: WT_TEXT_RESOLVER,
      useValue: i18n,
    });

    const scope = createFormScope([]);
    const childInjector = createChildInjector(scope.injector, [
      { provide: WtEngineService, useValue: scope.engineService },
      { provide: WtFormService, useValue: scope.formService },
      { provide: DestroyRef, useValue: scope.destroyRef },
      { provide: WT_TEXT_RESOLVER, useValue: i18n },
    ]);

    scope.formService.createForm(i18nSchema);

    const fieldComp = runInInjectionContext(childInjector, () => new WtFieldComponent());
    Object.assign(fieldComp, {
      fieldName: signal('madhhab'),
      field: signal(i18nSchema.fields['madhhab']),
      hideLabel: signal(false),
    });

    const shellComp = runInInjectionContext(childInjector, () => new WtFieldShellComponent());
    Object.assign(shellComp, {
      fieldName: signal('madhhab'),
      field: signal(i18nSchema.fields['madhhab']),
      inputId: signal('id-madhhab'),
      errorId: signal('id-madhhab-err'),
      hintId: signal('id-madhhab-hint'),
      hideLabel: signal(false),
      isRequired: signal(true),
      hasError: signal(false),
      errorMessage: signal(''),
      level: signal(0),
    });

    const selectComp = runInInjectionContext(childInjector, () => new WtSelectControlComponent());
    Object.assign(selectComp, {
      fieldName: signal('madhhab'),
      field: signal(i18nSchema.fields['madhhab']),
    });

    const radioComp = runInInjectionContext(childInjector, () => new WtRadioControlComponent());
    Object.assign(radioComp, {
      fieldName: signal('madhhab'),
      field: signal(i18nSchema.fields['madhhab']),
    });

    const checkboxComp = runInInjectionContext(
      childInjector,
      () => new WtCheckboxControlComponent(),
    );
    Object.assign(checkboxComp, {
      fieldName: signal('agreed'),
      field: signal(i18nSchema.fields['agreed']),
    });

    const signalField = scope.requireField('madhhab');
    signalField().markAsTouched();

    expect(shellComp.resolvedLabel()).toBe('School');
    expect(shellComp.resolvedHint()).toBe('Choose a school');
    expect(fieldComp.getErrorMessage()).toBe('err.required');
    expect(selectComp.resolvedOptions()).toEqual([{ value: 'hanafi', label: 'Hanafi' }]);
    expect(radioComp.resolvedOptions()).toEqual([{ value: 'hanafi', label: 'Hanafi' }]);
    expect(checkboxComp.resolvedLabel()).toBe('Agreed');

    // Switching the locale signal updates every resolved text reactively
    i18n.locale.set('ar');
    expect(shellComp.resolvedLabel()).toBe('المذهب');
    expect(shellComp.resolvedHint()).toBe('اختر المذهب');
    expect(fieldComp.getErrorMessage()).toBe('مطلوب');
    expect(selectComp.resolvedOptions()).toEqual([{ value: 'hanafi', label: 'حنفي' }]);
    expect(radioComp.resolvedOptions()).toEqual([{ value: 'hanafi', label: 'حنفي' }]);
    expect(checkboxComp.resolvedLabel()).toBe('موافق');

    scope.destroy();
  });
});
