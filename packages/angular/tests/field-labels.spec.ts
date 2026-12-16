import '@angular/compiler';
import { DestroyRef, StaticProvider, runInInjectionContext, signal } from '@angular/core';
import { CommandOrigin, CommandType, FieldMetadataKey, ValidationRuleName } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { WtCollectionComponent, WtFieldComponent, WtFieldShellComponent } from '../src/components';
import { WtFieldType } from '../src/constants';
import { WtEngineService } from '../src/runtime';
import { type NgWtField, type NgWtSchema } from '../src/schema-transform';
import { WtFieldRegistryService } from '../src/services/wt-field-registry.service';
import { WtFormService } from '../src/services/wt-form.service';
import { WtHistoryService } from '../src/services/wt-history.service';
import { bindInput } from './helpers/bind-input';
import { createChildInjector, createFormScope } from './helpers/form-scope';

describe('field labels', () => {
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
