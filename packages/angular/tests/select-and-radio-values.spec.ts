import '@angular/compiler';
import { runInInjectionContext, signal } from '@angular/core';
import type { EngineValue } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { WtRadioControlComponent, WtSelectControlComponent } from '../src/components';
import { WtFieldType } from '../src/constants';
import { formatDisplayValue } from '../src/format-display-value';
import { type NgWtSchema } from '../src/schema-transform';
import { decodeOptionDomValue, encodeOptionDomValue, hasOptionValueCollision } from '../src/services/wt-form-model';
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

    const selectControl = runInInjectionContext(scopeA.injector, () => new WtSelectControlComponent());
    bindInput(selectControl, 'field', signal(schema.fields['tier']));
    expect(selectControl.encodeOptionValue('1')).toBe(strEncoded);
    expect(selectControl.encodeOptionValue(1)).toBe(numEncoded);

    const radioControl = runInInjectionContext(scopeA.injector, () => new WtRadioControlComponent());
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
    expect(scopeA.formService.getField('active')?.().name()).not.toBe(scopeB.formService.getField('active')?.().name());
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

  it('round-trips array options that differ beyond the old display and step limits', () => {
    const prefix = Array.from({ length: 2048 }, () => 0);
    const first = [...prefix, 1];
    const second = [...prefix, 2];
    const options = [{ value: first }, { value: second }];
    expect(decodeOptionDomValue(encodeOptionDomValue(second, options), options)).toBe(second);
  });

  it('keeps option encoding consistent with formatDisplayValue and handles display edge cases safely', () => {
    expect(formatDisplayValue(['a', '😀'], 3)).toBe('a,...');
    expect(formatDisplayValue(['a', 'b'], Number.NaN)).toBe('a,b');
    expect(formatDisplayValue(Object.create(null))).toBe('[Object]');

    const options = [{ value: '1' }];
    expect(encodeOptionDomValue(['1'], options)).not.toBe('1');
    let shared: EngineValue[] = ['z'];
    for (let i = 0; i < 40; i += 1) shared = [shared, shared];
    const sharedOptions = [{ value: shared }, { value: 'plain' }];
    expect(hasOptionValueCollision(sharedOptions)).toBe(true);
    expect(decodeOptionDomValue(encodeOptionDomValue(shared, sharedOptions), sharedOptions)).toBe(shared);

    const throwingFn = () => {};
    throwingFn.toString = () => {
      throw new Error('fn toString boom');
    };
    expect(formatDisplayValue(throwingFn)).toBe('[Object]');
    const arrOptions = [
      { value: [1] },
      { value: ['1'] },
      { value: ['a', 'b'] },
      { value: ['a,b'] },
      { value: 'array:1' },
    ];
    expect(new Set(arrOptions.map((opt) => encodeOptionDomValue(opt.value, arrOptions))).size).toBe(arrOptions.length);
  });
});

it('rejects indistinguishable signed zero options even after a typed option', () => {
  expect(() => hasOptionValueCollision([{ value: '0' }, { value: 0 }, { value: -0 }])).toThrow(/duplicate zero/);
});
