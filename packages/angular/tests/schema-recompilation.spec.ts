import '@angular/compiler';
import { StaticProvider, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFieldComponent, WtFormComponent, WtNodeComponent } from '../src/components';
import { WtFieldType } from '../src/constants';
import {
  type WtFormModel,
  type WtFormStatus,
  type WtFormValue,
  type WtSignalField,
  type WtSignalForm,
} from '../src/runtime';
import { type NgWtField, type NgWtSchema } from '../src/schema-transform';
import { WtFieldRegistryService } from '../src/services/wt-field-registry.service';
import { bindInput } from './helpers/bind-input';
import { createFormScope } from './helpers/form-scope';

describe('schema recompilation', () => {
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
});
