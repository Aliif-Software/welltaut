import '@angular/compiler';
import { DestroyRef, computed, signal } from '@angular/core';
import {
  HiddenValueBehavior,
  InvalidNumericDraftMessage,
  PrecisionMode,
  ValidationRuleName,
} from '@welltaut/core';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import { WtDraftErrorKind, WtFieldType } from '../../src/constants';
import { NgWtSchema } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFormService, provideWtForm } from '../../src/services/wt-form.service';
import { WT_TEXT_RESOLVER } from '../../src/services/wt-text-resolver';
import { createFormScope } from '../helpers/form-scope';
import { createTestInjector } from '../helpers/test-injector';

describe('WtFormService (Angular Signal Forms)', () => {
  it.each(['set', 'update'] as const)(
    'clears a rejected Decimal draft when a form %s restores the committed value',
    (write) => {
      const scope = createFormScope();
      const { engineService, formService } = scope;
      try {
        const form = formService.createForm({
          version: '1',
          fields: {
            amount: { type: WtFieldType.Text, precision: PrecisionMode.Decimal, value: '12' },
          },
        });
        const slice = engineService.selectFieldSlice('amount');
        const changed = vi.fn();
        engineService.onStateChange(changed);
        form().value.set({ amount: '-' });
        expect(slice().draft?.text).toBe('-');
        expect(engineService.getValidationStatus()?.ready).toBe(false);
        if (write === 'set') form().value.set({ amount: '12' });
        else form().value.update((current) => ({ ...current, amount: '12' }));
        expect(slice().draft).toBeUndefined();
        expect(engineService.getValidationStatus()?.ready).toBe(true);
        expect(formService.valid()).toBe(true);
        expect(engineService.getValue('amount')).toBe('12');
        expect(changed).not.toHaveBeenCalled();
      } finally {
        scope.destroy();
      }
    },
  );

  it('keeps a sibling draft on child edits and clears it without committing a placeholder', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      const form = formService.createForm({
        version: '1',
        fields: {
          amount: { type: WtFieldType.Text, precision: PrecisionMode.Decimal },
          note: { type: WtFieldType.Text },
        },
      });
      const slice = engineService.selectFieldSlice('amount');
      scope.requireField('amount')().value.set('1e');
      scope.requireField('note')().value.set('changed');
      expect(slice().draft?.text).toBe('1e');
      expect(formService.valid()).toBe(false);
      form().value.set({ amount: null, note: 'replaced' });
      expect(slice().draft).toBeUndefined();
      expect(engineService.exportState()?.values).toEqual({ note: 'replaced' });
      expect(formService.valid()).toBe(true);
    } finally {
      scope.destroy();
    }
  });

  it('shows a dirty invalid draft before required and waits for blur on incomplete edits', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      formService.createForm({
        version: '1',
        fields: {
          amount: {
            type: WtFieldType.Number,
            precision: PrecisionMode.Decimal,
            value: null,
            validations: [{ rule: ValidationRuleName.Required, message: 'Amount required' }],
          },
        },
      });
      const state = scope.requireField('amount')();
      const errors = computed(() => formService.getErrors('amount').map(({ kind }) => kind));
      engineService.setDraft('amount', { text: 'abc', message: InvalidNumericDraftMessage });
      expect(formService.hasError('amount')).toBe(false);
      expect(errors()).toEqual([ValidationRuleName.Required]);
      state.markAsDirty();
      expect(formService.hasError('amount')).toBe(true);
      expect(errors()).toEqual([WtDraftErrorKind, ValidationRuleName.Required]);
      engineService.setDraft('amount', { text: '1e', message: InvalidNumericDraftMessage });
      expect(errors()).toEqual([ValidationRuleName.Required]);
      state.markAsTouched();
      expect(errors()).toEqual([WtDraftErrorKind, ValidationRuleName.Required]);
    } finally {
      scope.destroy();
    }
  });

  it('reacts to dirty draft text changes when the message and committed value stay the same', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      formService.createForm({
        version: '1',
        fields: { quantity: { type: WtFieldType.Number, value: 2 } },
      });
      const hasError = computed(() => formService.hasError('quantity'));
      scope.requireField('quantity')().markAsDirty();
      engineService.setDraft('quantity', { text: '-', message: InvalidNumericDraftMessage });
      expect(hasError()).toBe(false);
      engineService.setDraft('quantity', { text: 'abc', message: InvalidNumericDraftMessage });
      expect(hasError()).toBe(true);
      expect(formService.getErrors('quantity')[0]?.message).toBe(InvalidNumericDraftMessage);
      engineService.setDraft('quantity', { text: '1e', message: InvalidNumericDraftMessage });
      expect(hasError()).toBe(false);
      expect(engineService.getValidationStatus()?.ready).toBe(false);
    } finally {
      scope.destroy();
    }
  });

  it('tracks localized dirty draft errors without creating field selectors on each read', () => {
    const localized = signal(true);
    const numericInput = (text: string) => (localized() ? text.replace('−', '-') : text);
    const scope = createFormScope([{ provide: WT_TEXT_RESOLVER, useValue: { numericInput } }]);
    const { engineService, formService } = scope;
    try {
      formService.createForm({
        version: '1',
        fields: { quantity: { type: WtFieldType.Number, value: 2 } },
      });
      scope.requireField('quantity')().markAsDirty();
      engineService.setDraft('quantity', { text: '−', message: InvalidNumericDraftMessage });
      const selectFieldSlice = vi.spyOn(engineService, 'selectFieldSlice');
      const errors = computed(() => formService.getErrors('quantity'));
      expect(errors()).toEqual([]);
      expect(formService.hasError('quantity')).toBe(false);
      localized.set(false);
      expect(errors()[0]?.message).toBe(InvalidNumericDraftMessage);
      expect(formService.hasError('quantity')).toBe(true);
      expect(selectFieldSlice).not.toHaveBeenCalled();
    } finally {
      scope.destroy();
    }
  });

  it('validates missing inputs as undefined and commits explicit writes matching the display', () => {
    const scope = createFormScope();
    const { engineService, formService } = scope;
    try {
      engineService.registerValidator('wasCleared', (value) => value === null);
      engineService.registerValidator('wasEdited', (value) => value !== undefined);
      formService.createForm({
        version: '1',
        fields: {
          consent: {
            type: WtFieldType.Checkbox,
            validations: [{ rule: ValidationRuleName.Required, message: 'Missing choice' }],
          },
          price: {
            type: WtFieldType.Number,
            precision: PrecisionMode.Decimal,
            validations: [{ rule: 'wasCleared', message: 'Not cleared' }],
          },
          note: {
            type: WtFieldType.Text,
            validations: [{ rule: 'wasEdited', message: 'Not edited' }],
          },
          untouched: { type: WtFieldType.Number },
        },
      });
      expect(formService.value()).toEqual({
        consent: false,
        price: null,
        note: '',
        untouched: null,
      });
      for (const path of ['consent', 'price', 'note']) {
        expect(scope.requireField(path)().invalid()).toBe(true);
      }
      expect(formService.valid()).toBe(false);
      expect(engineService.getValidationStatus()?.ready).toBe(false);
      formService.setFieldValue('consent', false);
      formService.setFieldValue('price', null);
      formService.setFieldValue('note', '');
      expect(engineService.exportState()?.values).toEqual({
        consent: false,
        price: null,
        note: '',
      });
      expect(formService.valid()).toBe(true);
      expect(engineService.getValidationStatus()?.ready).toBe(true);
      engineService.importState(
        { version: 1, schemaVersion: '1', values: {}, errors: {} },
        { applyDefaults: false },
      );
      expect(formService.valid()).toBe(false);
      expect(scope.requireField('consent')().invalid()).toBe(true);
      scope.requireField('note')().value.set('changed');
      expect(engineService.exportState()?.values).toEqual({ note: 'changed' });
    } finally {
      scope.destroy();
    }
  });

  it('reactively reports a visibility failure on an untouched editable field even while it stays hidden', () => {
    const scope = createFormScope();
    const { formService, engineService } = scope;
    formService.createForm({
      version: '1.0',
      fields: {
        divisor: { type: 'number', value: -1 },
        amount: {
          type: 'number',
          value: 5,
          visibility: { rule: '1 / divisor > 0', onHide: HiddenValueBehavior.Preserve },
        },
      },
    });
    const field = scope.requireField('amount');
    const hasError = computed(() => formService.hasError('amount'));
    const errors = computed(() => formService.getErrors('amount'));
    expect(field().hidden()).toBe(true);
    expect(hasError()).toBe(false);
    expect(errors()).toEqual([]);

    engineService.setValue('divisor', 0);
    const failure = engineService.getEngine()?.getVisibilityError('amount');
    expect(failure).toBeDefined();
    expect(field().hidden()).toBe(true);
    expect(field().touched()).toBe(false);
    expect(field().dirty()).toBe(false);
    expect(formService.valid()).toBe(false);
    expect(formService.status()).toBe('INVALID');
    expect(hasError()).toBe(true);
    expect(errors()).toEqual([{ kind: 'wtEval', message: failure?.message, fieldTree: field }]);

    for (const divisor of [-1, 1]) {
      engineService.setValue('divisor', divisor);
      expect(field().hidden()).toBe(divisor < 0);
      expect(hasError()).toBe(false);
      expect(errors()).toEqual([]);
      expect(formService.status()).toBe('VALID');
    }
    scope.destroy();
  });

  it('reports a computed field visibility failure until the visibility rule recovers', () => {
    const scope = createFormScope();
    const { formService, engineService } = scope;
    formService.createForm({
      version: '1.0',
      fields: {
        divisor: { type: 'number', value: 0 },
        total: {
          type: 'computed',
          rule: '42',
          visibility: { rule: '1 / divisor > 0', onHide: HiddenValueBehavior.Preserve },
        },
      },
    });
    const error = engineService.getEngine()?.getVisibilityError('total');
    expect(error).toBeDefined();
    expect(formService.hasField('total')).toBe(false);
    expect(formService.valid()).toBe(false);
    expect(formService.status()).toBe('INVALID');
    expect(formService.hasError('total')).toBe(true);
    type FormError = ReturnType<WtFormService['getErrors']>[number];
    expectTypeOf<{ kind: string }>().toMatchTypeOf<FormError>();
    expect(formService.getErrors('total')).toEqual([{ kind: 'wtEval', message: error?.message }]);

    for (const divisor of [-1, 1]) {
      engineService.setValue('divisor', divisor);
      expect(formService.isFieldVisibleSafe('total')).toBe(divisor > 0);
      expect(formService.hasError('total')).toBe(false);
      expect(formService.getErrors('total')).toEqual([]);
      expect(formService.valid()).toBe(true);
      expect(formService.status()).toBe('VALID');
    }
    scope.destroy();
  });

  it('should build a Signal Form FieldTree keyed by canonical paths including unpopulated editable fields', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        customerName: { type: 'text', value: 'Acme' },
        optionalNotes: { type: 'text' },
        optionalCount: { type: 'number' },
        address: {
          type: 'object',
          fields: {
            city: { type: 'text', value: 'NYC' },
            postalCode: { type: 'text' },
          },
        },
        computedLabel: {
          type: 'computed',
          rule: 'customerName',
        },
      },
    };

    const signalForm = scope.formService.createForm(schema);

    expect(scope.formService.getForm()).toBe(signalForm);
    expect(scope.formService.hasField('customerName')).toBe(true);
    expect(scope.formService.hasField('optionalNotes')).toBe(true);
    expect(scope.formService.hasField('optionalCount')).toBe(true);
    expect(scope.formService.hasField('address.city')).toBe(true);
    expect(scope.formService.hasField('address.postalCode')).toBe(true);
    expect(scope.formService.hasField('computedLabel')).toBe(false);

    expect(scope.requireField('customerName')().value()).toBe('Acme');
    expect(scope.requireField('optionalNotes')().value()).toBe('');
    expect(scope.requireField('optionalCount')().value()).toBeNull();
    expect(scope.requireField('address.city')().value()).toBe('NYC');
    expect(scope.requireField('address.postalCode')().value()).toBe('');
    expect(scope.formService.getControlName('items[0].quantity')).toBe('items_0___quantity');

    scope.destroy();
  });

  it('should perform two-way sync between Signal Form fields and WtEngineService and only dispatch changed values', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        price: { type: 'number', value: 10 },
        qty: { type: 'number', value: 3 },
        unchangedField: { type: 'text', value: 'keep' },
        total: { type: 'computed', rule: 'price * qty' },
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                name: { type: 'text', value: 'Default' },
                cost: { type: 'number', value: 5 },
              },
            },
          },
        },
      },
    };

    scope.formService.createForm(schema);
    expect(scope.formService.getFieldValue('total')).toBe(30);

    const dispatchedPaths: string[] = [];
    const origBatch = scope.engineService.batch.bind(scope.engineService);
    vi.spyOn(scope.engineService, 'batch').mockImplementation((fn) => {
      origBatch((dispatch) => {
        fn((cmd) => {
          dispatchedPaths.push(cmd.path);
          dispatch(cmd);
        });
      });
    });

    scope.requireField('price')().value.set(25);
    expect(scope.formService.getFieldValue('price')).toBe(25);
    expect(scope.formService.getFieldValue('total')).toBe(75);
    expect(dispatchedPaths).toEqual(['price']);

    // Engine structural changes dynamically add/remove Signal Form fields
    scope.engineService.appendItem('items', { name: 'Item 1', cost: 40 });
    expect(scope.formService.hasField('items[0].name')).toBe(true);
    expect(scope.formService.hasField('items[0].cost')).toBe(true);
    expect(scope.requireField('items[0].name')().value()).toBe('Item 1');
    expect(scope.requireField('items[0].cost')().value()).toBe(40);

    scope.engineService.removeItem('items', 0);
    expect(scope.formService.hasField('items[0].name')).toBe(false);
    expect(scope.formService.hasField('items[0].cost')).toBe(false);

    scope.destroy();
  });

  it('should enforce strict value > 0 validator, reject 0 and empty/null, accept 1, and surface schema message', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        quantity: {
          type: 'number',
          value: 1,
          validations: [{ rule: '  value > 0  ', message: 'Quantity must be greater than 0' }],
        },
      },
    };

    scope.formService.createForm(schema);
    const field = scope.requireField('quantity');

    expect(field().valid()).toBe(true);

    // 0 must be rejected (strict > 0, not >= 0)
    field().value.set(0);
    field().markAsTouched();
    expect(field().invalid()).toBe(true);
    expect(field().getError('wt')?.message).toBe('Quantity must be greater than 0');
    expect(field().getError('wtRange')?.message).toBe('Quantity must be greater than 0');
    expect(scope.formService.hasError('quantity')).toBe(true);
    expect(scope.formService.getErrors('quantity')[0]?.message).toBe(
      'Quantity must be greater than 0',
    );

    // "" and null must also be rejected
    field().value.set('' as unknown as number);
    expect(field().invalid()).toBe(true);
    expect(field().getError('wt')?.message).toBe('Quantity must be greater than 0');

    field().value.set(null);
    expect(field().invalid()).toBe(true);
    expect(field().getError('wt')?.message).toBe('Quantity must be greater than 0');

    // 1 must be accepted
    field().value.set(1);
    expect(field().valid()).toBe(true);
    expect(field().errors()).toEqual([]);

    scope.destroy();
  });

  it('should not mark field invalid for warning severity validations', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        discount: {
          type: 'number',
          value: 0.4,
          validations: [
            {
              rule: 'value <= 0.2',
              message: 'High discount requires manager review',
              severity: 'warning',
            },
          ],
        },
      },
    };

    scope.formService.createForm(schema);
    const field = scope.requireField('discount');
    expect(field().valid()).toBe(true);
    expect(field().errors()).toEqual([]);

    scope.destroy();
  });

  it('should resolve named collection $ref with setTransformOptions and build item fields with validators', () => {
    const scope = createFormScope();
    const lineItemSchema: NgWtSchema = {
      version: '1.0',
      fields: {
        description: {
          type: 'text',
          value: '',
          validations: [{ rule: 'required', message: 'Item description is required' }],
        },
        qty: {
          type: 'number',
          value: 1,
          validations: [{ rule: 'value > 0', message: 'Qty must be > 0' }],
        },
      },
    };

    scope.formService.setTransformOptions({
      schemaRegistry: { LineItem: lineItemSchema },
    });

    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        items: {
          type: 'collection',
          collection: { itemSchema: 'LineItem' },
        },
      },
    };

    scope.formService.createForm(schema);

    const resolvedUiSchema = scope.formService.getUiSchema();
    expect(typeof resolvedUiSchema?.fields.items?.collection?.itemSchema).toBe('object');
    expect(scope.engineService.getUiSchema()).toBe(resolvedUiSchema);

    scope.engineService.appendItem('items', { description: '', qty: 0 });

    const descField = scope.requireField('items[0].description');
    const qtyField = scope.requireField('items[0].qty');
    expect(descField).not.toBeNull();
    expect(qtyField).not.toBeNull();
    expect(descField().invalid()).toBe(true);
    expect(descField().errors()[0]?.message).toBe('Item description is required');
    expect(qtyField().invalid()).toBe(true);
    expect(qtyField().errors()[0]?.message).toBe('Qty must be > 0');

    scope.destroy();
  });

  it('should recompile engine and update Signal Form fields (including same-named fields) on dynamic schema swap', () => {
    const scope = createFormScope();
    const schemaA: NgWtSchema = {
      version: '1.0',
      fields: {
        firstField: { type: 'text', value: 'Hello' },
        sharedPrice: { type: 'number', value: 10 },
      },
    };
    const schemaB: NgWtSchema = {
      version: '2.0',
      fields: {
        secondField: { type: 'number', value: 42 },
        sharedPrice: {
          type: 'number',
          value: 99,
          validations: [{ rule: 'value >= 100', message: 'Min 100 in v2' }],
        },
      },
    };

    scope.formService.createForm(schemaA);
    expect(scope.formService.hasField('firstField')).toBe(true);
    expect(scope.formService.hasField('secondField')).toBe(false);
    expect(scope.requireField('sharedPrice')().value()).toBe(10);
    expect(scope.requireField('sharedPrice')().valid()).toBe(true);

    scope.formService.createForm(schemaB);
    expect(scope.formService.hasField('firstField')).toBe(false);
    expect(scope.formService.hasField('secondField')).toBe(true);
    expect(scope.formService.getFieldValue('secondField')).toBe(42);
    expect(scope.requireField('sharedPrice')().value()).toBe(99);
    expect(scope.requireField('sharedPrice')().invalid()).toBe(true);
    expect(scope.requireField('sharedPrice')().errors()[0]?.message).toBe('Min 100 in v2');

    scope.destroy();
  });

  it('should re-evaluate cross-field validations when a sibling dependency changes', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        price: { type: 'number', value: 100 },
        discount: {
          type: 'number',
          value: 80,
          validations: [{ rule: 'discount < price', message: 'Discount must be less than price' }],
        },
      },
    };

    scope.formService.createForm(schema);
    const priceField = scope.requireField('price');
    const discountField = scope.requireField('discount');

    expect(discountField().valid()).toBe(true);

    // Lowering price below discount invalidates discount field automatically
    priceField().value.set(50);
    expect(discountField().invalid()).toBe(true);
    expect(discountField().errors()[0]?.message).toBe('Discount must be less than price');

    // Raising price above discount makes discount valid again
    priceField().value.set(120);
    expect(discountField().valid()).toBe(true);

    scope.destroy();
  });

  it('rechecks the readonly policy when the field type changes at the same path', () => {
    const scope = createFormScope();
    const { formService } = scope;
    const text: NgWtSchema = {
      version: '1',
      fields: { field: { type: WtFieldType.Text, value: 'x' } },
    };
    try {
      formService.setReadonly(true);
      formService.createForm(text);
      expect(scope.requireField('field')().disabled()).toBe(false);
      formService.createForm({
        version: '2',
        fields: { field: { type: WtFieldType.Checkbox, value: true } },
      });
      expect(scope.requireField('field')().disabled()).toBe(true);
      scope.engineService.compile(text);
      expect(scope.requireField('field')().disabled()).toBe(false);
    } finally {
      scope.destroy();
    }
  });

  it('should track readonly and disabled state on Signal Form fields', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        customerName: { type: 'text', value: 'Acme' },
      },
    };
    scope.formService.createForm(schema);
    const field = scope.requireField('customerName');

    expect(scope.formService.isReadonly()).toBe(false);
    expect(field().readonly()).toBe(false);
    scope.formService.setReadonly(true);
    expect(scope.formService.isReadonly()).toBe(true);
    expect(field().readonly()).toBe(true);
    scope.formService.setReadonly(false);
    expect(scope.formService.isReadonly()).toBe(false);
    expect(field().readonly()).toBe(false);

    expect(scope.formService.isDisabled()).toBe(false);
    expect(field().disabled()).toBe(false);
    scope.formService.setDisabled(true);
    expect(scope.formService.isDisabled()).toBe(true);
    expect(field().disabled()).toBe(true);
    expect(scope.formService.status()).toBe('DISABLED');

    scope.destroy();
  });

  it('should completely isolate two separate provideWtForm() injector scopes', () => {
    const scopeA = createFormScope();
    const scopeB = createFormScope();

    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        customerName: { type: 'text', value: 'Initial' },
      },
    };

    scopeA.formService.createForm(schema);
    scopeB.formService.createForm(schema);

    scopeA.requireField('customerName')().value.set('Customer A');

    expect(scopeA.formService.getFieldValue('customerName')).toBe('Customer A');
    expect(scopeB.formService.getFieldValue('customerName')).toBe('Initial');
    expect(scopeB.requireField('customerName')().value()).toBe('Initial');

    scopeA.destroy();
    scopeB.destroy();
  });

  it('should populate engineService.getUiSchema() and resolveUiField() after formService.createForm()', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        customerName: { type: 'text', value: 'Acme', ui: { label: 'Customer Name' } },
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                description: { type: 'text', value: '', ui: { label: 'Line Item' } },
              },
            },
          },
        },
      },
    };

    scope.formService.createForm(schema);

    expect(scope.engineService.getUiSchema()).toBeDefined();
    expect(scope.engineService.getUiSchema()).toBe(scope.formService.getUiSchema());
    expect(scope.engineService.resolveUiField('customerName')?.ui?.label).toBe('Customer Name');
    expect(scope.engineService.resolveUiField('items[0].description')?.ui?.label).toBe('Line Item');

    scope.destroy();
  });

  it('should register DestroyRef teardown when created through provideWtForm() factory providers', () => {
    const injector = createTestInjector(provideWtForm());
    const destroyRef = injector.get(DestroyRef);
    const registeredCallbacks: Array<() => void> = [];
    const origOnDestroy = destroyRef.onDestroy.bind(destroyRef);
    vi.spyOn(destroyRef, 'onDestroy').mockImplementation((cb) => {
      registeredCallbacks.push(cb);
      return origOnDestroy(cb);
    });

    try {
      const engineService = injector.get(WtEngineService);
      const countBeforeForm = registeredCallbacks.length;
      const formService = injector.get(WtFormService);
      expect(registeredCallbacks.length).toBe(countBeforeForm + 1);

      const formDestroyCallback = registeredCallbacks.at(-1);
      expect(formDestroyCallback).toBeDefined();

      formService.createForm({
        version: '1.0',
        fields: {
          customerName: { type: 'text', value: 'Acme' },
        },
      });
      expect(formService.value()['customerName']).toBe('Acme');

      // Invoke only the DestroyRef callback registered by WtFormService (simulating component NodeInjector teardown)
      formDestroyCallback?.();

      // Engine updates after DestroyRef teardown must no longer sync into the destroyed form service
      engineService.setValue('customerName', 'Updated After Destroy');
      expect(formService.value()['customerName']).toBe('Acme');

      // Calling ngOnDestroy again stays idempotent
      expect(() => formService.ngOnDestroy()).not.toThrow();
    } finally {
      injector.destroy();
    }
  });

  it('reuses cached schema across value edits and refreshes only when compiled schema changes', () => {
    const scope = createFormScope();
    const schema: NgWtSchema = {
      version: '1.0',
      fields: {
        price: {
          type: WtFieldType.Number,
          value: 10,
          validations: [{ rule: 'value > 0', message: 'Positive' }],
        },
        note: { type: WtFieldType.Text },
        items: {
          type: WtFieldType.Collection,
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                qty: { type: WtFieldType.Number, value: 1 },
              },
            },
          },
        },
      },
    };

    scope.formService.createForm(schema);
    const engine = scope.engineService.getEngine();
    expect(engine).not.toBeNull();
    if (!engine) return;
    const getSchemaSpy = vi.spyOn(engine, 'getSchema');

    // Repeated cached schema reads and hot-path keystrokes must not invoke engine.getSchema()
    scope.engineService.getCachedSchema();
    scope.formService.setFieldValue('price', 25);
    scope.formService.setFieldValue('note', 'hello');
    scope.formService.setFieldValue('price', -5);
    expect(scope.formService.getErrors('price')).toHaveLength(2);
    expect(getSchemaSpy).toHaveBeenCalledTimes(0);

    // Structural collection mutation bumps schemaRevision and refreshes cache once
    scope.engineService.appendItem('items', { qty: 3 });
    expect(scope.engineService.getCachedSchema()['items[0].qty']).toBeDefined();
    expect(getSchemaSpy).toHaveBeenCalledTimes(1);
    expect(scope.formService.value()['items[0].qty']).toBe(3);
    expect(getSchemaSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps form status disabled and invalid after engine destruction', () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: {
        email: {
          type: WtFieldType.Text,
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Email required' }],
        },
      },
    });
    expect(scope.formService.status()).toBe('INVALID');
    expect(scope.formService.valid()).toBe(false);

    scope.engineService.ngOnDestroy();

    expect(scope.formService.status()).toBe('DISABLED');
    expect(scope.formService.valid()).toBe(false);
    expect(scope.formService.invalid()).toBe(false);
  });

  it('tracks collection field availability reactively in getField/hasField and syncs flat WtSchema edits', () => {
    const scope = createFormScope();
    scope.formService.createForm({
      version: '1.0',
      fields: {
        items: {
          type: WtFieldType.Collection,
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                qty: { type: WtFieldType.Number, value: 2 },
              },
            },
          },
        },
      },
    });

    const hasFirstRowQty = computed(() => scope.formService.hasField('items[0].qty'));
    expect(hasFirstRowQty()).toBe(false);

    scope.engineService.appendItem('items', { qty: 5 });
    expect(hasFirstRowQty()).toBe(true);

    scope.engineService.removeItem('items', 0);
    expect(hasFirstRowQty()).toBe(false);

    // Recompiling directly with a flat WtSchema clears uiSchema; subsequent engine edits must still sync.
    scope.engineService.compile({
      amount: { value: 10 },
      total: { rule: 'amount * 2' },
    });
    expect(scope.formService.value()['amount']).toBe(10);

    scope.engineService.setValue('amount', 25);
    expect(scope.formService.value()['amount']).toBe(25);
    expect(scope.engineService.getValue('total')).toBe(50);
  });
});
