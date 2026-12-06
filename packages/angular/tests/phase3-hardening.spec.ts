import '@angular/compiler';
import {
  DestroyRef,
  StaticProvider,
  WritableSignal,
  runInInjectionContext,
  signal,
} from '@angular/core';
import {
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  ErrorCode,
  FieldMetadataKey,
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
import type { NgWtField, NgWtSchema } from '../src/schema-transform';
import { WtEngineService } from '../src/services/wt-engine.service';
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

    const readySummary: ValidationSummary = {
      valid: true,
      ready: true,
      results: [],
      errorsByPath: {},
      evaluationErrors: {},
    };
    let resolveSummary: ((summary: ValidationSummary) => void) | undefined;
    vi.spyOn(scope.engineService, 'getValidationSummary').mockImplementation(
      () =>
        new Promise<ValidationSummary>((resolve) => {
          resolveSummary = resolve;
        }),
    );

    const event = { preventDefault: vi.fn() } as unknown as Event;

    // Case 1: becomes disabled while awaiting summary
    const p1 = formComp.onSubmit(event);
    disabledSig.set(true);
    resolveSummary?.(readySummary);
    await p1;
    expect(emitted).toHaveLength(0);

    // Case 2: becomes readonly while awaiting summary
    disabledSig.set(false);
    const p2 = formComp.onSubmit(event);
    readonlySig.set(true);
    resolveSummary?.(readySummary);
    await p2;
    expect(emitted).toHaveLength(0);

    // Case 3: engine recompiles while awaiting summary
    readonlySig.set(false);
    const p3 = formComp.onSubmit(event);
    scope.engineService.compile({
      version: '2.0',
      fields: { name: { type: WtFieldType.Text, value: 'Grace' } },
    });
    resolveSummary?.(readySummary);
    await p3;
    expect(emitted).toHaveLength(0);
  });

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
        a: { type: WtFieldType.Number, value: 0.1 },
        b: { type: WtFieldType.Number, value: 0.2 },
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
    expect(service.getValue('sum')).toBe(0.3);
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
});
