import '@angular/compiler';
import { computed } from '@angular/core';
import {
  AsyncValidationService,
  AuthoringSchema,
  CommandType,
  WtProtocolError,
  WtSchema,
  ErrorCode,
  EngineHistory,
  HiddenValueBehavior,
  PrecisionMode,
  TimeZone,
} from '@welltaut/core';
import { assert, describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import { createWtNumericEditor } from '../../src/numeric-editor';
import { WtEngineService, provideWtEngine, provideWtEngineOptions } from '../../src/services/wt-engine.service';
import { createTestInjector } from '../helpers/test-injector';

describe('WtEngineService', () => {
  let service: WtEngineService;

  beforeEach(() => {
    service = new WtEngineService();
  });

  it('returns the batch result and preserves draft mode unless explicitly overridden', () => {
    service.compile({ amount: { precision: PrecisionMode.Decimal, value: '1.25' } });
    const draft = { text: '1.2.', message: 'Invalid', canonical: true };
    expect(
      service.batch(() => {
        service.setDraft('amount', draft);
        return 42;
      }),
    ).toBe(42);
    const amount = service.selectFieldSlice('amount');
    expect(amount().draft?.canonical).toBe(true);
    service.setDraft('amount', draft, false);
    expect(amount().draft?.canonical).toBeFalsy();
  });

  it('restores canonical mode on nested rollback and follows a replacement draft', () => {
    service.compile({ amount: { precision: PrecisionMode.Decimal, value: '1.25' } });
    service.batch(() => {
      service.setDraft('amount', { text: '1.2.', message: 'Invalid' }, true);
      expect(() =>
        service.batch(() => {
          service.setDraft('amount', undefined);
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
    });
    const editor = createWtNumericEditor(service, 'amount', {
      normalize: (text) => text.replace(/\./g, '').replace(',', '.'),
    });
    editor.input('1.25');
    expect(service.getValue('amount')).toBe('1.25');
    editor.input('1.2.');
    service.setDraft('amount', { text: '1.234,', message: 'Invalid' }, false);
    editor.input('1.234');
    expect(service.getValue('amount')).toBe('1234');
  });

  afterEach(() => {
    service.ngOnDestroy();
  });

  it('should support selectBoolean() and O(1) selectFieldSlice() with zero unrelated recomputations', async () => {
    service.compile({
      flag: { value: true },
      other: { value: 'a' },
      target: { value: 10 },
    });

    const flag = service.selectBoolean('flag', false);
    const missingFlag = service.selectBoolean('absent', true);
    expect(flag()).toBe(true);
    expect(missingFlag()).toBe(true);

    service.setValue('flag', false);
    expect(flag()).toBe(false);

    const targetSlice = service.selectFieldSlice('target');
    let downstreamRuns = 0;
    const derived = computed(() => {
      downstreamRuns += 1;
      const slice = targetSlice();
      return `${String(slice.value)}:${String(slice.isValid)}:${slice.error ?? ''}`;
    });

    expect(derived()).toBe('10:true:');
    expect(downstreamRuns).toBe(1);

    // Editing unrelated fields must trigger zero downstream recomputations
    service.setValue('other', 'b');
    service.setValue('flag', true);
    expect(derived()).toBe('10:true:');
    expect(downstreamRuns).toBe(1);

    // Editing the target field updates once
    service.setValue('target', 25);
    expect(derived()).toBe('25:true:');
    expect(downstreamRuns).toBe(2);

    // Async validation settlement on target updates selectFieldSlice reactively
    const validation = service.getValidation();
    assert.isOk(validation);
    const asyncValidation = new AsyncValidationService(validation, { debounceMs: 1 });
    asyncValidation.registerAsyncValidator('target', async () => ({
      path: 'target',
      valid: false,
      message: 'Too high',
    }));
    await asyncValidation.validateAsync('target', 25);
    expect(derived()).toBe('25:false:Too high');
    expect(downstreamRuns).toBe(3);
    asyncValidation.destroy();
  });

  it('notifies only the edited field when rejected text changes with the same issue', () => {
    service.compile({ amount: { value: 10 }, unrelated: { value: 0 } });
    const validation = service.getValidation();
    if (!validation) throw new Error('Expected a compiled validation');
    const readSlice = vi.spyOn(validation, 'getFieldSlice');
    const amount = service.selectFieldSlice('amount');
    const unrelated = service.selectFieldSlice('unrelated');
    const editor = createWtNumericEditor(service, () => 'amount');

    editor.input('1e');
    expect(amount().draft?.text).toBe('1e');
    const other = unrelated();
    const version = service.version();
    readSlice.mockClear();

    editor.input('1e-');
    expect(amount().draft?.text).toBe('1e-');
    expect(unrelated()).toBe(other);
    expect(readSlice).not.toHaveBeenCalledWith('unrelated');
    expect(service.version()).toBe(version);
  });

  it('resets valid focused text after same-value writes, undo, redo and import', () => {
    service.compile({
      amount: { precision: PrecisionMode.Decimal, value: '10' },
      other: { value: 0 },
    });
    const engine = service.getEngine();
    if (!engine) throw new Error('Expected a compiled engine');
    const history = new EngineHistory(engine);
    history.attach();
    const editor = createWtNumericEditor(service, () => 'amount');

    editor.input('10.00');
    expect(editor.text()).toBe('10.00');
    expect(history.canUndo()).toBe(false);
    const version = service.version();
    service.setValue('amount', '10');
    expect(editor.text()).toBe('10');
    expect(service.version()).toBe(version);

    service.setValue('other', 2);
    editor.input('10.00');
    expect(history.undo()).toBe(true);
    expect(editor.text()).toBe('10');
    editor.input('10.00');
    expect(history.redo()).toBe(true);
    expect(editor.text()).toBe('10');
    editor.input('10.00');
    engine.importState(engine.exportState());
    expect(editor.text()).toBe('10');
  });

  it('preserves the latest rejected text across editors and clears it when hidden', () => {
    service.compile({
      show: { value: true },
      amount: {
        precision: PrecisionMode.Decimal,
        value: null,
        visibility: { rule: 'show', onHide: HiddenValueBehavior.Omit },
      },
    });
    const editor = createWtNumericEditor(service, () => 'amount');
    editor.input('1e');
    editor.input('1e-');
    const restored = createWtNumericEditor(service, () => 'amount');
    expect(restored.text()).toBe('1e-');
    service.setValue('show', false);
    service.setValue('show', true);
    expect(restored.text()).toBe('');
    expect(restored.draft()).toBeUndefined();
  });

  it('accepts a literal editor path and normalizes surrounding numeric whitespace', () => {
    service.compile({ amount: { value: 0 } });
    const editor = createWtNumericEditor(service, 'amount');
    editor.input(' 42 ');
    expect(service.getValue('amount')).toBe(42);
    expect(editor.text()).toBe(' 42 ');
    editor.blur();
    expect(editor.text()).toBe('42');
    editor.input('   ');
    expect(service.getValue('amount')).toBeNull();
    expect(editor.draft()).toBeUndefined();
  });

  it('keeps raw text and the caller issue when a parsed value is rejected by the commit', () => {
    service.compile({ amount: { value: 10 } });
    const editor = createWtNumericEditor(service, () => 'amount', {
      issue: () => ({ code: 'invalidAmount', message: 'Invalid amount' }),
      commit: () => {
        throw new WtProtocolError(ErrorCode.InvalidCommand, 'Commit rejected');
      },
    });
    editor.input('11.00');
    expect(editor.text()).toBe('11.00');
    expect(editor.draft()).toEqual({
      text: '11.00',
      code: 'invalidAmount',
      message: 'Invalid amount',
    });
    expect(service.getValue('amount')).toBe(10);
    expect(service.getValidationStatus()?.ready).toBe(false);
  });

  it('forwards queued dispatch failures from the provided engine', () => {
    const onQueuedDispatchError = vi.fn();
    const injector = createTestInjector([
      ...provideWtEngine({ a: { value: 1 }, b: { rule: 'a * 2' } }),
      provideWtEngineOptions({ onQueuedDispatchError }),
    ]);
    try {
      const provided = injector.get(WtEngineService);
      const engine = provided.getEngine();
      assert(engine);
      const invalid = { type: CommandType.SetValue, path: 'b', payload: 7 } as const;
      const stop = engine.subscribe(() => {
        stop();
        provided.dispatch(invalid);
        provided.setValue('a', 7);
      });
      provided.setValue('a', 2);
      expect(onQueuedDispatchError).toHaveBeenCalledExactlyOnceWith(
        invalid,
        expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
      );
      expect(provided.getValue('b')).toBe(14);
    } finally {
      injector.destroy();
    }
  });

  it('should forward EngineOptions via provideWtEngine(), provideWtEngineOptions(), and compile()', () => {
    const traces: string[] = [];
    let nextId = 1;
    const fixedClock = () => Date.parse('2026-06-15T12:00:00Z');
    const schema: WtSchema = {
      a: { value: 0.1 },
      b: { value: 0.2 },
      sum: { rule: 'a + b' },
      asOf: { rule: 'TODAY()' },
    };

    const injector = createTestInjector([
      ...provideWtEngine(schema, {
        engineOptions: {
          defaultPrecision: PrecisionMode.Decimal,
          clock: fixedClock,
          timeZone: TimeZone.Utc,
          idGenerator: () => `tx-${nextId++}`,
          onTrace: (event) => traces.push(event.transactionId),
        },
      }),
    ]);

    try {
      const provided = injector.get(WtEngineService);
      expect(provided.getValue('sum')).toBe('0.3');
      expect(provided.getValue('asOf')).toBe('2026-06-15');

      provided.setValue('a', 0.2);
      expect(provided.getValue('sum')).toBe('0.4');
      expect(traces).toContain('tx-1');
    } finally {
      injector.destroy();
    }

    const defaultOptionsInjector = createTestInjector([
      ...provideWtEngine(),
      provideWtEngineOptions({
        defaultPrecision: PrecisionMode.Decimal,
        clock: fixedClock,
        timeZone: TimeZone.Utc,
      }),
    ]);

    try {
      const provided = defaultOptionsInjector.get(WtEngineService);
      provided.compile(schema);
      expect(provided.getValue('sum')).toBe('0.3');
      expect(provided.getValue('asOf')).toBe('2026-06-15');

      // Per-call engineOptions override DI defaults while preserving unspecified keys
      provided.compile(schema, {
        engineOptions: { defaultPrecision: PrecisionMode.Standard },
      });
      expect(provided.getValue('sum')).toBe(0.1 + 0.2);
      expect(provided.getValue('asOf')).toBe('2026-06-15');
    } finally {
      defaultOptionsInjector.destroy();
    }
  });

  it('keeps prior compiled engine and signals intact when recompile fails', () => {
    const serviceInjector = createTestInjector([...provideWtEngine()]);
    try {
      const provided = serviceInjector.get(WtEngineService);
      provided.compile(
        {
          price: { value: 25 },
          qty: { value: 2 },
          total: { rule: 'price * qty' },
        },
        { schemaVersion: 'v1' },
      );

      provided.setValue('qty', 3);
      expect(provided.getValue('total')).toBe(75);
      const totalSignal = provided.selectNumber('total');
      expect(totalSignal()).toBe(75);

      expect(() =>
        provided.compile(
          {
            broken: { rule: 'price +' },
          },
          { schemaVersion: 'v2-bad' },
        ),
      ).toThrow();

      expect(provided.isCompiled()).toBe(true);
      expect(provided.exportState()?.schemaVersion).toBe('v1');
      expect(totalSignal()).toBe(75);

      provided.setValue('price', 30);
      expect(provided.getValue('total')).toBe(90);
      expect(totalSignal()).toBe(90);
    } finally {
      serviceInjector.destroy();
    }
  });

  it('should deeply freeze cached schema and UI schema without freezing caller input', () => {
    expect(Object.isFrozen(service.getCachedSchema())).toBe(true);
    expect(Object.isFrozen(service.getState())).toBe(true);

    const options = [{ label: 'Standard', value: 'std' }];
    const callerSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        tier: {
          type: 'select',
          value: 'std',
          ui: { label: 'Tier', options },
        },
        tags: {
          type: 'text',
          value: ['a'],
          ui: { label: 'Tags' },
        },
      },
    };

    service.compile(callerSchema);

    const cachedSchema = service.getCachedSchema();
    const uiSchema = service.getUiSchema();
    const tierUi = service.resolveUiField('tier');

    expect(Object.isFrozen(cachedSchema)).toBe(true);
    expect(Object.isFrozen(cachedSchema['tags'])).toBe(true);
    expect(Object.isFrozen(cachedSchema['tags']?.value)).toBe(true);
    expect(Object.isFrozen(uiSchema)).toBe(true);
    expect(Object.isFrozen(uiSchema?.fields)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options?.[0])).toBe(true);

    expect(Object.isFrozen(callerSchema)).toBe(false);
    expect(Object.isFrozen(options)).toBe(false);
    expect(Object.isFrozen(options[0])).toBe(false);

    expect(service.resolveUiField('toString')).toBeUndefined();
    expect(service.resolveUiField('__proto__')).toBeUndefined();

    const compiledState = service.getState();
    expect(Object.isFrozen(compiledState)).toBe(true);
    const tagsNode = compiledState['tags'] as { kind?: string; value?: unknown } | undefined;
    expect(Object.isFrozen(tagsNode)).toBe(true);
    expect(Object.isFrozen(tagsNode?.value)).toBe(true);
  });

  it('exposes updated uiSchema and compiledSourceSchema during same-engine compile listeners and restores on failure', () => {
    const firstSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        price: { type: WtFieldType.Number, value: 10, ui: { label: 'Initial Price' } },
      },
    };
    const secondSchema: AuthoringSchema = {
      version: '2.0',
      fields: {
        price: { type: WtFieldType.Number, value: 20, ui: { label: 'Updated Price' } },
      },
    };
    const brokenSchema: AuthoringSchema = {
      version: '3.0',
      fields: {
        broken: { type: WtFieldType.Computed, rule: 'price +' },
      },
    };

    service.compile(firstSchema);
    const engine = service.getEngine();
    assert.isOk(engine);

    const observed: Array<{
      label: string | undefined;
      source: WtSchema | AuthoringSchema | undefined;
    }> = [];
    const unsubscribe = engine.subscribeToCompiles(() => {
      observed.push({
        label: service.resolveUiField('price')?.ui?.label,
        source: service.getCompiledSourceSchema(),
      });
    });

    service.compile(secondSchema);
    expect(observed).toEqual([{ label: 'Updated Price', source: secondSchema }]);

    expect(() => service.compile(brokenSchema)).toThrow();
    expect(service.resolveUiField('price')?.ui?.label).toBe('Updated Price');
    expect(service.getCompiledSourceSchema()).toBe(secondSchema);

    unsubscribe();
  });
});
