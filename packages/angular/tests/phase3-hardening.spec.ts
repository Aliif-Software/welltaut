import '@angular/compiler';
import {
  DestroyRef,
  StaticProvider,
  WritableSignal,
  runInInjectionContext,
  signal,
} from '@angular/core';
import {
  ArityKind,
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  FunctionName,
  FunctionRegistry,
  InMemoryBlackboard,
  InvalidNumericDraftMessage,
  PrecisionMode,
  ValidationRuleName,
  WtProtocolError,
  type ValidationSummary,
  type WtPlugin,
  type WtPluginFactory,
} from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import {
  WtCollectionComponent,
  WtFieldComponent,
  WtFieldShellComponent,
  WtFormComponent,
  WtNodeComponent,
  WtRadioControlComponent,
  WtSelectControlComponent,
} from '../src/components';
import { WtFieldType } from '../src/constants';
import {
  WtEngineService,
  type WtFormModel,
  type WtFormStatus,
  type WtFormValue,
  type WtSignalField,
  type WtSignalForm,
} from '../src/runtime';
import type { NgWtField, NgWtSchema } from '../src/schema-transform';
import { WtFieldRegistryService } from '../src/services/wt-field-registry.service';
import { encodeOptionDomValue, toNumberOrNull } from '../src/services/wt-form-model';
import { WtFormService } from '../src/services/wt-form.service';
import { WtHistoryService } from '../src/services/wt-history.service';
import { createChildInjector, createFormScope } from './helpers/form-scope';

function bindInput<T extends object, K extends keyof T>(
  component: T,
  key: K,
  value: WritableSignal<unknown>,
): void {
  Object.defineProperty(component, key, {
    configurable: true,
    value,
  });
}

describe('Phase 3 hardening (@welltaut/angular)', () => {
  it('keeps cleared inputs empty through import and history until the user reenters a default', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    const history = new WtHistoryService(engineService);
    try {
      formService.createForm({
        version: '1',
        fields: {
          code: { type: WtFieldType.Text, value: 'original' },
          price: { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: '7.25' },
        },
      });
      engineService.importState(
        { version: 1, schemaVersion: '1', values: {}, errors: {} },
        { applyDefaults: false },
      );
      expect(engineService.getValue('code')).toBeUndefined();
      expect(formService.value()).toEqual({ code: '', price: null });
      expect(history.undo()).toBe(true);
      expect(formService.value()).toEqual({ code: 'original', price: '7.25' });
      expect(history.redo()).toBe(true);
      expect(formService.value()).toEqual({ code: '', price: null });
      scope.requireField('code')().value.set('original');
      expect(engineService.getValue('code')).toBe('original');
      expect(engineService.getValue('price')).toBeUndefined();
    } finally {
      history.ngOnDestroy();
      scope.destroy();
    }
  });

  it('keeps editable controls in sync with metadata changes that preserve values', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    const history = new WtHistoryService(engineService);
    try {
      formService.createForm({
        version: '1',
        fields: { amount: { type: WtFieldType.Number, value: 5 } },
      });
      expect(formService.hasField('amount')).toBe(true);
      engineService.dispatch({
        type: CommandType.PatchMetadata,
        path: 'amount',
        payload: { rule: '2 + 3' },
      });
      expect(engineService.getValue('amount')).toBe(5);
      expect(formService.hasField('amount')).toBe(false);
      expect(formService.value()).not.toHaveProperty('amount');
      expect(history.undo()).toBe(true);
      expect(formService.hasField('amount')).toBe(true);
      expect(history.redo()).toBe(true);
      expect(formService.hasField('amount')).toBe(false);
      engineService.dispatch({
        type: CommandType.PatchMetadata,
        path: 'extra',
        payload: { precision: PrecisionMode.Decimal },
      });
      expect(formService.hasField('extra')).toBe(true);
      expect(history.undo()).toBe(true);
      expect(formService.hasField('extra')).toBe(false);
    } finally {
      history.ngOnDestroy();
      scope.destroy();
    }
  });

  it('publishes direct validator replacements to the Angular signal and observable before status', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      engineService.registerValidator('check', () => true);
      formService.createForm({
        version: '1',
        fields: {
          code: {
            type: WtFieldType.Text,
            value: 'a',
            validations: [{ rule: 'check', message: 'Invalid' }],
          },
        },
      });
      const validation = engineService.getValidation();
      if (!validation) throw new Error('Missing validation');
      const events: string[] = [];
      const subscription = engineService.validations$.subscribe((results) =>
        events.push(`results ${results[0]?.valid}`),
      );
      const stop = validation.subscribeToValidationStatus(() => {
        events.push(`status ${engineService.validations()[0]?.valid} ${formService.valid()}`);
      });
      expect(formService.valid()).toBe(true);
      events.length = 0;
      validation.registerValidator('check', () => false);
      validation.registerValidator('check', () => false);
      expect(events).toEqual(['results false', 'status false false']);
      stop();
      subscription.unsubscribe();
    } finally {
      scope.destroy();
    }
  });

  it('publishes post-compile validator changes immediately and skips equivalent replacements', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      engineService.registerValidator('allowed', () => true);
      formService.createForm({
        version: '1',
        fields: {
          code: {
            type: WtFieldType.Text,
            value: 'A',
            validations: [{ rule: 'allowed', message: 'Rejected' }],
          },
        },
      });
      const slice = engineService.selectFieldSlice('code');
      const listener = vi.fn();
      const subscription = engineService.validations$.subscribe(listener);
      const onResults = vi.fn();
      const unsubscribe = engineService.getValidation()?.subscribeToValidations(onResults);
      onResults.mockClear();
      expect(formService.valid()).toBe(true);
      expect(slice().isValid).toBe(true);
      listener.mockClear();
      engineService.registerValidator(' allowed ', () => false);
      expect(engineService.validations()).toMatchObject([{ path: 'code', valid: false }]);
      expect(listener).toHaveBeenCalledExactlyOnceWith(engineService.validations());
      expect(onResults).toHaveBeenCalledExactlyOnceWith(engineService.validations());
      expect(slice().isValid).toBe(false);
      expect(formService.valid()).toBe(false);
      engineService.registerValidator('allowed', () => false);
      expect(listener).toHaveBeenCalledTimes(1);
      engineService.registerValidator('allowed', () => true);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(onResults).toHaveBeenCalledTimes(2);
      unsubscribe?.();
      expect(formService.valid()).toBe(true);
      expect(slice().isValid).toBe(true);
      subscription.unsubscribe();
    } finally {
      scope.destroy();
    }
  });

  it('rejects every extension registration after service destruction', () => {
    const service = new WtEngineService();
    service.ngOnDestroy();
    const factory = vi.fn(() => ({ name: 'late', init: () => {}, onDestroy: () => {} }));
    for (const register of [
      () => service.registerFunction('LATE', { kind: ArityKind.Exact, count: 0 }, () => 0),
      () => service.registerValidator('late', () => true),
      () => service.registerPlugin(factory),
    ]) {
      expect(register).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    }
    expect(factory).not.toHaveBeenCalled();
  });

  it('updates WtFormComponent.rootEntries and child resolvedField reactively on schema recompile', () => {
    const scope = createFormScope([
      {
        provide: WtFieldRegistryService,
        useClass: WtFieldRegistryService,
        deps: [],
      } as StaticProvider,
    ]);
    const schemaV1: NgWtSchema = {
      version: '1.0',
      fields: {
        first: { type: WtFieldType.Text, value: 'hello', ui: { label: 'First v1' } },
      },
    };
    const schemaV2: NgWtSchema = {
      version: '2.0',
      fields: {
        first: { type: WtFieldType.Text, value: 'world', ui: { label: 'First v2' } },
        second: { type: WtFieldType.Number, value: 42, ui: { label: 'Second' } },
      },
    };

    const formComp = runInInjectionContext(scope.injector, () => new WtFormComponent());
    const schemaSig = signal<NgWtSchema>(schemaV1);
    bindInput(formComp, 'schema', schemaSig);
    formComp.ngOnInit();

    const fieldComp = runInInjectionContext(scope.injector, () => new WtFieldComponent());
    bindInput(fieldComp, 'fieldName', signal('first'));
    bindInput(fieldComp, 'field', signal<NgWtField | undefined>(undefined));

    const nodeComp = runInInjectionContext(scope.injector, () => new WtNodeComponent());
    bindInput(nodeComp, 'path', signal('first'));
    bindInput(nodeComp, 'field', signal<NgWtField | undefined>(undefined));

    expect(formComp.rootEntries().map((e) => e.key)).toEqual(['first']);
    expect(fieldComp.resolvedField()?.ui?.label).toBe('First v1');
    expect(nodeComp.resolvedField()?.ui?.label).toBe('First v1');

    // Direct engineService.compile() refreshes formService and child components
    scope.engineService.compile(schemaV2);
    expect(formComp.rootEntries().map((e) => e.key)).toEqual(['first', 'second']);
    expect(fieldComp.resolvedField()?.ui?.label).toBe('First v2');
    expect(nodeComp.resolvedField()?.ui?.label).toBe('First v2');
  });

  it('preserves live WtPlugin instances across successful and failed recompiles and completes RxJS subjects on destroy', () => {
    const service = new WtEngineService();
    const onDestroy = vi.fn();
    const plugin: WtPlugin = {
      name: 'live-plugin',
      init: () => {},
      onDestroy,
    };
    service.registerPlugin(plugin);

    const validV1: NgWtSchema = {
      version: '1.0',
      fields: { a: { type: WtFieldType.Number, value: 1 } },
    };
    const validV2: NgWtSchema = {
      version: '2.0',
      fields: { a: { type: WtFieldType.Number, value: 2 } },
    };
    const invalidSchema: NgWtSchema = {
      version: '3.0',
      fields: { bad: { type: WtFieldType.Computed, rule: 'unknownPath + 1' } },
    };

    service.compile(validV1);
    expect(onDestroy).not.toHaveBeenCalled();

    service.compile(validV2);
    expect(onDestroy).not.toHaveBeenCalled();
    expect(service.getValue('a')).toBe(2);

    expect(() => service.compile(invalidSchema)).toThrow();
    expect(onDestroy).not.toHaveBeenCalled();
    expect(service.getValue('a')).toBe(2);

    const completed = { state: false, validations: false, changes: false };
    service.state$.subscribe({ complete: () => (completed.state = true) });
    service.validations$.subscribe({ complete: () => (completed.validations = true) });
    service.changes$.subscribe({ complete: () => (completed.changes = true) });

    service.ngOnDestroy();
    expect(onDestroy).toHaveBeenCalledTimes(1);
    expect(completed).toEqual({ state: true, validations: true, changes: true });
  });

  it('guards toNumberOrNull against non-finite values and reverts modelSignal when syncToEngine throws', () => {
    expect(toNumberOrNull(Infinity)).toBeNull();
    expect(toNumberOrNull(-Infinity)).toBeNull();
    expect(toNumberOrNull('1e309')).toBeNull();
    expect(toNumberOrNull('12.5')).toBe(12.5);
    expect(toNumberOrNull('   ')).toBeNull();

    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: {
        qty: { type: WtFieldType.Number, value: 5 },
      },
    });

    const spy = vi.spyOn(scope.engineService, 'batch').mockImplementation(() => {
      throw new Error('Rejected by engine');
    });
    const qtyField = scope.formService.getField('qty');
    expect(qtyField).toBeDefined();
    expect(() => qtyField?.().value.set(99)).toThrow('Rejected by engine');
    expect(scope.formService.value()['qty']).toBe(5);
    spy.mockRestore();
  });

  it('surfaces async validation errors and computed-field validation/evaluation errors in formService validity', async () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: {
        username: { type: WtFieldType.Text, value: 'ada' },
        divisor: { type: WtFieldType.Number, value: 2 },
        ratio: {
          type: WtFieldType.Computed,
          rule: '10 / divisor',
          validations: [{ rule: 'value <= 10', message: 'Ratio too high' }],
        },
      },
    });

    expect(scope.formService.valid()).toBe(true);
    expect(scope.formService.status()).toBe('VALID');

    // Computed field validation error
    scope.engineService.setValue('divisor', 0.5);
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.status()).toBe('INVALID');
    expect(scope.formService.hasError('ratio')).toBe(true);
    expect(scope.formService.getErrors('ratio')[0]?.message).toBe('Ratio too high');

    // Computed field evaluation error (division by zero)
    scope.engineService.setValue('divisor', 0);
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.hasError('ratio')).toBe(true);
    expect(
      scope.formService
        .getErrors('ratio')
        .some((e) => e.kind === 'wtEval' && /division by zero/i.test(e.message ?? '')),
    ).toBe(true);

    // Restore valid ratio, then fail async validation on editable field
    scope.engineService.setValue('divisor', 2);
    expect(scope.formService.valid()).toBe(true);

    const validationInstance = scope.engineService.getValidation();
    expect(validationInstance).not.toBeNull();
    if (!validationInstance) return;
    const asyncService = new AsyncValidationService(validationInstance, { debounceMs: 0 });
    asyncService.registerAsyncValidator('username', async ({ path }) => ({
      path,
      valid: false,
      message: 'Already taken',
    }));

    scope.engineService.setValue('username', 'taken-name');
    await asyncService.validateAsync('username', 'taken-name');
    await scope.engineService.getValidationSummary();
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.hasError('username')).toBe(true);
    expect(scope.formService.getErrors('username').some((e) => e.message === 'Already taken')).toBe(
      true,
    );
  });

  it('clears async results in the signal and observable immediately on cancellation', async () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: { code: { type: WtFieldType.Text, value: 'A' } },
    });
    const validation = scope.engineService.getValidation();
    if (!validation) throw new Error('Expected a compiled form');
    const checks = new AsyncValidationService(validation, { debounceMs: 0 });
    checks.registerAsyncValidator('code', async ({ path }) => ({
      path,
      valid: false,
      message: 'Taken',
    }));
    const seen: boolean[] = [];
    const sub = scope.engineService.validations$.subscribe((results) =>
      seen.push(results.every((result) => result.valid)),
    );
    await checks.validateAsync('code', 'A');
    expect(seen.at(-1)).toBe(false);
    checks.cancelAllPending();
    expect(scope.engineService.validations()).toEqual(validation.getValidationResults());
    expect(seen.at(-1)).toBe(true);
    expect(scope.formService.valid()).toBe(true);
    sub.unsubscribe();
    checks.destroy();
    scope.destroy();
  });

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

  it.each([false, true])(
    'rejects a draft entered during submit (pending validator: %s)',
    async (pending) => {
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
    },
  );

  it('skips redundant recompile in createForm when the exact schema is already compiled', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: { title: { type: WtFieldType.Text, value: 'Initial' } },
    };
    scope.engineService.compile(schema);
    const compileSpy = vi.spyOn(scope.engineService, 'compile');
    scope.formService.createForm(schema);
    expect(compileSpy).not.toHaveBeenCalled();
  });

  it('preserves typed and colliding select/radio values and isolates radio names per host', () => {
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        tier: {
          type: WtFieldType.Select,
          value: 1,
          ui: {
            label: 'Tier',
            options: [
              { label: 'String 1', value: '1' },
              { label: 'Number 1', value: 1 },
            ],
          },
        },
        active: {
          type: WtFieldType.Radio,
          value: true,
          ui: {
            label: 'Active',
            options: [
              { label: 'Yes', value: true },
              { label: 'No', value: false },
            ],
          },
        },
      },
    };

    const scopeA = createFormScope();
    const scopeB = createFormScope();
    scopeA.formService.createForm(schema);
    scopeB.formService.createForm(schema);

    const tierOptions = schema.fields['tier']?.ui?.options ?? [];
    const strEncoded = encodeOptionDomValue('1', tierOptions);
    const numEncoded = encodeOptionDomValue(1, tierOptions);
    expect(strEncoded).not.toBe(numEncoded);

    const selectControl = runInInjectionContext(
      scopeA.injector,
      () => new WtSelectControlComponent(),
    );
    bindInput(selectControl, 'field', signal(schema.fields['tier']));
    expect(selectControl.encodeOptionValue('1')).toBe(strEncoded);
    expect(selectControl.encodeOptionValue(1)).toBe(numEncoded);

    const radioControl = runInInjectionContext(
      scopeA.injector,
      () => new WtRadioControlComponent(),
    );
    bindInput(radioControl, 'field', signal(schema.fields['active']));
    expect(radioControl.encodeOptionValue(true)).toBe('true');

    // Setting encoded string updates engine with exact JS type
    scopeA.formService.getField('tier')?.().value.set(strEncoded);
    expect(scopeA.engineService.getValue('tier')).toBe('1');
    scopeA.formService.getField('tier')?.().value.set(numEncoded);
    expect(scopeA.engineService.getValue('tier')).toBe(1);

    scopeA.formService.getField('active')?.().value.set('false');
    expect(scopeA.engineService.getValue('active')).toBe(false);

    // Distinct fieldIdPrefix ensures separate radio input names across sibling hosts
    expect(scopeA.formService.getField('active')?.().name()).not.toBe(
      scopeB.formService.getField('active')?.().name(),
    );
  });

  it('treats rule-bearing non-computed fields as computed, omits dangling label for radio/computed, supports nested collection defaults, and guards destroyed WtHistoryService', () => {
    const scope = createFormScope([
      {
        provide: WtFieldRegistryService,
        useClass: WtFieldRegistryService,
        deps: [],
      } as StaticProvider,
    ]);
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        base: { type: WtFieldType.Number, value: 10 },
        total: { type: WtFieldType.Number, rule: 'base * 2', ui: { label: 'Total' } },
        mode: {
          type: WtFieldType.Radio,
          value: 'a',
          ui: { label: 'Mode', options: [{ label: 'A', value: 'a' }] },
          validations: [{ rule: ValidationRuleName.Required, message: 'Mode is required' }],
        },
        rows: {
          type: WtFieldType.Collection,
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                meta: {
                  type: WtFieldType.Object,
                  fields: {
                    code: { type: WtFieldType.Text, value: 'SKU-1' },
                  },
                },
              },
            },
          },
        },
      },
    };
    scope.formService.createForm(schema);

    const childInjector = createChildInjector(scope.injector, [
      { provide: WtEngineService, useValue: scope.engineService },
      { provide: WtFormService, useValue: scope.formService },
      { provide: WtFieldRegistryService, useValue: scope.injector.get(WtFieldRegistryService) },
      { provide: DestroyRef, useValue: scope.destroyRef },
    ]);

    // Rule-bearing number field is treated as computed
    const fieldComp = runInInjectionContext(childInjector, () => new WtFieldComponent());
    bindInput(fieldComp, 'fieldName', signal('total'));
    bindInput(fieldComp, 'field', signal<NgWtField | undefined>(schema.fields['total']));
    expect(fieldComp.isComputedField()).toBe(true);

    // Dangling <label for> avoided on radio and rule-bearing fields
    const shell = runInInjectionContext(childInjector, () => new WtFieldShellComponent());
    const shellFieldSig = signal<NgWtField | undefined>(schema.fields['mode']);
    bindInput(shell, 'fieldName', signal('mode'));
    bindInput(shell, 'field', shellFieldSig);
    expect(shell.hasLabelableControl()).toBe(false);
    shellFieldSig.set(schema.fields['total']);
    expect(shell.hasLabelableControl()).toBe(false);
    shellFieldSig.set(schema.fields['base']);
    expect(shell.hasLabelableControl()).toBe(true);

    // Nested object column defaults applied on addItem()
    const colComp = runInInjectionContext(childInjector, () => new WtCollectionComponent());
    bindInput(colComp, 'collectionPath', signal('rows'));
    bindInput(colComp, 'field', signal(schema.fields['rows']));
    colComp.addItem();
    expect(scope.engineService.getValue('rows[0].meta.code')).toBe('SKU-1');

    // WtHistoryService ignores attach after destroy
    const historyService = new WtHistoryService(scope.engineService);
    historyService.ngOnDestroy();
    scope.engineService.setValue('base', 20);
    expect(historyService.canUndo()).toBe(false);
    expect(historyService.undo()).toBe(false);
  });

  it('preserves exact engine identity, PATCH_METADATA rules, and live plugin resources on failed factory replacement, rejects raw plugins, and swaps stateful factories losslessly', () => {
    const resources: Array<{ readonly id: number; active: boolean }> = [];
    let shouldFailInit = false;
    const pluginFactory: WtPluginFactory = () => {
      const resource = { id: resources.length + 1, active: false };
      resources.push(resource);
      return {
        name: `stateful-${resource.id}`,
        init: () => {
          if (shouldFailInit) {
            throw new Error('init boom on candidate');
          }
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };

    const schemaV1: NgWtSchema = {
      version: '1.0',
      fields: {
        base: { type: WtFieldType.Number, value: 1 },
        calc: { type: WtFieldType.Computed, rule: 'base * 2' },
      },
    };
    const schemaV2: NgWtSchema = {
      version: '2.0',
      fields: {
        a: { type: WtFieldType.Number, value: '0.1' },
        b: { type: WtFieldType.Number, value: '0.2' },
        sum: { type: WtFieldType.Computed, rule: 'a + b' },
      },
    };

    const service = new WtEngineService();
    service.registerPlugin(pluginFactory);
    service.compile(schemaV1, { engineOptions: { defaultPrecision: PrecisionMode.Standard } });
    const prevEngine = service.getEngine();
    expect(prevEngine).not.toBeNull();
    expect(resources[0]?.active).toBe(true);

    // Mutate runtime rule via PATCH_METADATA (calc becomes 10 instead of 2)
    service.dispatch({
      type: CommandType.PatchMetadata,
      path: 'calc',
      payload: { [FieldMetadataKey.Rule]: 'base * 10' },
      origin: CommandOrigin.System,
    });
    expect(service.getValue('calc')).toBe(10);

    const compileListener = vi.fn();
    service.onCompile(compileListener);

    // Failed candidate init() must preserve exact live engine, patched rule, and resource
    shouldFailInit = true;
    expect(() =>
      service.compile(schemaV2, { engineOptions: { defaultPrecision: PrecisionMode.Decimal } }),
    ).toThrow('init boom on candidate');
    expect(service.getEngine()).toBe(prevEngine);
    expect(service.getValue('calc')).toBe(10);
    expect(compileListener).not.toHaveBeenCalled();
    expect(resources[0]?.active).toBe(true);
    expect(resources[1]?.active).toBe(false);

    // Successful replacement creates distinct active resource and destroys only the old one
    shouldFailInit = false;
    service.compile(schemaV2, { engineOptions: { defaultPrecision: PrecisionMode.Decimal } });
    expect(service.getEngine()).not.toBe(prevEngine);
    expect(service.getValue('sum')).toBe('0.3');
    expect(compileListener).toHaveBeenCalledTimes(1);
    expect(resources[0]?.active).toBe(false);
    expect(resources[2]?.active).toBe(true);

    // Raw WtPlugin instance blocks live engineOptions replacement with InvalidCommand
    const rawResource = { active: false };
    const rawService = new WtEngineService();
    rawService.registerPlugin({
      name: 'raw-plugin',
      init: () => {
        rawResource.active = true;
      },
      onDestroy: () => {
        rawResource.active = false;
      },
    });
    rawService.compile(schemaV1, { engineOptions: { defaultPrecision: PrecisionMode.Standard } });
    const rawEngineBefore = rawService.getEngine();
    let caught: unknown;
    try {
      rawService.compile(schemaV2, { engineOptions: { defaultPrecision: PrecisionMode.Decimal } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WtProtocolError);
    expect((caught as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
    expect(rawService.getEngine()).toBe(rawEngineBefore);
    expect(rawResource.active).toBe(true);
  });

  it('rejects a numeric write to an exact form field without clearing its committed value', () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1',
      fields: {
        amount: { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: '4.25' },
      },
    });
    expect(() => scope.formService.setFieldValue('amount', 10)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(scope.formService.getFieldValue('amount')).toBe('4.25');
    scope.formService.setFieldValue('amount', '5.50');
    expect(scope.formService.getFieldValue('amount')).toBe('5.5');
  });

  it('wires labelledBy from WtFieldComponent into customRendererInputs only when label is visible', () => {
    const scope = createFormScope([
      {
        provide: WtFieldRegistryService,
        useClass: WtFieldRegistryService,
        deps: [],
      } as StaticProvider,
    ]);
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        labeledRadio: {
          type: WtFieldType.Radio,
          value: 'a',
          ui: { label: 'Pick One', options: [{ label: 'A', value: 'a' }] },
        },
        unlabeledRadio: {
          type: WtFieldType.Radio,
          value: 'a',
          ui: { options: [{ label: 'A', value: 'a' }] },
        },
      },
    };
    scope.formService.createForm(schema);

    const childInjector = createChildInjector(scope.injector, [
      { provide: WtEngineService, useValue: scope.engineService },
      { provide: WtFormService, useValue: scope.formService },
      { provide: WtFieldRegistryService, useValue: scope.injector.get(WtFieldRegistryService) },
      { provide: DestroyRef, useValue: scope.destroyRef },
    ]);
    const fieldComp = runInInjectionContext(childInjector, () => new WtFieldComponent());
    const nameSig = signal('labeledRadio');
    const hideLabelSig = signal(false);
    bindInput(fieldComp, 'fieldName', nameSig);
    bindInput(fieldComp, 'field', signal<NgWtField | undefined>(undefined));
    bindInput(fieldComp, 'hideLabel', hideLabelSig);

    const expectedId = `${fieldComp.inputId()}-label`;
    expect(fieldComp.labelledBy()).toBe(expectedId);
    expect(fieldComp.customRendererInputs().labelledBy).toBe(expectedId);

    hideLabelSig.set(true);
    expect(fieldComp.labelledBy()).toBeNull();
    expect(fieldComp.customRendererInputs().labelledBy).toBeNull();

    hideLabelSig.set(false);
    nameSig.set('unlabeledRadio');
    expect(fieldComp.labelledBy()).toBeNull();
    expect(fieldComp.customRendererInputs().labelledBy).toBeNull();
  });

  it('normalizes trimmed validator keys on engineOptions replacement and rejects blank pre-compile names', () => {
    const scope = createFormScope();
    const { engineService } = scope;
    expect(() => engineService.registerValidator('   ', () => true)).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidValidatorName }),
    );
    engineService.registerValidator('iban', (v) => v === 'v1');
    engineService.registerValidator(' iban ', (v) => v === 'v2');
    engineService.registerValidator('iban', (v) => v === 'v3');

    const schema = {
      account: { value: 'v3', validations: [{ rule: 'iban', message: 'bad iban' }] },
    };
    engineService.compile(schema);
    expect(engineService.validateField('account')?.valid).toBe(true);

    engineService.compile(schema, {
      engineOptions: { defaultPrecision: PrecisionMode.Decimal, logger: {} },
    });
    expect(engineService.validateField('account')?.valid).toBe(true);
    engineService.setValue('account', 'v2');
    expect(engineService.validateField('account')?.valid).toBe(false);

    engineService.ngOnDestroy();
    expect(() => engineService.compile(schema)).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
  });

  it('enforces RecompileInsideBatch and ReentrantTransaction on live engineOptions replacement', () => {
    const scope = createFormScope();
    const { engineService } = scope;
    const schema = { x: { value: 1 } };
    engineService.compile(schema, { engineOptions: { logger: {} } });

    let batchError: unknown;
    try {
      engineService.batch(() => {
        engineService.compile(schema, {
          engineOptions: { defaultPrecision: PrecisionMode.Decimal, logger: {} },
        });
      });
    } catch (error) {
      batchError = error;
    }
    expect(batchError).toBeInstanceOf(WtProtocolError);
    expect((batchError as WtProtocolError).code).toBe(ErrorCode.RecompileInsideBatch);

    let emitError: unknown;
    const unsub = engineService.getEngine()?.subscribe(() => {
      try {
        engineService.compile(schema, {
          engineOptions: { defaultPrecision: PrecisionMode.Decimal, logger: {} },
        });
      } catch (error) {
        emitError = error;
      }
    });
    engineService.setValue('x', 2);
    unsub?.();
    expect(emitError).toBeInstanceOf(WtProtocolError);
    expect((emitError as WtProtocolError).code).toBe(ErrorCode.ReentrantTransaction);
    scope.destroy();
  });

  it('updates uiSchema before state sync on schema type swap and isolates throwing compile listeners', () => {
    const scope = createFormScope();
    const observedValues: WtFormModel[] = [];
    const schemaV1: NgWtSchema = {
      version: '1.0',
      fields: { x: { type: WtFieldType.Checkbox, value: true } },
    };
    const schemaV2: NgWtSchema = {
      version: '2.0',
      fields: { x: { type: WtFieldType.Text, value: 'hello' } },
    };
    const logged: unknown[][] = [];
    scope.engineService.compile(schemaV1, {
      engineOptions: { logger: { error: (...args: unknown[]) => logged.push(args) } },
    });
    scope.formService.createForm(schemaV1);
    const unsubSync = scope.formService.onModelSync(() => {
      observedValues.push({ ...scope.formService.value() });
    });
    scope.engineService.onCompile(() => {
      throw new Error('listener boom');
    });

    scope.engineService.compile(schemaV2);
    unsubSync();

    expect(observedValues.length).toBeGreaterThan(0);
    expect(observedValues.every((m) => m['x'] === 'hello')).toBe(true);
    expect(logged.length).toBeGreaterThan(0);

    const statusCheck: WtFormStatus = scope.formService.status();
    const valCheck: WtFormValue = scope.formService.value()['x'] ?? '';
    const formCheck: WtSignalForm | null = scope.formService.getForm();
    const fieldCheck: WtSignalField | null = scope.formService.getField('x');
    expect(statusCheck).toBe('VALID');
    expect(valCheck).toBe('hello');
    expect(formCheck).not.toBeNull();
    expect(fieldCheck).not.toBeNull();
    scope.destroy();
  });

  it('preserves null and avoids double-encoding colliding select/radio options on unrelated edits', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        tier: {
          type: WtFieldType.Select,
          value: null,
          ui: {
            options: [
              { label: 'Num One', value: 1 },
              { label: 'Str One', value: '1' },
            ],
          },
        },
        name: { type: WtFieldType.Text, value: 'Alice' },
      },
    };
    scope.formService.createForm(schema);

    const dispatched: string[] = [];
    scope.engineService.changes$.subscribe((cs) => {
      dispatched.push(...Object.keys(cs.changes));
    });

    scope.formService.setFieldValue('name', 'Bob');
    expect(scope.engineService.getValue('tier')).toBeNull();
    expect(dispatched).toEqual(['name']);

    scope.formService.setFieldValue('tier', '1');
    expect(scope.engineService.getValue('tier')).toBe('1');

    dispatched.length = 0;
    scope.formService.setFieldValue('name', 'Carol');
    expect(scope.engineService.getValue('tier')).toBe('1');
    expect(dispatched).toEqual(['name']);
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

  it('rejects duplicate pre-compile functions, destroyed raw plugins after failed compile, and reused blackboard/registry on swap', () => {
    const preScope = createFormScope();
    const { engineService } = preScope;
    engineService.registerFunction('MY_FN', { kind: ArityKind.Exact, count: 1 }, ([v]) => v ?? 0);
    expect(() =>
      engineService.registerFunction('MY_FN', { kind: ArityKind.Exact, count: 1 }, ([v]) => v ?? 1),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.DuplicateFunction }));
    expect(() =>
      engineService.registerFunction(
        FunctionName.Sum,
        { kind: ArityKind.Exact, count: 1 },
        ([v]) => v ?? 0,
      ),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.DuplicateFunction }));

    const rawInit = vi.fn();
    const rawDestroy = vi.fn();
    engineService.registerPlugin({
      name: 'raw-once',
      init: rawInit,
      onDestroy: rawDestroy,
    });
    expect(() =>
      engineService.compile({ a: { rule: 'b + 1' }, b: { rule: 'a + 1' } }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.CompileCycleDetected }));
    expect(rawInit).not.toHaveBeenCalled();
    expect(rawDestroy).not.toHaveBeenCalled();

    // Only a failure after initialization can render the raw plugin unusable.
    const failure = new Error('second plugin failed');
    engineService.registerPlugin(() => {
      throw failure;
    });
    expect(() => engineService.compile({ a: { value: 1 } })).toThrow(failure);
    expect(rawInit).toHaveBeenCalledTimes(1);
    expect(rawDestroy).toHaveBeenCalledTimes(1);
    expect(() => engineService.compile({ a: { value: 1 } })).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(rawInit).toHaveBeenCalledTimes(1);
    preScope.destroy();

    const bbScope = createFormScope();
    const sharedBlackboard = new InMemoryBlackboard();
    bbScope.engineService.compile(
      { x: { value: 10 } },
      { engineOptions: { blackboard: sharedBlackboard, logger: {} } },
    );
    const liveBbEngine = bbScope.engineService.getEngine();
    expect(() =>
      bbScope.engineService.compile(
        { x: { value: 10 } },
        {
          engineOptions: {
            blackboard: sharedBlackboard,
            defaultPrecision: PrecisionMode.Decimal,
            logger: {},
          },
        },
      ),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(bbScope.engineService.getEngine()).toBe(liveBbEngine);
    expect(bbScope.engineService.getValue('x')).toBe(10);
    bbScope.destroy();

    const regScope = createFormScope();
    const sharedRegistry = FunctionRegistry.createWithBuiltins();
    regScope.engineService.compile(
      { x: { value: 10 } },
      { engineOptions: { registry: sharedRegistry, logger: {} } },
    );
    expect(() =>
      regScope.engineService.compile(
        { x: { value: 10 } },
        {
          engineOptions: {
            registry: sharedRegistry,
            defaultPrecision: PrecisionMode.Decimal,
            logger: {},
          },
        },
      ),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    regScope.destroy();
  });

  it('omits dangling labelledBy on labelable/checkbox controls and reacts to PATCH_METADATA rule changes', () => {
    const scope = createFormScope([
      {
        provide: WtFieldRegistryService,
        useClass: WtFieldRegistryService,
        deps: [],
      } as StaticProvider,
    ]);
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        title: { type: WtFieldType.Text, value: 'Hi', ui: { label: 'Title' } },
        agree: { type: WtFieldType.Checkbox, value: false, ui: { label: 'Agree' } },
        dynamic: { type: WtFieldType.Number, value: 1, ui: { label: 'Dynamic' } },
      },
    };
    scope.formService.createForm(schema);

    const childInjector = createChildInjector(scope.injector, [
      { provide: WtEngineService, useValue: scope.engineService },
      { provide: WtFormService, useValue: scope.formService },
      { provide: WtFieldRegistryService, useValue: scope.injector.get(WtFieldRegistryService) },
      { provide: DestroyRef, useValue: scope.destroyRef },
    ]);
    const fieldComp = runInInjectionContext(childInjector, () => new WtFieldComponent());
    const nameSig = signal('title');
    bindInput(fieldComp, 'fieldName', nameSig);
    bindInput(fieldComp, 'field', signal<NgWtField | undefined>(undefined));
    bindInput(fieldComp, 'hideLabel', signal(false));

    expect(fieldComp.labelledBy()).toBeNull();
    nameSig.set('agree');
    expect(fieldComp.labelledBy()).toBeNull();

    nameSig.set('dynamic');
    expect(fieldComp.isComputedField()).toBe(false);
    expect(fieldComp.labelledBy()).toBeNull();

    scope.engineService.dispatch({
      type: CommandType.PatchMetadata,
      path: 'dynamic',
      payload: { [FieldMetadataKey.Rule]: '2 + 3' },
      origin: CommandOrigin.System,
    });
    expect(fieldComp.isComputedField()).toBe(true);
    expect(fieldComp.labelledBy()).toBe(`${fieldComp.inputId()}-label`);

    const shellComp = runInInjectionContext(childInjector, () => new WtFieldShellComponent());
    bindInput(shellComp, 'fieldName', signal('dynamic'));
    bindInput(shellComp, 'field', signal<NgWtField>({ type: WtFieldType.Number, value: 1 }));
    bindInput(shellComp, 'inputId', signal('id-dyn'));
    bindInput(shellComp, 'errorId', signal('id-dyn-error'));
    bindInput(shellComp, 'hintId', signal('id-dyn-hint'));
    bindInput(shellComp, 'isComputed', signal(true));
    expect(shellComp.hasLabelableControl()).toBe(false);
    scope.destroy();
  });
});
