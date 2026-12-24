import '@angular/compiler';
import { runInInjectionContext, signal } from '@angular/core';
import { CommandOrigin, CommandType, ErrorCode, PrecisionMode } from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtNumberControlComponent } from '../src/components/wt-number-control.component';
import { WtFieldType } from '../src/constants';
import { createWtNumericEditor } from '../src/numeric-editor';
import { READ_FIELD_DRAFT, WtEngineService } from '../src/services/wt-engine.service';
import { toNumberOrNull } from '../src/services/wt-form-model';
import { WtFormService } from '../src/services/wt-form.service';
import { WtHistoryService } from '../src/services/wt-history.service';
import { WT_TEXT_RESOLVER } from '../src/services/wt-text-resolver';
import { createChildInjector, createFormScope } from './helpers/form-scope';

describe('input synchronization', () => {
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
      engineService.importState({ version: 1, schemaVersion: '1', values: {}, errors: {} }, { applyDefaults: false });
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

  it('clears the raw numeric editor buffer when a plugin rewrites the committed value', () => {
    const scope = createFormScope();
    scope.engineService.registerPlugin({
      name: 'clamp-plugin',
      init() {},
      deriveCommands(command) {
        if (command.type === CommandType.SetValue && command.path === 'amount' && command.payload === 20) {
          return [{ type: CommandType.SetValue, path: 'amount', payload: 10, origin: CommandOrigin.System }];
        }
        return [];
      },
      onDestroy() {},
    });
    scope.engineService.compile({
      version: '1',
      fields: { amount: { type: WtFieldType.Number, value: 5 } },
    });
    const editor = createWtNumericEditor(scope.engineService, () => 'amount');
    editor.input('20.00');
    expect(scope.engineService.getValue('amount')).toBe(10);
    expect(editor.text()).toBe('10');
    scope.destroy();
  });

  it('normalizes localized decimal edits once before committing the canonical string', () => {
    const numericInput = vi.fn((raw: string) => raw.replaceAll('.', '').replace(',', '.'));
    const scope = createFormScope([{ provide: WT_TEXT_RESOLVER, useValue: { numericInput } }]);
    const { engineService, formService } = scope;
    const amount = { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: '1' };
    try {
      formService.createForm({ version: '1', fields: { amount } });
      const injector = createChildInjector(scope.injector, [
        { provide: WtEngineService, useValue: engineService },
        { provide: WtFormService, useValue: formService },
      ]);
      const control = runInInjectionContext(injector, () => new WtNumberControlComponent());
      Object.assign(control, { fieldName: signal('amount'), field: signal(amount) });
      control.editor.input('1.234,50');
      expect(numericInput).toHaveBeenCalledExactlyOnceWith('1.234,50', 'amount', amount);
      expect(formService.getFieldValue('amount')).toBe('1234.5');
      const enter = (...edits: string[]) => {
        for (const value of edits) control.editor.input(value);
      };
      enter('', '1', '1.', '1.2', '1.23', '1.234');
      expect(formService.getFieldValue('amount')).toBe('1234');
      enter('', '1.234');
      expect(formService.getFieldValue('amount')).toBe('1234');
      for (const { initial, text, expected } of [
        { initial: '1.2', text: '1.234', expected: '1234' },
        { initial: '10.4', text: '1.234', expected: '1234' },
        { initial: '1.2', text: '234', expected: '1.234' },
      ]) {
        for (const inputType of ['insertFromPaste', 'insertFromDrop']) {
          formService.setFieldValue('amount', initial);
          const dataTransfer = { getData: () => text };
          const target = { value: initial, selectionStart: text === '234' ? 2 : 0, selectionEnd: initial.length };
          if (inputType === 'insertFromPaste') {
            control.onTransfer({ target, clipboardData: dataTransfer } as unknown as ClipboardEvent);
          } else {
            control.onTransfer({ target, dataTransfer } as unknown as DragEvent);
          }
          const value = inputType === 'insertFromDrop' && text === '1.234' ? initial + text : '1.234';
          control.onDraft({ target: { value }, inputType, data: null } as unknown as InputEvent);
          expect(formService.getFieldValue('amount')).toBe(expected);
        }
      }
      formService.setFieldValue('amount', '0.5');
      enter('.5', '.');
      expect(formService.getFieldValue('amount')).toBe('0.5');
      enter('.2');
      expect(formService.getFieldValue('amount')).toBe('0.2');
      formService.setFieldValue('amount', '1.2');
      enter('1.2e', '1.2e-', '1.2e1');
      expect(formService.getFieldValue('amount')).toBe('12');
      enter('', '1.234');
      expect(formService.getFieldValue('amount')).toBe('1234');
      control.editor.input('1.234,5');
      control.editor.blur();
      expect(control.editor.text()).toBe('1.234,5');
      control.editor.input(control.editor.text() + '6');
      expect(formService.getFieldValue('amount')).toBe('1234.56');
      formService.setFieldValue('amount', '1234.5');
      expect(formService.getFieldValue('amount')).toBe('1234.5');
      expect(control.editor.text()).toBe('1234.5');
      control.editor.input(control.editor.text() + '6');
      expect(formService.getFieldValue('amount')).toBe('1234.56');
      control.editor.input('.');
      expect(control.editor.draft()?.text).toBe('.');
      expect(formService.getFieldValue('amount')).toBe('1234.56');
      control.editor.input('');
      expect(formService.getFieldValue('amount')).toBeNull();
      expect(control.editor.draft()).toBeUndefined();
    } finally {
      scope.destroy();
    }
  });

  it('applies numericInput normalization and draft parsing for exact decimal number fields', () => {
    const scope = createFormScope([
      {
        provide: WT_TEXT_RESOLVER,
        useValue: {
          numericInput: (text: string) => text.replace(/,/g, ''),
        },
      },
    ]);
    scope.formService.createForm({
      version: '1',
      fields: {
        amount: { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: '1' },
      },
    });
    scope.formService.setFieldValue('amount', '1,234.50');
    expect(scope.formService.getFieldValue('amount')).toBe('1234.5');

    scope.formService.setFieldValue('amount', 'not-a-number');
    expect(scope.formService.getFieldValue('amount')).toBe('1234.5');
    expect(scope.engineService[READ_FIELD_DRAFT]('amount')?.text).toBe('not-a-number');
    scope.destroy();

    const emptyNormScope = createFormScope([
      {
        provide: WT_TEXT_RESOLVER,
        useValue: {
          numericInput: () => '',
        },
      },
    ]);
    emptyNormScope.formService.createForm({
      version: '1',
      fields: {
        amount: { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: '2' },
      },
    });
    emptyNormScope.formService.setFieldValue('amount', 'abc');
    expect(emptyNormScope.formService.getFieldValue('amount')).toBe('2');
    expect(emptyNormScope.engineService[READ_FIELD_DRAFT]('amount')?.text).toBe('abc');
    emptyNormScope.destroy();
  });
});

it.each(['1', '98.5'])('treats a replacement of %s as a localized edit without event data', (initial) => {
  const scope = createFormScope();
  const { engineService, formService } = scope;
  try {
    formService.createForm({
      version: '1',
      fields: { amount: { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: initial } },
    });
    const editor = createWtNumericEditor(engineService, 'amount', {
      normalize: (raw) => raw.replaceAll('.', '').replace(',', '.'),
    });
    editor.input('1.234');
    editor.blur();
    expect(formService.getFieldValue('amount')).toBe('1234');
  } finally {
    scope.destroy();
  }
});

it('writes a localized number using the injected resolver', () => {
  class Resolver {
    separator = ',';
    numericInput(text: string) {
      return text.replace(this.separator, '.');
    }
  }
  const scope = createFormScope([{ provide: WT_TEXT_RESOLVER, useValue: new Resolver() }]);
  try {
    const { formService } = scope;
    formService.createForm({
      version: '1',
      fields: { amount: { type: WtFieldType.Number, precision: PrecisionMode.Decimal, value: '1' } },
    });
    formService.setFieldValue('amount', '1,25');
    expect(formService.getFieldValue('amount')).toBe('1.25');
  } finally {
    scope.destroy();
  }
});
