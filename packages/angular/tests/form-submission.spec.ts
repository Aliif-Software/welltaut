import '@angular/compiler';
import { DestroyRef, runInInjectionContext, signal } from '@angular/core';
import { CommandType, InvalidNumericDraftMessage, ValidationRuleName, type ValidationSummary } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFormComponent } from '../src/components';
import { WtFieldType } from '../src/constants';
import { WtEngineService, type WtFormModel } from '../src/runtime';
import { type NgWtSchema } from '../src/schema-transform';
import { WtFormService } from '../src/services/wt-form.service';
import { bindInput } from './helpers/bind-input';
import { createChildInjector, createFormScope } from './helpers/form-scope';

describe('form submission', () => {
  it('guards WtFormComponent.onSubmit against recompile, disabled, and readonly after await', async () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: { name: { type: WtFieldType.Text, value: 'Ada' } },
    };
    const disabledSig = signal(false);
    const readonlySig = signal(false);
    const formComp = runInInjectionContext(scope.injector, () => new WtFormComponent());
    bindInput(formComp, 'schema', signal(schema));
    bindInput(formComp, 'disabled', disabledSig);
    bindInput(formComp, 'readonly', readonlySig);
    formComp.ngOnInit();

    const emitted: unknown[] = [];
    formComp.submitted.subscribe((v) => emitted.push(v));

    let finishValidation: (() => void) | undefined;
    scope.engineService.getValidation()?.setAsyncValidationSource({
      waitForPending: () =>
        new Promise((resolve) => {
          finishValidation = () => resolve([]);
        }),
      getResolvedResults: () => [],
    });

    const event = { preventDefault: vi.fn() } as unknown as Event;

    // Case 1: becomes disabled while awaiting summary
    const p1 = formComp.onSubmit(event);
    disabledSig.set(true);
    finishValidation?.();
    await p1;
    expect(emitted).toHaveLength(0);

    // Case 2: becomes readonly while awaiting summary
    disabledSig.set(false);
    const p2 = formComp.onSubmit(event);
    readonlySig.set(true);
    finishValidation?.();
    await p2;
    expect(emitted).toHaveLength(0);

    // Case 3: engine recompiles while awaiting summary
    readonlySig.set(false);
    const p3 = formComp.onSubmit(event);
    scope.engineService.compile({
      version: '2.0',
      fields: { name: { type: WtFieldType.Text, value: 'Grace' } },
    });
    finishValidation?.();
    await p3;
    expect(emitted).toHaveLength(0);
  });

  it.each([false, true])('rejects a draft entered during submit (pending validator: %s)', async (pending) => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1',
      fields: { amount: { type: WtFieldType.Number, value: 10 } },
    };
    const form = runInInjectionContext(scope.injector, () => new WtFormComponent());
    bindInput(form, 'schema', signal(schema));
    form.ngOnInit();
    const onValid = vi.fn();
    const onInvalid = vi.fn();
    form.submitted.subscribe(onValid);
    form.invalidSubmit.subscribe(onInvalid);

    let finishCheck = () => {};
    const check = new Promise<readonly []>((resolve) => {
      finishCheck = () => resolve([]);
    });
    if (pending) {
      scope.engineService.getValidation()?.setAsyncValidationSource({
        waitForPending: () => check,
        getResolvedResults: () => [],
      });
    }
    const submit = form.onSubmit();
    scope.engineService.setDraft('amount', { text: '1e-', message: InvalidNumericDraftMessage });
    expect(onValid).not.toHaveBeenCalled();
    expect(onInvalid).not.toHaveBeenCalled();
    finishCheck();
    await submit;

    expect(onValid).not.toHaveBeenCalled();
    expect(onInvalid).toHaveBeenCalledWith(
      expect.objectContaining({
        ready: false,
        errorsByPath: { amount: [InvalidNumericDraftMessage] },
      }),
    );
    form.ngOnDestroy();
    scope.destroy();
  });

  it('allows submitting valid boolean radio requiredTrue and respects programmatic setReadonly/setDisabled', async () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        accepted: {
          type: WtFieldType.Radio,
          value: true,
          ui: {
            options: [
              { label: 'Yes', value: true },
              { label: 'No', value: false },
            ],
          },
          validations: [{ rule: ValidationRuleName.RequiredTrue, message: 'Must accept' }],
        },
      },
    };
    const childInjector = createChildInjector(scope.injector, [
      { provide: WtEngineService, useValue: scope.engineService },
      { provide: WtFormService, useValue: scope.formService },
      { provide: DestroyRef, useValue: scope.destroyRef },
    ]);
    const formComp = runInInjectionContext(childInjector, () => new WtFormComponent());
    bindInput(formComp, 'schema', signal(schema));
    bindInput(formComp, 'readonly', signal(false));
    bindInput(formComp, 'disabled', signal(false));
    formComp.ngOnInit();

    expect(scope.formService.valid()).toBe(true);
    const submitted: WtFormModel[] = [];
    const invalid: ValidationSummary[] = [];
    formComp.submitted.subscribe((m) => submitted.push(m));
    formComp.invalidSubmit.subscribe((s) => invalid.push(s));

    await formComp.onSubmit();
    expect(submitted).toHaveLength(1);
    expect(invalid).toHaveLength(0);

    scope.formService.setReadonly(true);
    await formComp.onSubmit();
    expect(submitted).toHaveLength(1);

    scope.formService.setReadonly(false);
    scope.formService.setDisabled(true);
    expect(scope.formService.status()).toBe('DISABLED');
    expect(scope.formService.invalid()).toBe(false);
    await formComp.onSubmit();
    expect(submitted).toHaveLength(1);

    formComp.ngOnDestroy();
    scope.destroy();
  });

  it('releases the submit lock after recompile and ignores the stale submit completion', async () => {
    const scope = createFormScope();
    const disabledSig = signal(false);
    const formComp = runInInjectionContext(scope.injector, () => new WtFormComponent());
    bindInput(formComp, 'schema', signal({ version: '1', fields: { name: { type: WtFieldType.Text, value: 'Ada' } } }));
    bindInput(formComp, 'disabled', disabledSig);
    bindInput(formComp, 'readonly', signal(false));
    formComp.ngOnInit();

    const emitted: unknown[] = [];
    formComp.submitted.subscribe((v) => emitted.push(v));

    let finishFirst = () => {};
    let finishSecond = () => {};
    const first = new Promise<readonly []>((resolve) => {
      finishFirst = () => resolve([]);
    });
    const second = new Promise<readonly []>((resolve) => {
      finishSecond = () => resolve([]);
    });
    let call = 0;
    scope.engineService.getValidation()?.setAsyncValidationSource({
      waitForPending: () => (++call === 1 ? first : second),
      getResolvedResults: () => [],
    });

    const p1 = formComp.onSubmit();
    scope.engineService.compile({
      version: '2',
      fields: { name: { type: WtFieldType.Text, value: 'Grace' } },
    });
    const p2 = formComp.onSubmit();
    finishFirst();
    await p1;
    // Duplicate submit on generation 2 must still be locked until second resolves
    const p3 = formComp.onSubmit();
    finishSecond();
    await Promise.all([p2, p3]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual({ name: 'Grace' });

    formComp.formServiceRef.bindHostInputs({ disabled: disabledSig });
    const revalidateSpy = vi.spyOn(formComp.formServiceRef, 'revalidateDisabled');
    disabledSig.set(true);
    formComp.ngOnChanges();
    expect(revalidateSpy).toHaveBeenCalledOnce();
    expect(formComp.formServiceRef.isDisabled()).toBe(true);

    formComp.ngOnDestroy();
    scope.destroy();
  });

  it('keeps submit alive across identical PatchMetadata and cancels on disabled/readonly toggle', async () => {
    const scope = createFormScope();
    const disabledSig = signal(false);
    const readonlySig = signal(false);
    const formComp = runInInjectionContext(scope.injector, () => new WtFormComponent());
    bindInput(formComp, 'schema', signal({ version: '1', fields: { name: { type: WtFieldType.Text, value: 'Ada' } } }));
    bindInput(formComp, 'disabled', disabledSig);
    bindInput(formComp, 'readonly', readonlySig);
    formComp.formServiceRef.bindHostInputs({ disabled: disabledSig, readonly: readonlySig });
    formComp.ngOnInit();

    const emitted: unknown[] = [];
    formComp.submitted.subscribe((v) => emitted.push(v));

    let finish = () => {};
    let current = new Promise<readonly []>((resolve) => {
      finish = () => resolve([]);
    });
    scope.engineService.getValidation()?.setAsyncValidationSource({
      waitForPending: () => current,
      getResolvedResults: () => [],
    });

    const p1 = formComp.onSubmit();
    scope.engineService.getEngine()?.dispatch({
      type: CommandType.PatchMetadata,
      path: 'name',
      payload: { value: 'Ada' },
    });
    finish();
    await p1;
    expect(emitted).toHaveLength(1);

    current = new Promise<readonly []>((resolve) => {
      finish = () => resolve([]);
    });
    const p2 = formComp.onSubmit();
    disabledSig.set(true);
    formComp.ngOnChanges();
    disabledSig.set(false);
    formComp.ngOnChanges();
    finish();
    await p2;
    expect(emitted).toHaveLength(1);

    formComp.ngOnDestroy();
    scope.destroy();
  });
});
