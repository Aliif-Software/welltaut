import '@angular/compiler';
import { DestroyRef, Injectable, runInInjectionContext, signal } from '@angular/core';
import {
  AsyncValidationService,
  CommandType,
  EngineHistory,
  HiddenValueBehavior,
  ValidationRuleName,
  type ValidationSummary,
} from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtCheckboxControlComponent, WtRadioControlComponent, WtSelectControlComponent } from '../../src/components';
import { WtFieldShellComponent } from '../../src/components/wt-field-shell.component';
import { WtFieldComponent } from '../../src/components/wt-field.component';
import { WtFormComponent } from '../../src/components/wt-form.component';
import { WtFieldType } from '../../src/constants';
import { NgWtField, NgWtSchema } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFormService } from '../../src/services/wt-form.service';
import { WT_TEXT_RESOLVER, WtTextResolver, provideWtTextResolver } from '../../src/services/wt-text-resolver';
import { createChildInjector, createFormScope } from '../helpers/form-scope';
import { createFieldTestHarness, sampleSchema } from './field-harness';

describe('WtFieldComponent', () => {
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
      expect(formService.getErrors('customerName').map((error) => error.message)).toEqual(['Too short']);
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
      status(next, form.formServiceRef.value()['customerName'], form.engine.getValue('customerName')),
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

    const checkboxComp = runInInjectionContext(childInjector, () => new WtCheckboxControlComponent());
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
