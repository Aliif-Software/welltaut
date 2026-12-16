import '@angular/compiler';
import { runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it } from 'vitest';

import { WtRadioControlComponent, WtSelectControlComponent } from '../src/components';
import { WtFieldType } from '../src/constants';
import { type NgWtSchema } from '../src/schema-transform';
import { encodeOptionDomValue } from '../src/services/wt-form-model';
import { bindInput } from './helpers/bind-input';
import { createFormScope } from './helpers/form-scope';

describe('select and radio values', () => {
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
});
