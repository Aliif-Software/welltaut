import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { subscribeToDraftChanges, subscribeToEditReset } from '../src/adapter';
import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  InvalidNumericDraftMessage,
  ValidationRuleName,
} from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { WtSchema, HiddenValueBehavior, PrecisionMode, SetValueCommand } from '../src/core/model';
import { AsyncValidationService, createUniqueValidator } from '../src/validation/async-validation';
import { WtValidation, type ValidationResult } from '../src/validation/wt-validation';

describe('WtValidation', () => {
  let engine: WtEngine;
  let validation: WtValidation;

  beforeEach(() => {
    engine = new WtEngine();
    validation = new WtValidation(engine);
  });

  afterEach(() => {
    validation.destroy();
    engine.destroy();
  });

  it.each([true, false])(
    'keeps checks started by a compile listener (subscribed before the async service: %s)',
    async (subscribeFirst) => {
      const path = 'name';
      const schema = { [path]: { value: 'Ada' } };
      engine.compile(schema);
      const check = () => service.validateAsync(path, 'Ada');
      if (subscribeFirst) engine.subscribeToCompiles(check);
      const service = new AsyncValidationService(validation, { debounceMs: 0 });
      if (subscribeFirst === false) engine.subscribeToCompiles(check);
      const reject = vi.fn(async () => ({ path, valid: false, message: 'Taken' }));
      service.registerAsyncValidator(path, reject);
      const stale = service.validateAsync(path, 'Grace');
      engine.compile(schema);
      expect(service.getPendingPaths()).toEqual([path]);
      expect((await stale).valid).toBe(true);
      const summary = await validation.getValidationSummary();
      expect(reject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: 'Ada' }));
      expect(summary.ready).toBe(false);
      expect(summary.errorsByPath[path]).toEqual(['Taken']);
    },
  );

  it('treats a thrown cancellation message as an error while the request is current', async () => {
    engine.compile({ name: { value: 'Ada' } });
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    service.registerAsyncValidator('name', async () => {
      throw new Error('Validation superseded');
    });
    const result = await service.validateAsync('name', 'Ada');
    expect(result.valid).toBe(false);
    expect(result.errors[0]?.message).toContain('Validation superseded');
    expect((await validation.getValidationSummary()).ready).toBe(false);
  });

  it('does not retain adapter listeners registered after disposal', () => {
    validation.destroy();
    const stopDrafts = subscribeToDraftChanges(validation, vi.fn());
    const stopReset = subscribeToEditReset(validation, 'amount', vi.fn());

    expect(validation['draftListeners'].size).toBe(0);
    expect(validation['editResetListeners'].size).toBe(0);
    stopDrafts();
    stopReset();
  });

  it.each([
    { kind: FieldMetadataKey.Value, abort: true },
    { kind: FieldMetadataKey.Visibility, abort: true },
    { kind: FieldMetadataKey.Value, abort: false },
    { kind: FieldMetadataKey.Visibility, abort: false },
  ])(
    'discards staged $kind after an inner structural rollback (outer abort $abort)',
    ({ kind, abort }) => {
      engine.compile({
        show: { value: true },
        code: { value: '' },
        check: {
          value: 1,
          visibility: { rule: 'show', onHide: HiddenValueBehavior.Preserve },
          validations: [{ rule: 'LEN(code) > 0', message: 'Missing' }],
        },
        other: { value: 1 },
      });
      expect(validation.validateField('check').valid).toBe(false);
      const transact = () =>
        engine.batch((send) => {
          send(
            kind === FieldMetadataKey.Value
              ? { type: CommandType.SetValue, path: 'code', payload: 'staged' }
              : { type: CommandType.SetValue, path: 'show', payload: false },
          );
          expect(() =>
            engine.batch((inner) => {
              inner({ type: CommandType.PatchMetadata, path: 'other', payload: { rule: '2 + 3' } });
              throw new Error('inner abort');
            }),
          ).toThrow('inner abort');
          expect(validation.validateField('check').valid).toBe(true);
          if (abort) throw new Error('outer abort');
          send(
            kind === FieldMetadataKey.Value
              ? { type: CommandType.SetValue, path: 'code', payload: '' }
              : { type: CommandType.SetValue, path: 'show', payload: true },
          );
          expect(validation.validateField('check').valid).toBe(false);
        });
      if (abort) expect(transact).toThrow('outer abort');
      else transact();
      expect(engine.isFieldVisible('check')).toBe(true);
      expect(engine.exportState().values.code).toBe('');
      expect(validation.validateField('check').valid).toBe(false);
      expect(validation.getValidationStatus().ready).toBe(false);
    },
  );

  it('invalidates validators through an unchanged null when input precision changes', () => {
    engine.compile({
      rate: { value: null },
      derived: { rule: 'rate' },
      again: { rule: 'derived' },
      check: {
        value: true,
        validations: [{ rule: 'IS_NULL(again) && 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
    });
    expect(validation.validateField('check').valid).toBe(false);
    for (const precision of [PrecisionMode.Decimal, PrecisionMode.Standard]) {
      engine.dispatch({ type: CommandType.PatchMetadata, path: 'rate', payload: { precision } });
      expect(engine.exportState().values.again).toBeNull();
      expect(validation.validateField('check').valid).toBe(precision === PrecisionMode.Decimal);
    }
  });

  it.each([true, false])(
    'compares validator replacements only against restored values on rollback (previously valid %s)',
    (valid) => {
      validation.registerValidator('accept', () => valid);
      engine.compile({
        code: { value: 'saved', validations: [{ rule: 'accept', message: 'Rejected' }] },
      });
      const events: string[] = [];
      validation.subscribeToValidations((results) => events.push(`result ${results[0]?.valid}`));
      validation.subscribeToValidationStatus(() =>
        events.push(`status ${validation.getValidationStatus().ready}`),
      );
      expect(() =>
        engine.batch((send) => {
          send({ type: CommandType.SetValue, path: 'code', payload: 'bad' });
          validation.registerValidator('accept', () => false);
          validation.registerValidator('accept', (value) => value === 'saved');
          expect(events).toEqual([]);
          throw new Error('abort');
        }),
      ).toThrow('abort');
      expect(events).toEqual(valid ? [] : ['result true', 'status true']);
      expect(validation.validateField('code').valid).toBe(true);
      expect(validation.validateFieldValue('code', 'bad').valid).toBe(false);
    },
  );

  it.each([true, false])(
    'publishes one committed validator snapshot (value change %s)',
    (write) => {
      validation.registerValidator('accept', () => true);
      engine.compile({
        code: { value: 'saved', validations: [{ rule: 'accept', message: 'Rejected' }] },
      });
      const events: string[] = [];
      validation.subscribeToValidations((results) => events.push(`result ${results[0]?.valid}`));
      validation.subscribeToValidationStatus(() =>
        events.push(`status ${validation.getValidationStatus().ready}`),
      );
      engine.batch((send) => {
        if (write) send({ type: CommandType.SetValue, path: 'code', payload: 'changed' });
        validation.registerValidator('accept', (value) => value !== (write ? 'changed' : 'saved'));
        expect(events).toEqual([]);
      });
      expect(events).toEqual(['result false', 'status false']);
    },
  );

  it.each([true, false])(
    'settles validator replacements on preview exit even when a derivation throws (abort %s)',
    (abort) => {
      validation.registerValidator('accept', () => true);
      engine.registerPlugin({
        name: 'replace-validator',
        init: () => {},
        onDestroy: () => {},
        deriveCommands: () => {
          validation.registerValidator('accept', (value) => value === 'preview');
          if (abort) throw new Error('abort preview');
          return [];
        },
      });
      engine.compile({
        code: { value: 'saved', validations: [{ rule: 'accept', message: 'Rejected' }] },
      });
      const events: Array<{ valid: boolean | undefined; inTransaction: boolean }> = [];
      validation.subscribeToValidations((results) =>
        events.push({ valid: results[0]?.valid, inTransaction: engine.isInTransaction() }),
      );
      const status = vi.fn();
      validation.subscribeToValidationStatus(status);
      const preview = () =>
        engine.preview([
          { type: CommandType.PatchMetadata, path: 'code', payload: { validations: [] } },
          { type: CommandType.SetValue, path: 'code', payload: 'preview' },
        ]);
      if (abort) expect(preview).toThrow('abort preview');
      else preview();
      expect(events).toEqual([{ valid: false, inTransaction: false }]);
      expect(validation.validateField('code').valid).toBe(false);
      expect(validation.validateFieldValue('code', 'preview').valid).toBe(true);
      if (abort) {
        expect(() =>
          engine.batch(() => {
            throw new Error('abort batch');
          }),
        ).toThrow('abort batch');
      } else {
        engine.batch(() => {});
      }
      expect(events).toHaveLength(1);
      expect(status).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a silent batch silent when the final replacement yields the same validations', () => {
    validation.registerValidator('accept', (value) => value === 'saved');
    engine.compile({
      code: { value: 'saved', validations: [{ rule: 'accept', message: 'Rejected' }] },
      other: { value: 'bad', validations: [{ rule: 'accept', message: 'Rejected' }] },
    });
    const results = vi.fn();
    const status = vi.fn();
    validation.subscribeToValidations(results);
    validation.subscribeToValidationStatus(status);
    const revision = validation.getValidationStatusRevision();
    engine.batch(() => {
      validation.registerValidator('accept', () => false);
      validation.registerValidator('accept', (value) => value !== 'bad');
    });
    expect(results).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(validation.getValidationStatusRevision()).toBe(revision);
    expect(validation.validateFieldValue('code', 'new').valid).toBe(true);

    engine.batch((send) => {
      validation.registerValidator('accept', (value) => value !== 'bad');
      send({ type: CommandType.PatchMetadata, path: 'other', payload: { validations: [] } });
    });
    expect(results).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledTimes(1);
    expect(validation.validateField('other').valid).toBe(true);
  });

  it('retains a new validator after a nested rollback and publishes at the outer commit', () => {
    engine.compile({
      code: { value: 'A', validations: [{ rule: 'accept', message: 'Rejected' }] },
    });
    const results = vi.fn();
    validation.subscribeToValidations(results);
    engine.batch(() => {
      expect(() =>
        engine.batch((send) => {
          send({ type: CommandType.PatchMetadata, path: 'code', payload: { value: 'B' } });
          validation.registerValidator('accept', (value) => value === 'A');
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
      expect(results).not.toHaveBeenCalled();
    });
    expect(results).toHaveBeenCalledTimes(1);
    expect(validation.validateField('code').valid).toBe(true);
  });

  it('registers a validator group atomically and publishes its final results once', () => {
    validation.registerValidators([
      ['first', () => true],
      ['second', () => true],
    ]);
    engine.compile({
      a: { value: 1, validations: [{ rule: 'first', message: 'First' }] },
      b: { value: 2, validations: [{ rule: 'second', message: 'Second' }] },
    });
    const events: boolean[][] = [];
    validation.subscribeToValidations((results) => events.push(results.map((r) => r.valid)));
    const status = vi.fn();
    validation.subscribeToValidationStatus(status);
    expect(() =>
      validation.registerValidators([
        ['first', () => false],
        [' ', () => false],
      ]),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidValidatorName }));
    expect(validation.validateFieldValue('a', 1).valid).toBe(true);
    expect(events).toEqual([]);
    validation.registerValidators([
      ['first', () => true],
      ['second', () => false],
      [' first ', () => false],
    ]);
    expect(events).toEqual([[false, false]]);
    expect(status).toHaveBeenCalledTimes(1);
  });

  it('publishes changed named validators to result subscribers before status subscribers', () => {
    validation.registerValidator('accept', () => true);
    engine.compile({
      code: { value: 'A', validations: [{ rule: 'accept', message: 'Rejected' }] },
    });
    const events: string[] = [];
    validation.subscribeToValidations((results) => events.push(`result ${results[0]?.valid}`));
    validation.subscribeToValidationStatus(() =>
      events.push(`status ${validation.getValidationStatus().ready}`),
    );
    events.length = 0;
    validation.registerValidator('accept', () => false);
    validation.registerValidator(' accept ', () => false);
    expect(events).toEqual(['result false', 'status false']);
  });

  it('clears stale calculation failures when a patch removes the rule', async () => {
    engine.compile({
      missing: { rule: '1 / 0' },
      fallback: { rule: '1 / 0', value: 4 },
      explicit: { rule: '1 / 0' },
    });
    expect(validation.getValidationStatus().ready).toBe(false);
    for (const path of ['missing', 'fallback', 'explicit']) {
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path,
        payload: { rule: undefined, ...(path === 'explicit' ? { value: 2 } : {}) },
      });
    }
    expect(engine.getBlackboard().get('missing')).toBeUndefined();
    expect(engine.exportState().values).toEqual({ fallback: 4, explicit: 2 });
    expect((await validation.getValidationSummary()).ready).toBe(true);
  });

  it('invalidates settled and pending async checks on same-value ad-hoc row replacement', async () => {
    engine.compile({ rows: { collection: { itemSchema: {} } } });
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    const path = 'rows[0].code';
    const field = { type: CommandType.PatchMetadata, path, payload: { value: 'A' } } as const;
    const replace = () =>
      engine.execute([{ type: CommandType.RemoveItem, path: 'rows', index: 0 }, field]);
    engine.dispatch(field);
    service.registerAsyncValidator(path, async () => ({ path, valid: false }));
    await service.validateAsync(path, 'A');
    expect(validation.getValidationStatus().ready).toBe(false);
    const key = engine.getCollectionRowKey('rows', 0);
    replace();
    expect(engine.getCollectionRowKey('rows', 0)).not.toBe(key);
    expect(validation.getValidationStatus().issues).toEqual([]);
    const pending = service.validateAsync(path, 'A');
    replace();
    expect(service.getPendingPaths()).toEqual([]);
    await pending;
    expect(validation.getValidationStatus().ready).toBe(true);
  });

  it('publishes cleared async results once on retry, explicit cancellation and committed edits', async () => {
    engine.compile({ name: { value: 'Ada' } });
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    service.registerAsyncValidator('name', async ({ path }) => ({ path, valid: false }));
    const request = () => service.validateAsync('name', 'Ada');
    const seen: boolean[][] = [];
    validation.subscribeToValidations((results) =>
      seen.push(results.map((result) => result.valid)),
    );
    await request();
    service.cancelPendingValidation('name');
    expect(seen).toEqual([[false], []]);
    await request();
    service.cancelAllPending();
    expect(seen).toEqual([[false], [], [false], []]);
    await request();
    const retry = request();
    expect(seen.at(-1)).toEqual([]);
    await retry;
    expect(seen.at(-1)).toEqual([false]);
    seen.length = 0;
    engine.dispatch({ type: CommandType.SetValue, path: 'name', payload: 'Grace' });
    expect(seen).toEqual([[]]);
  });

  it('retains an outer validation change when a nested metadata edit rolls back', () => {
    engine.compile({ outer: { value: 1 }, inner: { value: 2 } });
    const history = new EngineHistory(engine);
    history.attach();
    const statuses: boolean[] = [];
    validation.subscribeToValidationStatus(() =>
      statuses.push(validation.getValidationStatus().ready),
    );
    engine.batch((dispatch) => {
      dispatch({
        type: CommandType.PatchMetadata,
        path: 'outer',
        payload: { validations: [{ rule: 'value > 2', message: 'Too small' }] },
      });
      expect(() =>
        engine.dispatch({
          type: CommandType.PatchMetadata,
          path: 'inner',
          payload: { rule: 'inner' },
        }),
      ).toThrow(expect.objectContaining({ code: ErrorCode.CompileCycleDetected }));
    });
    expect(validation.validateField('outer').valid).toBe(false);
    expect(engine.getSchema().inner).toEqual({ value: 2 });
    expect(statuses).toEqual([false]);
    expect(history.undo()).toBe(true);
    expect(statuses).toEqual([false, true]);
    history.detach();
  });

  it('only publishes status when a named validator changes an observable result', () => {
    const key = 'allowed';
    validation.registerValidator(key, () => true);
    engine.compile({ value: { value: 1, validations: [{ rule: key, message: 'Rejected' }] } });
    const notify = vi.fn();
    validation.subscribeToValidationStatus(notify);
    validation.registerValidator(key, () => true);
    expect(notify).not.toHaveBeenCalled();
    validation.registerValidator(key, () => false);
    validation.registerValidator(key, () => false);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(validation.getValidationStatus().ready).toBe(false);
  });

  describe('validation rules', () => {
    it('should validate field with simple rule', () => {
      const schema: WtSchema = {
        Price: {
          value: 100,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('should attach cleanly to an already-compiled engine', () => {
      const precompiledEngine = new WtEngine();
      precompiledEngine.compile({
        Price: {
          value: -5,
          validations: [{ rule: 'Price > 0', message: 'Price must be positive' }],
        },
      });
      const attached = new WtValidation(precompiledEngine);
      expect(attached.validateField('Price').valid).toBe(false);
      precompiledEngine.dispatch({
        type: CommandType.SetValue,
        path: 'Price',
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(attached.validateField('Price').valid).toBe(true);
      attached.destroy();
      precompiledEngine.destroy();
    });

    it('should support value alias in validation rules', () => {
      const schema: WtSchema = {
        quantity: {
          value: 0,
          validations: [{ rule: 'value > 0', message: 'Quantity must be greater than 0' }],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('quantity').valid).toBe(false);

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'quantity',
        payload: 1,
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('quantity').valid).toBe(true);
    });

    it('should support email validation rule', () => {
      const schema: WtSchema = {
        email: {
          value: 'not-an-email',
          validations: [{ rule: ValidationRuleName.Email, message: 'Invalid email' }],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('email').valid).toBe(false);

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'email',
        payload: 'a@b.co',
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('email').valid).toBe(true);
    });

    it('should support pluggable custom validators via registerValidator', () => {
      validation.registerValidator('iban', (value) => {
        return typeof value === 'string' && /^DE\d{4}$/.test(value);
      });

      engine.compile({
        account: {
          value: 'INVALID',
          validations: [{ rule: 'iban', message: 'Invalid IBAN' }],
        },
      });

      expect(validation.hasValidator('iban')).toBe(true);
      expect(validation.validateField('account').valid).toBe(false);
      expect(validation.validateField('account').errors[0]?.message).toBe('Invalid IBAN');

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'account',
        payload: 'DE1234',
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('account').valid).toBe(true);
    });

    it('should fail validation when rule evaluates to false', () => {
      const schema: WtSchema = {
        Price: {
          value: -10,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.message).toBe('Price must be positive');
    });

    it('should support multiple validation rules', () => {
      const schema: WtSchema = {
        Price: {
          value: 150,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
            {
              rule: 'Price < 100',
              message: 'Price must be under 100',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(false);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]?.message).toBe('Price must be under 100');
    });

    it('should support warning severity', () => {
      const schema: WtSchema = {
        Price: {
          value: 100,
          validations: [
            {
              rule: 'Price < 50',
              message: 'Price is high',
              severity: 'warning',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Price');

      expect(result.valid).toBe(true);
      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]?.message).toBe('Price is high');
    });

    it('should emit validation results on dispatch', () => {
      const schema: WtSchema = {
        Price: {
          value: 100,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);

      const validationListener = vi.fn();
      validation.subscribeToValidations(validationListener);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 50,
      } as SetValueCommand);

      expect(validationListener).toHaveBeenCalled();
      const firstCall = validationListener.mock.calls[0];
      expect(firstCall).toBeDefined();
      const results = firstCall?.[0];
      expect(results).toBeInstanceOf(Array);
    });
  });

  describe('cross-field validation', () => {
    it('should validate using other field values', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
        Discount: {
          value: 20,
          validations: [
            {
              rule: 'Discount < Price',
              message: 'Discount must be less than price',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Discount');

      expect(result.valid).toBe(true);
    });

    it('should fail when cross-field rule is violated', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
        Discount: {
          value: 150,
          validations: [
            {
              rule: 'Discount < Price',
              message: 'Discount must be less than price',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      const result = validation.validateField('Discount');

      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Discount must be less than price');
    });

    it('should update validation rules after PATCH_METADATA', () => {
      const schema: WtSchema = {
        Price: {
          value: 10,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('Price').valid).toBe(true);

      engine.dispatch({
        path: 'Price',
        type: CommandType.PatchMetadata,
        payload: {
          validations: [
            {
              rule: 'Price < 5',
              message: 'Price must be under 5',
              severity: 'error',
            },
          ],
        },
      });

      const result = validation.validateField('Price');
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Price must be under 5');
    });

    it('should rollback validation rules on failed batch', () => {
      const schema: WtSchema = {
        Price: {
          value: 10,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('Price').valid).toBe(true);

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({
            path: 'Price',
            type: CommandType.PatchMetadata,
            payload: {
              validations: [
                {
                  rule: 'Price < 5',
                  message: 'Price must be under 5',
                  severity: 'error',
                },
              ],
            },
          });
          throw new Error('rollback');
        });
      }).toThrow('rollback');

      const afterRollback = validation.validateField('Price');
      expect(afterRollback.valid).toBe(true);
      expect(afterRollback.errors).toHaveLength(0);
    });

    it.each(['', '   ', 'value >>> 0'])(
      'rejects invalid validation %j before replacing the prior schema',
      (rule) => {
        engine.compile({ amount: { value: 1 } });
        const validations = [{ rule, message: 'Broken validation syntax' }];
        expect(() => engine.compile({ amount: { value: 10, validations } })).toThrow(
          expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }),
        );
        expect(() =>
          engine.dispatch({
            type: CommandType.PatchMetadata,
            path: 'amount',
            payload: { validations },
          }),
        ).toThrow(expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }));
        expect(engine.exportState().values).toEqual({ amount: 1 });
        expect(validation.validateField('amount').valid).toBe(true);
      },
    );

    it('should fail closed when a rule evaluates against an empty string or null', () => {
      const schema: WtSchema = {
        Amount: {
          value: '',
          validations: [{ rule: 'value > 0', message: 'Amount must be positive' }],
        },
        NullAmount: {
          value: null,
          validations: [{ rule: 'NullAmount > 0', message: 'NullAmount must be positive' }],
        },
      };

      engine.compile(schema);
      expect(validation.validateField('Amount').valid).toBe(false);
      expect(validation.validateField('NullAmount').valid).toBe(false);
    });

    it('should resolve collection item sibling short names and clean up rules on removeItem', () => {
      const schema: WtSchema = {
        items: {
          collection: {
            itemSchema: {
              unitPrice: { value: 100 },
              discount: {
                value: 10,
                validations: [
                  {
                    rule: 'discount <= unitPrice',
                    message: 'Discount cannot exceed unit price',
                  },
                ],
              },
            },
          },
        },
      };

      engine.compile(schema);
      engine.appendItem('items', { unitPrice: 100, discount: 20 });
      engine.appendItem('items', { unitPrice: 50, discount: 80 });

      expect(validation.validateField('items[0].discount').valid).toBe(true);
      expect(validation.validateField('items[1].discount').valid).toBe(false);
      expect(validation.validateFieldValue('items[0].discount', 120).valid).toBe(false);

      engine.removeItem('items', 1);
      const allResults = validation.validateAll();
      expect(allResults.map((r) => r.path)).toEqual(['items[0].discount']);
      expect(allResults.every((r) => r.valid)).toBe(true);
    });

    it('should pass optional guarded validations using short-circuit || and null equality', () => {
      const schema: WtSchema = {
        minLimit: { value: 10 },
        optionalAmount: {
          value: null,
          validations: [
            {
              rule: 'IS_NULL(value) || value >= minLimit',
              message: 'Amount must be at least minLimit',
            },
            {
              rule: 'value == null || value <= 100',
              message: 'Amount cannot exceed 100',
            },
          ],
        },
        flag: { value: false },
        guarded: { rule: 'flag && !IS_NULL(optionalAmount) && optionalAmount >= minLimit' },
      };

      engine.compile(schema);
      expect(validation.validateField('optionalAmount').valid).toBe(true);
      expect(engine.getBlackboard().get('guarded')).toEqual({ kind: 'value', value: false });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'optionalAmount',
        payload: 5,
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('optionalAmount').valid).toBe(false);

      // Right-hand side dependencies of short-circuit && remain tracked in the DAG
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: true,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('guarded')).toEqual({ kind: 'value', value: false });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'optionalAmount',
        payload: 25,
        origin: CommandOrigin.User,
      });
      expect(validation.validateField('optionalAmount').valid).toBe(true);
      expect(engine.getBlackboard().get('guarded')).toEqual({ kind: 'value', value: true });
    });

    it('should evaluate decimal-precision validation expressions without IEEE-754 drift', () => {
      engine.compile({
        amount: {
          value: '0.3',
          precision: PrecisionMode.Decimal,
          validations: [
            {
              rule: 'value >= 0.1 + 0.2',
              message: 'Amount must be at least 0.30',
            },
          ],
        },
      });

      expect(validation.validateField('amount').valid).toBe(true);
      expect(validation.validateFieldValue('amount', 0.29).valid).toBe(false);
    });

    it('should support validatePaths and validateSubtree scoped validation', () => {
      engine.compile({
        showExtra: { value: false },
        'user.name': {
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Name required' }],
        },
        'user.extra': {
          value: '',
          visibility: { rule: 'showExtra == true', onHide: HiddenValueBehavior.Preserve },
          validations: [{ rule: ValidationRuleName.Required, message: 'Extra required' }],
        },
        'userProfile.bio': {
          value: '',
          validations: [{ rule: ValidationRuleName.Required, message: 'Bio required' }],
        },
        items: {
          collection: {
            itemSchema: {
              qty: {
                value: 0,
                validations: [{ rule: 'value > 0', message: 'Qty must be positive' }],
              },
            },
          },
        },
      });
      engine.appendItem('items', { qty: 0 });

      const byPaths = validation.validatePaths(['user.name', 'user.name', 'user.extra']);
      expect(byPaths.map((r) => r.path)).toEqual(['user.name', 'user.extra']);
      expect(byPaths[0]?.valid).toBe(false);
      expect(byPaths[1]?.valid).toBe(true); // hidden

      const userSubtree = validation.validateSubtree('user');
      expect(userSubtree.map((r) => r.path)).toEqual(['user.name', 'user.extra']);
      expect(userSubtree.map((r) => r.path)).not.toContain('userProfile.bio');

      const itemsSubtree = validation.validateSubtree('items');
      expect(itemsSubtree.map((r) => r.path)).toEqual(['items[0].qty']);
      expect(itemsSubtree[0]?.valid).toBe(false);
    });
  });
});

describe('AsyncValidationService', () => {
  let engine: WtEngine;
  let validation: WtValidation;
  let asyncService: AsyncValidationService;

  beforeEach(() => {
    engine = new WtEngine();
    validation = new WtValidation(engine);
    asyncService = new AsyncValidationService(validation, { debounceMs: 10 });
  });

  afterEach(() => {
    asyncService.destroy();
    validation.destroy();
    engine.destroy();
  });

  describe('basic async validation', () => {
    it('should validate after debounce period', async () => {
      let callCount = 0;
      const validator = async () => {
        callCount++;
        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      // Start validation
      const promise = asyncService.validateAsync('Price', 1);

      // Wait for debounce + validation
      await new Promise((r) => setTimeout(r, 50));

      const result = await promise;
      expect(result.valid).toBe(true);
      expect(callCount).toBe(1);
    });

    it('should debounce and validate latest value', async () => {
      const validatedValues: number[] = [];

      const validator = async ({ value }: { value: unknown }) => {
        validatedValues.push(Number(value));
        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      // Rapid fire validations
      asyncService.validateAsync('Price', 1);
      asyncService.validateAsync('Price', 2);
      const finalResult = await asyncService.validateAsync('Price', 3);

      // Wait for debounce
      await new Promise((r) => setTimeout(r, 50));

      // Final result should be valid
      expect(finalResult.valid).toBe(true);

      // Due to debounce and superseding, we may not get all 3 validations
      // But we should definitely get the last one
      expect(validatedValues).toContain(3);
    });

    it('should return neutral result for superseded request', async () => {
      const validator = async ({ value }: { value: unknown }) => {
        await new Promise((r) => setTimeout(r, value === 1 ? 80 : 10));
        return {
          path: 'Price',
          valid: value !== 1,
          ...(value === 1 ? { message: 'stale error' } : {}),
        };
      };

      asyncService.registerAsyncValidator('Price', validator);

      const first = asyncService.validateAsync('Price', 1);
      const second = asyncService.validateAsync('Price', 2);

      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(firstResult.path).toBe('Price');
      expect(firstResult.valid).toBe(true);
      expect(firstResult.errors).toHaveLength(0);
      expect(secondResult.valid).toBe(true);
    });

    it('should evaluate sync rules against candidate async value', async () => {
      engine.compile({
        Price: {
          value: 10,
          validations: [
            {
              rule: 'Price > 0',
              message: 'Price must be positive',
              severity: 'error',
            },
          ],
        },
      });

      const validator = async () => ({ path: 'Price', valid: true });
      asyncService.registerAsyncValidator('Price', validator);

      const result = await asyncService.validateAsync('Price', -1);
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Price must be positive');
    });

    it('should treat async invalid response without message as error', async () => {
      const validator = async () => ({ path: 'Price', valid: false });
      asyncService.registerAsyncValidator('Price', validator);

      const result = await asyncService.validateAsync('Price', 123);
      expect(result.valid).toBe(false);
      expect(result.errors[0]?.message).toBe('Async validation failed');
    });
  });

  describe('cancellation', () => {
    it('should cancel pending validation', async () => {
      const validator = async ({ signal }: { signal: AbortSignal }) => {
        await new Promise((r) => setTimeout(r, 50));

        if (signal.aborted) {
          throw new Error('Validation aborted');
        }

        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      const validationPromise = asyncService.validateAsync('Price', 100);

      // Cancel immediately
      asyncService.cancelPendingValidation('Price');

      // Cancelled validations return neutral result (no unhandled rejection)
      const result = await validationPromise;
      expect(result.path).toBe('Price');
      expect(result.valid).toBe(true);
    });
  });

  describe('unique validator', () => {
    it('should validate uniqueness', async () => {
      const existingValues = new Set(['existing1', 'existing2']);
      const validator = createUniqueValidator(existingValues);

      asyncService.registerAsyncValidator('Username', validator);

      const result1 = await asyncService.validateAsync('Username', 'newvalue');
      expect(result1.valid).toBe(true);

      const result2 = await asyncService.validateAsync('Username', 'existing1');
      expect(result2.valid).toBe(false);
      expect(result2.errors[0]?.message).toBe('Value must be unique');
    });
  });

  describe('automatic race safety on dispatch', () => {
    it('should automatically cancel in-flight validation on direct dispatch', async () => {
      engine.compile({
        Price: { value: 100 },
      });

      let validationStarted = false;
      const validator = async () => {
        validationStarted = true;
        await new Promise((r) => setTimeout(r, 100));
        return { path: 'test', valid: true };
      };

      asyncService.registerAsyncValidator('Price', validator);

      // Start validation
      asyncService.validateAsync('Price', 100);

      // Wait for validation to start
      await new Promise((r) => setTimeout(r, 20));
      expect(validationStarted).toBe(true);

      // Direct engine.dispatch automatically invalidates and cancels the in-flight check
      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 50,
      } as SetValueCommand);

      expect(asyncService['pendingValidations'].has('Price')).toBe(false);
    });
  });
});

describe('validation and hidden fields', () => {
  it('skips hidden fields during validation', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      flag: { value: false },
      hiddenRequired: {
        value: '',
        visibility: { onHide: HiddenValueBehavior.Omit, rule: 'flag' },
        validations: [{ rule: ValidationRuleName.Required, message: 'required' }],
      },
    });

    expect(engine.isFieldVisible('hiddenRequired')).toBe(false);
    const results = validation.validateAll();
    expect(results.find((result) => result.path === 'hiddenRequired')?.valid).toBe(true);
    validation.destroy();
    engine.destroy();
  });

  it('does not duplicate errors when submitting during an in-flight check', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'bad' } });
    service.registerAsyncValidator('name', async () => ({
      path: 'name',
      valid: false,
      message: 'Taken',
    }));
    validation.setAsyncValidationSource(service);

    const pending = service.validateAsync('name', 'bad');
    const summary = await validation.getValidationSummary();
    expect(summary.errorsByPath['name']).toEqual(['Taken']);
    await pending;

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('ignores a late stale async response after a newer failure', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'slow' } });
    service.registerAsyncValidator('name', async ({ value }) => {
      if (value === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { path: 'name', valid: true };
      }
      return { path: 'name', valid: false, message: 'Taken' };
    });
    validation.setAsyncValidationSource(service);

    const first = service.validateAsync('name', 'slow');
    const second = service.validateAsync('name', 'fast');
    await Promise.all([first, second]);
    const summary = await validation.getValidationSummary();
    expect(summary.errorsByPath['name']).toContain('Taken');

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('cancels an in-flight async check when the path is edited', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'taken' } });
    service.registerAsyncValidator('name', async ({ value }) => {
      if (value === 'taken') {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { path: 'name', valid: false, message: 'Taken' };
      }
      return { path: 'name', valid: true };
    });
    validation.setAsyncValidationSource(service);

    const pending = service.validateAsync('name', 'taken');
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'name',
      payload: 'available',
      origin: CommandOrigin.User,
    });
    const summary = await validation.getValidationSummary();
    expect(summary.errorsByPath['name']).toBeUndefined();
    await pending;

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('includes resolved async failures in synchronous validation results', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'bad' } });
    service.registerAsyncValidator('name', async () => ({
      path: 'name',
      valid: false,
      message: 'Taken',
    }));
    validation.setAsyncValidationSource(service);

    const hasFailure = () =>
      validation.getValidationResults().some((result) => result.path === 'name' && !result.valid);
    expect(hasFailure()).toBe(false);

    await service.validateAsync('name', 'bad');
    expect(hasFailure()).toBe(true);

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('keeps resolved async failures in the submit summary', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 1 });
    engine.compile({ name: { value: 'bad' } });
    service.registerAsyncValidator('name', async () => ({
      path: 'name',
      valid: false,
      message: 'Taken',
    }));
    validation.setAsyncValidationSource(service);

    await service.validateAsync('name', 'bad');
    const summary = await validation.getValidationSummary();
    expect(summary.valid).toBe(false);
    expect(summary.errorsByPath['name']).toContain('Taken');

    service.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('aligns required and requiredTrue with explicit semantics', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      zero: { value: 0, validations: [{ rule: ValidationRuleName.Required, message: 'required' }] },
      falsy: {
        value: false,
        validations: [{ rule: ValidationRuleName.Required, message: 'required' }],
      },
      consent: {
        value: false,
        validations: [{ rule: ValidationRuleName.RequiredTrue, message: 'must agree' }],
      },
    });

    expect(validation.validateField('zero').valid).toBe(true);
    expect(validation.validateField('falsy').valid).toBe(true);
    expect(validation.validateField('consent').valid).toBe(false);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'consent',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('consent').valid).toBe(true);
    validation.destroy();
    engine.destroy();
  });

  it('clones array values before passing them to custom validators', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    validation.registerValidator('mutatingListCheck', (value) => {
      if (Array.isArray(value)) {
        value.push('mutated');
        return value.length === 3;
      }
      return false;
    });
    validation.registerValidator('cleanListCheck', (value) => {
      return Array.isArray(value) && value.length === 2;
    });
    engine.compile({
      tags: {
        value: ['a', 'b'],
        validations: [
          { rule: 'mutatingListCheck', message: 'first failed' },
          { rule: 'cleanListCheck', message: 'second saw mutation' },
        ],
      },
    });

    const result = validation.validateField('tags');
    expect(result.valid).toBe(true);
    expect(engine.getBlackboard().get('tags')).toEqual({ kind: 'value', value: ['a', 'b'] });

    validation.destroy();
    engine.destroy();
  });

  it('skips unaffected validators when editing an unrelated field and updates on dependency edits', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const targetSpy = vi.fn((value) => typeof value === 'string' && value.length >= 2);
    const unrelatedSpy = vi.fn((value) => typeof value === 'number' && value >= 0);

    validation.registerValidator('targetCheck', targetSpy);
    validation.registerValidator('unrelatedCheck', unrelatedSpy);

    engine.compile({
      targetField: {
        value: 'ok',
        validations: [{ rule: 'targetCheck', message: 'Target too short' }],
      },
      unrelatedField: {
        value: 1,
        validations: [{ rule: 'unrelatedCheck', message: 'Negative unrelated' }],
      },
      cap: { value: 10 },
      capped: {
        value: 8,
        validations: [{ rule: 'value <= cap', message: 'Exceeds cap' }],
      },
    });

    targetSpy.mockClear();
    unrelatedSpy.mockClear();

    const listener = vi.fn();
    const unsub = validation.subscribeToValidations(listener);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'unrelatedField',
      payload: 5,
      origin: CommandOrigin.User,
    });

    expect(unrelatedSpy).toHaveBeenCalledTimes(1);
    expect(targetSpy).not.toHaveBeenCalled();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(validation.getValidationResults().every((r) => r.valid)).toBe(true);

    unrelatedSpy.mockClear();
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'cap',
      payload: 4,
      origin: CommandOrigin.User,
    });

    expect(targetSpy).not.toHaveBeenCalled();
    expect(unrelatedSpy).not.toHaveBeenCalled();
    const cappedState = validation.getValidationState('capped');
    expect(cappedState?.valid).toBe(false);
    expect(cappedState?.errors[0]?.message).toBe('Exceeds cap');

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'cap',
      payload: 12,
      origin: CommandOrigin.User,
    });
    expect(validation.getValidationState('capped')?.valid).toBe(true);

    unsub();
    validation.destroy();
    engine.destroy();
  });

  it('re-evaluates affected validation rules on visibility dependency and collection row edits', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const contactSpy = vi.fn((value) => typeof value === 'string' && value.includes('@'));
    const sideNoteSpy = vi.fn((value) => typeof value === 'string');

    validation.registerValidator('contactCheck', contactSpy);
    validation.registerValidator('sideNoteCheck', sideNoteSpy);

    engine.compile({
      showContact: { value: true },
      contactEmail: {
        value: 'invalid-email',
        visibility: { rule: 'showContact == true', onHide: HiddenValueBehavior.Preserve },
        validations: [{ rule: 'contactCheck', message: 'Invalid email' }],
      },
      sideNote: {
        value: 'hello',
        validations: [{ rule: 'sideNoteCheck', message: 'Must be string' }],
      },
      items: {
        collection: {
          itemSchema: {
            amount: { value: 5 },
          },
        },
      },
      orderTag: {
        value: 'standard',
        validations: [{ rule: 'SUM(items[*].amount) >= 10', message: 'Minimum order is 10' }],
      },
    });

    contactSpy.mockClear();
    sideNoteSpy.mockClear();

    const listener = vi.fn();
    validation.subscribeToValidations(listener);

    // Unrelated field edit does not re-run contactEmail validator
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'sideNote',
      payload: 'updated',
      origin: CommandOrigin.User,
    });
    expect(sideNoteSpy).toHaveBeenCalledTimes(1);
    expect(contactSpy).not.toHaveBeenCalled();
    expect(validation.getValidationState('contactEmail')?.valid).toBe(false);
    expect(validation.getValidationState('orderTag')?.valid).toBe(false);

    // Visibility dependency hide skips validator cleanly
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'showContact',
      payload: false,
      origin: CommandOrigin.User,
    });
    expect(validation.getValidationState('contactEmail')?.valid).toBe(true);
    expect(contactSpy).not.toHaveBeenCalled();

    // Visibility dependency show re-evaluates contactEmail validator accurately
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'showContact',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(contactSpy).toHaveBeenCalledTimes(1);
    expect(validation.getValidationState('contactEmail')?.valid).toBe(false);

    // Collection row append/edit/remove re-evaluates wildcard validation on orderTag
    contactSpy.mockClear();
    engine.appendItem('items', { amount: 12 });
    expect(contactSpy).not.toHaveBeenCalled();
    expect(validation.getValidationState('orderTag')?.valid).toBe(true);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].amount',
      payload: 4,
      origin: CommandOrigin.User,
    });
    expect(validation.getValidationState('orderTag')?.valid).toBe(false);

    engine.appendItem('items', { amount: 6 });
    expect(validation.getValidationState('orderTag')?.valid).toBe(true);

    engine.removeItem('items', 1);
    expect(validation.getValidationState('orderTag')?.valid).toBe(false);

    validation.destroy();
    engine.destroy();
  });

  it('bypasses syncResultCache for impure TODAY() validation rules when clock advances', () => {
    let nowMs = Date.UTC(2026, 5, 15, 23, 59, 0);
    const engine = new WtEngine({ clock: () => nowMs });
    const validation = new WtValidation(engine);

    engine.compile({
      dueDate: {
        value: '2026-06-15',
        validations: [{ rule: 'DATE_DIFF(value, TODAY()) >= 0', message: 'Cannot be in the past' }],
      },
    });

    expect(validation.validateField('dueDate').valid).toBe(true);

    nowMs = Date.UTC(2026, 5, 16, 0, 1, 0);
    expect(validation.validateField('dueDate').valid).toBe(false);

    validation.destroy();
    engine.destroy();
  });

  it('notifies subscribeToValidations once on validation-only PatchMetadata without emitting a fake ChangeSet or duplicate notifications', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      age: { value: 15 },
    });

    const validationListener = vi.fn();
    const stateListener = vi.fn();
    const unsubValidation = validation.subscribeToValidations(validationListener);
    const unsubState = engine.subscribe(stateListener);

    // 1. Validation-only PatchMetadata failing current value -> notifies validation once, zero state emissions
    const cs1 = engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'age',
      payload: {
        validations: [{ rule: 'value >= 18', message: 'Must be at least 18' }],
      },
      origin: CommandOrigin.User,
    });
    expect(cs1.changes).toEqual({});
    expect(stateListener).not.toHaveBeenCalled();
    expect(validationListener).toHaveBeenCalledTimes(1);
    const firstBatch = validationListener.mock.calls[0]?.[0] as
      | Array<{ path: string; valid: boolean; errors: Array<{ message: string }> }>
      | undefined;
    expect(firstBatch?.find((r) => r.path === 'age')?.valid).toBe(false);
    expect(firstBatch?.find((r) => r.path === 'age')?.errors[0]?.message).toBe(
      'Must be at least 18',
    );

    // 2. Value + validation PatchMetadata changing both -> emits state once and notifies validation ONCE (no duplicate)
    validationListener.mockClear();
    stateListener.mockClear();
    const cs2 = engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'age',
      payload: {
        value: 21,
        validations: [{ rule: 'value >= 21', message: 'Must be 21+' }],
      },
      origin: CommandOrigin.User,
    });
    expect(cs2.changes['age']).toBeDefined();
    expect(stateListener).toHaveBeenCalledTimes(1);
    expect(validationListener).toHaveBeenCalledTimes(1);
    const secondBatch = validationListener.mock.calls[0]?.[0] as
      | Array<{ path: string; valid: boolean }>
      | undefined;
    expect(secondBatch?.find((r) => r.path === 'age')?.valid).toBe(true);

    // 3. Validation-only PatchMetadata clearing rules -> notifies validation once with empty list, zero state emissions
    validationListener.mockClear();
    stateListener.mockClear();
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'age',
      payload: { validations: [] },
      origin: CommandOrigin.User,
    });
    expect(stateListener).not.toHaveBeenCalled();
    expect(validationListener).toHaveBeenCalledTimes(1);
    expect(validationListener.mock.calls[0]?.[0]).toEqual([]);

    unsubState();
    unsubValidation();
    validation.destroy();
    engine.destroy();
  });

  it('tracks visible blackboard evaluation errors in ValidationSummary.ready while keeping valid strictly rule-based', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      showRatio: { value: true },
      divisor: { value: 0 },
      ratio: {
        rule: '10 / divisor',
        visibility: {
          rule: 'showRatio == true',
          onHide: HiddenValueBehavior.Preserve,
        },
      },
    });

    const summaryWithError = await validation.getValidationSummary();
    expect(summaryWithError.valid).toBe(true);
    expect(summaryWithError.ready).toBe(false);
    expect(summaryWithError.evaluationErrors['ratio']?.code).toBe(ErrorCode.EvalDivisionByZero);

    // Hiding the error node excludes it from submission readiness.
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'showRatio',
      payload: false,
      origin: CommandOrigin.User,
    });
    const hiddenSummary = await validation.getValidationSummary();
    expect(hiddenSummary.valid).toBe(true);
    expect(hiddenSummary.ready).toBe(true);
    expect(hiddenSummary.evaluationErrors).toEqual({});

    validation.destroy();
    engine.destroy();
  });

  it('includes a visibility failure that hides a required field and clears it after recovery', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      divisor: { value: 0 },
      helper: {
        rule: '1 / divisor',
        visibility: { rule: 'false', onHide: HiddenValueBehavior.Preserve },
      },
      name: {
        value: null,
        validations: [{ rule: ValidationRuleName.Required, message: 'Name required' }],
        visibility: { rule: 'helper > 0', onHide: HiddenValueBehavior.Preserve },
      },
      total: { rule: 'divisor + 0' },
    });

    expect(engine.isFieldVisible('name')).toBe(false);
    const summary = await validation.getValidationSummary();
    expect(summary.ready).toBe(false);
    expect(summary.evaluationErrors.name).toMatchObject({
      path: 'name',
      dependencyPath: 'helper',
      code: ErrorCode.EvalDivisionByZero,
    });
    expect(summary.evaluationErrors.helper).toBeUndefined();

    engine.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: -1 });
    expect(engine.isFieldVisible('name')).toBe(false);
    expect((await validation.getValidationSummary()).ready).toBe(true);
  });

  it('reports evaluation failures in field slices and clears them when a rule recovers', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ divisor: { value: 0 }, ratio: { rule: '10 / divisor' } });

    const errored = validation.getFieldSlice('ratio');
    expect(errored.isValid).toBe(false);
    expect(errored.error).toBe('Division by zero');
    expect(validation.getFieldSlice('ratio')).toBe(errored);

    engine.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: 2 });
    expect(validation.getFieldSlice('ratio')).toMatchObject({ value: 5, isValid: true });
    expect(validation.getFieldSlice('ratio').error).toBeUndefined();
  });

  it('observes scoped pending, incomplete and invalid issues with stable row identities', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const asyncValidation = new AsyncValidationService(validation, { debounceMs: 0 });
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            amount: {
              value: null,
              validations: [{ rule: ValidationRuleName.Required, message: 'Amount required' }],
            },
          },
        },
      },
      due: { rule: '0' },
    });
    engine.appendItem('items');
    const path = 'items[0].amount';
    const rowKey = engine.getCollectionRowKey('items', 0);
    const scope = [path];
    expect(validation.getValidationStatus(scope).issues).toMatchObject([
      { kind: 'incomplete', path, rowKey },
    ]);
    expect(validation.getValidationStatus(['due']).ready).toBe(true);
    expect(engine.getBlackboard().get('due')).toEqual({ kind: 'value', value: 0 });

    engine.dispatch({ type: CommandType.SetValue, path, payload: 10 });
    asyncValidation.registerAsyncValidator(path, async (request) => ({
      path: request.path,
      valid: false,
      message: 'Remote rejection',
    }));
    const observed: string[] = [];
    const unsubscribe = validation.subscribeToValidationStatus(() => {
      observed.push(...validation.getValidationStatus(scope).issues.map((issue) => issue.kind));
    });
    const pending = asyncValidation.validateAsync(path, 10);
    expect(validation.getValidationStatus(scope).pendingPaths).toEqual([path]);
    expect(validation.getValidationStatus(['due']).ready).toBe(true);
    await pending;
    expect(observed).toEqual(['pending', 'invalid']);
    expect(validation.getValidationStatus(scope).ready).toBe(false);
    engine.removeItem('items', 0);
    expect(validation.getValidationStatus().issues).toEqual([]);
    unsubscribe();
    engine.destroy();
  });

  it.each(['edit', 'import', 'same-value import', 'compile', 'destroy'] as const)(
    'publishes one coherent readiness snapshot after async invalidation on %s',
    async (operation) => {
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      const asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
      const schema = {
        email: {
          value: 'a@example.com',
          validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
        },
      };
      engine.compile(schema);
      asyncService.registerAsyncValidator('email', () => new Promise(() => {}));
      const request = asyncService.validateAsync('email', 'a@example.com');
      const snapshots: Array<{ ready: boolean; pending: readonly string[] }> = [];
      validation.subscribeToValidationStatus(() => {
        const { ready, pendingPaths } = validation.getValidationStatus();
        snapshots.push({ ready, pending: pendingPaths });
      });

      if (operation === 'edit') {
        engine.dispatch({ type: CommandType.SetValue, path: 'email', payload: '' });
      } else if (operation === 'import') {
        const state = engine.exportState();
        engine.importState({ ...state, values: { ...state.values, email: '' } });
      } else if (operation === 'same-value import') {
        engine.importState(engine.exportState());
      } else if (operation === 'compile') {
        engine.compile({ email: { ...schema.email, value: '' } });
      } else {
        engine.destroy();
      }

      await request;
      expect(snapshots).toEqual([{ ready: operation === 'same-value import', pending: [] }]);
      engine.destroy();
    },
  );

  it('clears a rejected edit on a same-value write or absent delete and preserves drafts on rollback', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      amount: { value: 1 },
      missing: {},
      items: { collection: { itemSchema: { amount: { value: 1 } } } },
    });
    validation.setDraft('amount', { text: '1e', message: 'Bad amount' });
    validation.setDraft('missing', { text: '1e', message: 'Bad missing' });
    const resetPaths: string[] = [];
    subscribeToDraftChanges(validation, (change) => {
      if (change.kind === 'reset' && change.paths) resetPaths.push(...change.paths);
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 1 });
    engine.dispatch({ type: CommandType.Delete, path: 'missing' });
    expect(resetPaths).toEqual(['amount', 'missing']);
    expect(validation.getValidationStatus().ready).toBe(true);

    engine.appendItem('items');
    const rowPath = 'items[0].amount';
    engine.dispatch({ type: CommandType.Reset, path: rowPath });
    validation.setDraft(rowPath, { text: '1e-', message: 'Invalid row amount' });
    resetPaths.length = 0;
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({ type: CommandType.RemoveItem, path: 'items', index: 0 });
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(validation.getFieldSlice(rowPath).draft?.text).toBe('1e-');
    expect(resetPaths).toEqual([]);
  });

  it('publishes a clean terminal snapshot and ignores later draft writes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ broken: { rule: '1 / 0' }, input: { value: 1 } });
    expect(validation.getValidationStatus().evaluationErrors).toHaveProperty('broken');
    const seen: Array<ReturnType<typeof validation.getValidationStatus>> = [];
    validation.subscribeToValidationStatus(() => seen.push(validation.getValidationStatus()));
    engine.destroy();
    validation.setDraft('input', { text: '1e', message: 'Unexpected draft' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ ready: false, issues: [], evaluationErrors: {} });
    expect(validation.getFieldSlice('input').value).toBeUndefined();
  });

  it('publishes validator changes and scoped draft resets without advancing status for no-ops', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    validation.registerValidator('accepted', () => true);
    engine.compile({
      first: { value: 1, validations: [{ rule: 'accepted', message: 'Not accepted' }] },
      second: { value: 2 },
    });
    const observed: boolean[] = [];
    validation.subscribeToValidationStatus(() => {
      observed.push(validation.getValidationStatus().ready);
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'first', payload: 1 });
    expect(observed).toEqual([]);
    validation.registerValidator('accepted', () => false);
    expect(observed).toEqual([false]);
    validation.setDraft('first', { text: '1e', message: 'Invalid first draft' });
    validation.setDraft('second', { text: '1e', message: 'Invalid second draft' });
    const snapshot = engine.exportState();
    engine.dispatch({ type: CommandType.Reset, path: 'first' });
    expect(validation.getFieldSlice('first').error).toBe('Not accepted');
    expect(validation.getFieldSlice('second').error).toBe('Invalid second draft');
    engine.importState(snapshot);
    expect(validation.getFieldSlice('second').error).toBeUndefined();
  });

  it('queues edits from readiness observers until the current changeset has been delivered', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 0 } });
    const seen: unknown[] = [];
    engine.subscribe((changes) => seen.push(changes.changes.amount));
    validation.subscribeToValidationStatus(() => {
      const node = engine.getBlackboard().get('amount');
      if (node?.kind === 'value' && node.value === 1) {
        engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 2 });
      }
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 1 });
    expect(seen).toEqual([1, 2]);
  });

  it('reports a path that disappears from a calculation scope', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ items: { collection: { itemSchema: { amount: { value: 0 } } } } });
    engine.appendItem('items');
    const path = 'items[0].amount';
    expect(validation.getValidationStatus([path]).ready).toBe(true);
    engine.removeItem('items', 0);
    expect(validation.getValidationStatus([path])).toMatchObject({
      ready: false,
      issues: [{ path, kind: 'unavailable' }],
    });
    expect(validation.getValidationStatus().ready).toBe(true);
  });

  it('reports changes to visibility diagnostics while the field stays hidden and isolates trace payloads', () => {
    const engine = new WtEngine({
      onTrace(event) {
        const first = event.visibilityErrors?.[0];
        if (first) first.message = 'Mutated by trace consumer';
      },
    });
    const validation = new WtValidation(engine);
    engine.compile({
      divisor: { value: -1 },
      amount: {
        value: 10,
        visibility: { rule: '1 / divisor > 0', onHide: HiddenValueBehavior.Preserve },
      },
    });
    const switchDivisor = { type: CommandType.SetValue, path: 'divisor', payload: 0 } as const;
    expect(engine.preview([switchDivisor]).visibilityErrorChanges?.amount?.code).toBe(
      ErrorCode.EvalDivisionByZero,
    );
    expect(validation.getFieldSlice('amount').evaluationError).toBeUndefined();
    const changed = engine.dispatch(switchDivisor);
    expect(changed.visibilityChanges).toEqual({});
    expect(changed.visibilityErrorChanges?.amount?.message).toBe('Division by zero');
    expect(validation.getFieldSlice('amount').evaluationError?.message).toBe('Division by zero');
    expect(engine.dispatch({ ...switchDivisor, payload: -1 }).visibilityErrorChanges).toEqual({
      amount: null,
    });
    expect(validation.getFieldSlice('amount').evaluationError).toBeUndefined();
  });

  it('publishes committed draft resets after sync and async validation are current', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      amount: { value: 0, validations: [{ rule: 'amount > 0', message: 'Must be positive' }] },
    });
    const asyncValidation = new AsyncValidationService(validation, { debounceMs: 0 });
    asyncValidation.registerAsyncValidator('amount', async () => ({
      path: 'amount',
      valid: false,
      message: 'Old async issue',
    }));
    await asyncValidation.validateAsync('amount', 0);
    validation.setDraft('amount', { text: '1e', message: InvalidNumericDraftMessage });
    const snapshots: unknown[] = [];
    const capture = (source: string) => {
      const { value, draft, error } = validation.getFieldSlice('amount');
      snapshots.push({
        source,
        value,
        draft,
        error,
        ready: validation.getValidationStatus().ready,
      });
    };
    validation.subscribeToValidationStatus(() => capture('status'));
    subscribeToDraftChanges(validation, () => capture('draft'));
    subscribeToEditReset(validation, 'amount', () => capture('reset'));

    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 10 });

    expect(snapshots).toEqual(
      ['status', 'draft', 'reset'].map((source) => ({
        source,
        value: 10,
        draft: undefined,
        error: undefined,
        ready: true,
      })),
    );
    engine.destroy();
  });

  it('skips newly subscribed paths until the next full reset', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 10 }, late: { value: 0 } });
    const late = vi.fn();
    subscribeToEditReset(validation, 'amount', () =>
      subscribeToEditReset(validation, 'late', late),
    );

    engine.importState(engine.exportState());
    expect(late).not.toHaveBeenCalled();
    engine.importState(engine.exportState());
    expect(late).toHaveBeenCalledOnce();
    engine.destroy();
  });

  it('keeps rejected draft text out of the blackboard and blocks calculation status and submission', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 50 }, separate: { value: 0 } });
    validation.setDraft('amount', { text: '1e', message: InvalidNumericDraftMessage });
    expect(validation.getValidationStatus(['separate']).ready).toBe(true);
    expect(validation.getFieldSlice('amount')).toMatchObject({ value: 50, isValid: false });
    expect((await validation.getValidationSummary()).results[0]?.errors).toEqual([
      { rule: ValidationRuleName.Draft, message: InvalidNumericDraftMessage },
    ]);
    expect(validation.getValidationStatus(['amount']).ready).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 60 });
    expect(validation.getValidationStatus(['amount']).ready).toBe(true);
  });

  it('publishes text-only draft edits without changing status or committed state', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 10 }, unrelated: { value: 0 } });
    const history = new EngineHistory(engine);
    history.attach();
    const state = engine.exportState();
    const unrelated = validation.getFieldSlice('unrelated');
    const onChange = vi.fn();
    const onStatus = vi.fn();
    const onDraft = vi.fn();
    engine.subscribe(onChange);
    validation.subscribeToValidationStatus(onStatus);
    subscribeToDraftChanges(validation, onDraft);

    validation.setDraft('amount', { text: '1e', message: 'Invalid number', code: 'invalidNumber' });
    const first = validation.getFieldSlice('amount');
    validation.setDraft('amount', {
      text: '1e-',
      message: 'Invalid number',
      code: 'invalidNumber',
    });
    const latest = validation.getFieldSlice('amount');

    expect(latest).not.toBe(first);
    expect(latest.draft).toEqual({ text: '1e-', message: 'Invalid number', code: 'invalidNumber' });
    expect(Object.isFrozen(latest.draft)).toBe(true);
    expect(latest.validation).toBe(first.validation);
    expect(validation.getFieldSlice('unrelated')).toBe(unrelated);
    expect(onDraft.mock.calls).toEqual([
      [{ kind: 'edit', path: 'amount' }],
      [{ kind: 'edit', path: 'amount' }],
    ]);
    expect(onStatus).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
    expect(history.canUndo()).toBe(false);
    expect(engine.exportState()).toEqual(state);
  });

  it('keeps a draft on the surviving sparse collection row and clears it on removal', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ items: { collection: { itemSchema: { amount: { value: 0 } } } } });
    engine.appendItem('items');
    engine.appendItem('items');
    const [first, second] = engine.getCollectionRows('items');
    if (!first || !second) throw new Error('Expected two rows');
    const path = engine.resolveCollectionPath('items', second.key, 'amount');
    validation.setDraft(path, { text: '1e-', message: 'Invalid amount' });

    const changed = vi.fn();
    subscribeToDraftChanges(validation, changed);
    engine.removeItemByKey('items', first.key);
    expect(changed).toHaveBeenLastCalledWith({
      kind: 'reset',
      paths: new Set(['items[0].amount']),
      removedPaths: ['items[0].amount'],
    });
    expect(engine.resolveCollectionPath('items', second.key, 'amount')).toBe(path);
    expect(validation.getFieldSlice(path).draft?.text).toBe('1e-');
    engine.removeItemByKey('items', second.key);
    expect(validation.getFieldSlice(path).draft).toBeUndefined();
    engine.appendItem('items');
    expect(validation.getValidationStatus().ready).toBe(true);
  });

  it('reports ValidationSummary.ready as false before compile() and true once compiled validly', async () => {
    const freshEngine = new WtEngine();
    const freshValidation = new WtValidation(freshEngine);

    const beforeCompile = await freshValidation.getValidationSummary();
    expect(beforeCompile.valid).toBe(true);
    expect(beforeCompile.ready).toBe(false);
    expect(beforeCompile.evaluationErrors).toEqual({});

    freshEngine.compile({
      amount: { value: 10, validations: [{ rule: 'value > 0', message: 'Positive required' }] },
    });

    const afterCompile = await freshValidation.getValidationSummary();
    expect(afterCompile.valid).toBe(true);
    expect(afterCompile.ready).toBe(true);
    expect(afterCompile.evaluationErrors).toEqual({});

    freshValidation.destroy();
    freshEngine.destroy();
  });

  it('enforces execution timeoutMs separately from debounceMs, handles timeoutMs: 0, and clears timers on external cancellation', async () => {
    vi.useFakeTimers();
    try {
      const testEngine = new WtEngine();
      const testValidation = new WtValidation(testEngine);
      expect(() => new AsyncValidationService(testValidation, { timeoutMs: -1 })).toThrow(
        RangeError,
      );
      expect(() => new AsyncValidationService(testValidation, { timeoutMs: Number.NaN })).toThrow(
        RangeError,
      );

      testEngine.compile(
        {
          username: {
            value: 'alice',
            validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
          },
        },
        { schemaVersion: '1.0' },
      );

      // 1. Timeout excludes debounceMs, notifies once, settles validateAsync/getValidationSummary,
      // aborts signal, removes pending entry, and discards late completions.
      const timedService = new AsyncValidationService(testValidation, {
        debounceMs: 50,
        timeoutMs: 25,
      });

      let resolveHung: (resp: {
        path: string;
        valid: boolean;
        message?: string;
      }) => void = () => {};
      let settleHung: () => void = () => {};
      let started = false;
      let capturedSignal: AbortSignal | undefined;
      let hungSettledPromise = new Promise<void>((resolve) => {
        settleHung = resolve;
      });

      timedService.registerAsyncValidator('username', async ({ path, signal }) => {
        started = true;
        capturedSignal = signal;
        const response = await new Promise<{ path: string; valid: boolean; message?: string }>(
          (resolve) => {
            resolveHung = resolve;
          },
        );
        settleHung();
        return { ...response, path };
      });

      const validationEvents: Array<Array<{ path: string; valid: boolean }>> = [];
      const unsub = testValidation.subscribeToValidations((results) => {
        validationEvents.push(results.map((r) => ({ path: r.path, valid: r.valid })));
      });

      const pendingTimeout = timedService.validateAsync('username', 'alice');

      // Debounce is 50ms: at 49ms validator has not started and no timeout has armed.
      await vi.advanceTimersByTimeAsync(49);
      expect(started).toBe(false);

      // At 50ms validator starts; at +24ms (total 74ms) execution has not timed out yet.
      await vi.advanceTimersByTimeAsync(1);
      expect(started).toBe(true);
      expect(capturedSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(24);
      expect(capturedSignal?.aborted).toBe(false);

      // At +1ms more (25ms execution elapsed), timeout fires cleanly.
      await vi.advanceTimersByTimeAsync(1);
      const timedOutResult = await pendingTimeout;
      expect(capturedSignal?.aborted).toBe(true);
      expect(timedOutResult.valid).toBe(false);
      expect(timedOutResult.errors).toEqual([
        { message: 'Async validation timed out', rule: ValidationRuleName.Async },
      ]);
      expect(validationEvents).toEqual([[{ path: 'username', valid: false }]]);

      const summary = await testValidation.getValidationSummary();
      expect(summary.valid).toBe(false);
      expect(summary.ready).toBe(false);
      expect(summary.errorsByPath['username']).toEqual(['Async validation timed out']);

      // Late completion of the hung validator after timeout is discarded cleanly with zero extra notifications.
      resolveHung({ path: 'username', valid: true });
      await hungSettledPromise;
      await Promise.resolve();
      await Promise.resolve();
      expect(validationEvents).toHaveLength(1);
      expect(timedService.getResolvedResults()).toHaveLength(1);
      expect(timedService.getResolvedResults()[0]?.errors[0]?.message).toBe(
        'Async validation timed out',
      );

      // 2. timeoutMs: 0 disables service-level execution timeouts cleanly.
      unsub();
      timedService.destroy();
      const disabledService = new AsyncValidationService(testValidation, {
        debounceMs: 10,
        timeoutMs: 0,
      });
      let resolveSlow: (resp: {
        path: string;
        valid: boolean;
        message?: string;
      }) => void = () => {};
      let slowStarted = false;
      disabledService.registerAsyncValidator('username', async ({ path }) => {
        slowStarted = true;
        const resp = await new Promise<{ path: string; valid: boolean; message?: string }>(
          (resolve) => {
            resolveSlow = resolve;
          },
        );
        return { ...resp, path };
      });
      const slowPromise = disabledService.validateAsync('username', 'bob');
      await vi.advanceTimersByTimeAsync(10);
      expect(slowStarted).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      resolveSlow({ path: 'username', valid: true });
      expect((await slowPromise).valid).toBe(true);
      disabledService.destroy();

      // 3. Active timeout timer is cleared cleanly with zero spurious timeout error/notification on:
      // (a) superseding edit / cancelPendingValidation, (b) compile(), (c) importState(), (d) destroy()
      const clearTestService = new AsyncValidationService(testValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      let clearResolve: (resp: { path: string; valid: boolean }) => void = () => {};
      clearTestService.registerAsyncValidator('username', () => {
        return new Promise<{ path: string; valid: boolean }>((resolve) => {
          clearResolve = resolve;
        });
      });

      const cancelEvents: Array<Array<{ path: string; valid: boolean }>> = [];
      const unsubCancel = testValidation.subscribeToValidations((results) => {
        cancelEvents.push(results.map((r) => ({ path: r.path, valid: r.valid })));
      });

      // (a) cancelPendingValidation() / superseding edit
      const pEdit = clearTestService.validateAsync('username', 'v1');
      await vi.advanceTimersByTimeAsync(10);
      clearTestService.cancelPendingValidation('username');
      expect((await pEdit).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(clearTestService.getResolvedResults()).toEqual([]);

      // (b) engine.compile()
      const pCompile = clearTestService.validateAsync('username', 'v2');
      await vi.advanceTimersByTimeAsync(10);
      testEngine.compile({ username: { value: 'v2' } }, { schemaVersion: '2.0' });
      expect((await pCompile).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(clearTestService.getResolvedResults()).toEqual([]);

      // (c) engine.importState()
      const pImport = clearTestService.validateAsync('username', 'v3');
      await vi.advanceTimersByTimeAsync(10);
      testEngine.importState({
        version: 1,
        schemaVersion: '2.0',
        values: { username: 'imported' },
        errors: {},
      });
      expect((await pImport).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(clearTestService.getResolvedResults()).toEqual([]);

      // (d) asyncService.destroy()
      const pDestroy = clearTestService.validateAsync('username', 'v4');
      await vi.advanceTimersByTimeAsync(10);
      clearTestService.destroy();
      expect((await pDestroy).valid).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(cancelEvents.flat().some((entry) => entry.valid === false)).toBe(false);

      clearResolve({ path: 'username', valid: true });
      unsubCancel();
      testValidation.destroy();
      testEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles cleanly when a sync validator throws on timeout and discards timeout output if abort() imports state', async () => {
    vi.useFakeTimers();
    try {
      // (a) Throwing custom sync validator on the same field does not prevent timeout settlement
      // or leak pending promises.
      const crashEngine = new WtEngine();
      const crashValidation = new WtValidation(crashEngine);
      let shouldThrowSync = false;
      crashValidation.registerValidator('syncCrash', () => {
        if (shouldThrowSync) {
          throw new Error('Sync validator crashed');
        }
        return true;
      });
      crashEngine.compile({
        username: { value: 'alice', validations: [{ rule: 'syncCrash', message: 'Sync failed' }] },
      });
      shouldThrowSync = true;

      const crashService = new AsyncValidationService(crashValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      crashService.registerAsyncValidator('username', () => new Promise(() => {}));

      const pendingCrash = crashService.validateAsync('username', 'alice');
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(25);

      const crashResult = await pendingCrash;
      expect(crashResult.valid).toBe(false);
      expect(crashResult.errors).toEqual([
        { message: 'Validation rule "syncCrash" threw an unexpected error', rule: 'syncCrash' },
        { message: 'Async validation timed out', rule: ValidationRuleName.Async },
      ]);
      await expect(crashService.waitForPending()).resolves.toHaveLength(1);

      crashService.destroy();
      crashValidation.destroy();
      crashEngine.destroy();

      // (b) An abort listener on request.signal that calls engine.importState() during timeout
      // finalization prevents the stale timeout error from publishing onto the newly imported state.
      const abortEngine = new WtEngine();
      const abortValidation = new WtValidation(abortEngine);
      abortEngine.compile({ username: { value: 'old' } }, { schemaVersion: '1.0' });

      const abortService = new AsyncValidationService(abortValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      abortService.registerAsyncValidator('username', ({ signal }) => {
        signal.addEventListener('abort', () => {
          abortEngine.importState({
            version: 1,
            schemaVersion: '1.0',
            values: { username: 'reimported' },
            errors: {},
          });
        });
        return new Promise(() => {});
      });

      const publishedEvents: Array<Array<{ path: string; valid: boolean }>> = [];
      const unsub = abortValidation.subscribeToValidations((results) => {
        publishedEvents.push(results.map((r) => ({ path: r.path, valid: r.valid })));
      });

      const pendingImport = abortService.validateAsync('username', 'pending');
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(25);

      const abortResult = await pendingImport;
      expect(abortResult.valid).toBe(true);
      expect(abortEngine.getBlackboard().get('username')).toEqual({
        kind: 'value',
        value: 'reimported',
      });
      expect(abortService.getResolvedResults()).toEqual([]);
      expect(abortValidation.getValidationResults()).toEqual([]);
      expect(publishedEvents.flat()).toEqual([]);

      const summary = await abortValidation.getValidationSummary();
      expect(summary.valid).toBe(true);
      expect(summary.ready).toBe(true);

      unsub();
      abortService.destroy();
      abortValidation.destroy();
      abortEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('catches throwing sync validators consistently across validateField, validateFieldValue, validateAll, and getValidationSummary', async () => {
    const logger = { warn: vi.fn(), error: vi.fn() };
    const testEngine = new WtEngine({ logger });
    const testValidation = new WtValidation(testEngine);
    const boom = new Error('sync boom');

    testValidation.registerValidator('crashRule', () => {
      throw boom;
    });
    testEngine.compile({
      fieldA: {
        value: 'hello',
        validations: [{ rule: 'crashRule', message: 'Fallback message', severity: 'warning' }],
      },
    });

    const expectedError = {
      message: 'Validation rule "crashRule" threw an unexpected error',
      rule: 'crashRule',
    };
    const expectedResult = {
      path: 'fieldA',
      valid: false,
      errors: [expectedError],
      warnings: [],
    };

    expect(testValidation.validateField('fieldA')).toEqual(expectedResult);
    expect(testValidation.validateFieldValue('fieldA', 'hello')).toEqual(expectedResult);
    expect(testValidation.validateAll()).toEqual([expectedResult]);

    const summary = await testValidation.getValidationSummary();
    expect(summary.valid).toBe(false);
    expect(summary.ready).toBe(false);
    expect(summary.errorsByPath['fieldA']).toEqual([expectedError.message]);
    expect(logger.error).toHaveBeenCalled();

    testValidation.destroy();
    testEngine.destroy();
  });

  it('settles async promises and preserves invalid summary when notification fails during finalizeRequest()', async () => {
    vi.useFakeTimers();
    try {
      const logger = { warn: vi.fn(), error: vi.fn() };
      const testEngine = new WtEngine({ logger });
      const testValidation = new WtValidation(testEngine);
      testEngine.compile({ username: { value: 'alice' } });

      const notifySpy = vi
        .spyOn(testValidation, 'notifyValidationListeners')
        .mockImplementation(() => {
          throw new Error('notify boom');
        });

      const asyncService = new AsyncValidationService(testValidation, {
        debounceMs: 10,
        timeoutMs: 25,
      });
      asyncService.registerAsyncValidator('username', () => new Promise(() => {}));

      const pending = asyncService.validateAsync('username', 'alice');
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(25);

      const settled = await pending;
      expect(settled.valid).toBe(false);
      expect(settled.errors).toEqual([
        { message: 'Async validation timed out', rule: ValidationRuleName.Async },
      ]);
      await expect(asyncService.waitForPending()).resolves.toHaveLength(1);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalled();

      const summary = await testValidation.getValidationSummary();
      expect(summary.valid).toBe(false);
      expect(summary.ready).toBe(false);

      notifySpy.mockRestore();
      asyncService.destroy();
      testValidation.destroy();
      testEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns deeply frozen validation results, summaries, slices, and async results so mutations cannot corrupt readiness', async () => {
    const testEngine = new WtEngine();
    const testValidation = new WtValidation(testEngine);
    testEngine.compile({
      requiredField: {
        value: '',
        validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
      },
      tags: { value: ['alpha'] },
      badComputed: { rule: '1 / 0' },
      username: { value: 'taken' },
    });

    // Compile-time readonly checks for ValidationResult and ValidationSummary.
    type AssertReadonlyErrors = 'push' extends keyof ValidationResult['errors'] ? never : true;
    type AssertReadonlyResults = 'push' extends keyof Awaited<
      ReturnType<WtValidation['getValidationSummary']>
    >['results']
      ? never
      : true;
    const readonlyChecks: readonly [AssertReadonlyErrors, AssertReadonlyResults] = [true, true];
    expect(readonlyChecks).toEqual([true, true]);

    // Exact reproduction reported for cached sync validation result mutation.
    const fieldResult = testValidation.validateField('requiredField');
    expect(Object.isFrozen(fieldResult)).toBe(true);
    expect(Object.isFrozen(fieldResult.errors)).toBe(true);
    expect(Object.isFrozen(fieldResult.errors[0])).toBe(true);
    expect(Object.isFrozen(fieldResult.warnings)).toBe(true);

    const mutableResult = fieldResult as unknown as {
      valid: boolean;
      errors: Array<{ message: string; rule: string }>;
    };
    expect(() => {
      mutableResult.valid = true;
    }).toThrow(TypeError);
    expect(() => {
      mutableResult.errors.length = 0;
    }).toThrow(TypeError);
    expect(() => {
      const first = mutableResult.errors[0];
      if (first) first.message = 'tampered';
    }).toThrow(TypeError);

    // Collections returned by validateAll, validatePaths, validateSubtree, getValidationResults are frozen.
    expect(Object.isFrozen(testValidation.validateAll())).toBe(true);
    expect(Object.isFrozen(testValidation.validatePaths(['requiredField']))).toBe(true);
    expect(Object.isFrozen(testValidation.validateSubtree('requiredField'))).toBe(true);
    expect(Object.isFrozen(testValidation.validateFieldValue('requiredField', ''))).toBe(true);
    expect(Object.isFrozen(testValidation.getValidationResults())).toBe(true);

    // Cached FieldSlice value array is also deeply frozen.
    const slice = testValidation.getFieldSlice('tags');
    expect(Object.isFrozen(slice)).toBe(true);
    expect(Object.isFrozen(slice.value)).toBe(true);
    expect(() => {
      if (Array.isArray(slice.value)) {
        (slice.value as string[]).push('tampered');
      }
    }).toThrow(TypeError);

    // AsyncValidationService resolved results and waitForPending outputs are deeply frozen.
    const asyncService = new AsyncValidationService(testValidation, { debounceMs: 0 });
    asyncService.registerAsyncValidator('username', async ({ path }) => ({
      path,
      valid: false,
      message: 'Already taken',
    }));
    const emitted: Array<readonly ValidationResult[]> = [];
    const unsub = testValidation.subscribeToValidations((results) => {
      emitted.push(results);
    });

    const asyncResult = await asyncService.validateAsync('username', 'taken');
    expect(Object.isFrozen(asyncResult)).toBe(true);
    expect(Object.isFrozen(asyncResult.errors)).toBe(true);
    expect(Object.isFrozen(asyncResult.errors[0])).toBe(true);

    const resolved = asyncService.getResolvedResults();
    expect(Object.isFrozen(resolved)).toBe(true);
    expect(Object.isFrozen(resolved[0])).toBe(true);
    expect(Object.isFrozen(resolved[0]?.errors)).toBe(true);
    expect(Object.isFrozen(resolved[0]?.errors[0])).toBe(true);
    expect(() => {
      const mutableAsync = resolved[0] as unknown as { valid: boolean; errors: unknown[] };
      mutableAsync.valid = true;
    }).toThrow(TypeError);
    expect(() => {
      const mutableAsync = resolved[0] as unknown as { errors: unknown[] };
      mutableAsync.errors.length = 0;
    }).toThrow(TypeError);
    expect(Object.isFrozen(emitted[0])).toBe(true);

    const waited = await asyncService.waitForPending();
    expect(Object.isFrozen(waited)).toBe(true);

    // Summary and all nested containers remain uncorrupted and deeply frozen.
    const summary = await testValidation.getValidationSummary();
    expect(summary.valid).toBe(false);
    expect(summary.ready).toBe(false);
    expect(summary.errorsByPath['requiredField']).toEqual(['Required']);
    expect(summary.errorsByPath['username']).toEqual(['Already taken']);
    expect(Object.isFrozen(summary)).toBe(true);
    expect(Object.isFrozen(summary.results)).toBe(true);
    expect(Object.isFrozen(summary.errorsByPath)).toBe(true);
    expect(Object.isFrozen(summary.errorsByPath['requiredField'])).toBe(true);
    expect(Object.isFrozen(summary.evaluationErrors)).toBe(true);
    expect(Object.isFrozen(summary.evaluationErrors['badComputed'])).toBe(true);

    unsub();
    asyncService.destroy();
    testValidation.destroy();
    testEngine.destroy();
  });

  it('does not re-evaluate validators during structural transaction rollback', () => {
    const testEngine = new WtEngine();
    const testValidation = new WtValidation(testEngine);
    const validatorSpy = vi.fn((value: unknown) => typeof value === 'number' && value > 0);
    testValidation.registerValidator('positive', validatorSpy);
    testEngine.compile({
      amount: {
        value: 10,
        validations: [{ rule: 'positive', message: 'Positive' }],
      },
      items: { collection: { itemSchema: { price: { value: 1 } } } },
    });

    validatorSpy.mockClear();

    expect(() =>
      testEngine.batch((dispatch) => {
        dispatch({
          type: CommandType.PatchMetadata,
          path: 'temp',
          payload: { value: 1 },
          origin: CommandOrigin.User,
        });
        throw new Error('rollback after structural backup');
      }),
    ).toThrow('rollback after structural backup');

    expect(validatorSpy).not.toHaveBeenCalled();
    expect(testValidation.validateField('amount').valid).toBe(true);
    expect(validatorSpy).toHaveBeenCalledTimes(1);

    testValidation.destroy();
    testEngine.destroy();
  });

  it('guards AsyncValidationService against abort-listener destroy and re-entrant validateAsync', async () => {
    vi.useFakeTimers();
    try {
      const testEngine = new WtEngine();
      const testValidation = new WtValidation(testEngine);
      testEngine.compile({ username: { value: 'alice' } });

      // Case 1: abort listener destroys the service during superseding validateAsync.
      const destroyOnAbort = new AsyncValidationService(testValidation, { debounceMs: 5 });
      let firstSignal: AbortSignal | undefined;
      destroyOnAbort.registerAsyncValidator('username', ({ signal }) => {
        firstSignal = signal;
        return new Promise(() => {});
      });
      const pendingDestroy = destroyOnAbort.validateAsync('username', 'first');
      await vi.advanceTimersByTimeAsync(5);
      expect(firstSignal).toBeDefined();
      firstSignal?.addEventListener('abort', () => {
        destroyOnAbort.destroy();
      });
      const secondAfterDestroy = await destroyOnAbort.validateAsync('username', 'second');
      expect(secondAfterDestroy.valid).toBe(true);
      await pendingDestroy;
      expect(destroyOnAbort.getPendingPaths()).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);

      // Case 2: abort listener synchronously starts a newer validateAsync for the same path.
      const reentrant = new AsyncValidationService(testValidation, { debounceMs: 5 });
      const seenValues: unknown[] = [];
      let secondSignal: AbortSignal | undefined;
      reentrant.registerAsyncValidator('username', async ({ value, signal }) => {
        seenValues.push(value);
        if (value === 'initial') {
          secondSignal = signal;
          return new Promise(() => {});
        }
        return { path: 'username', valid: value === 'newest', message: 'Not newest' };
      });
      const initialPromise = reentrant.validateAsync('username', 'initial');
      await vi.advanceTimersByTimeAsync(5);
      let newestPromise: Promise<ValidationResult> | undefined;
      secondSignal?.addEventListener('abort', () => {
        newestPromise = reentrant.validateAsync('username', 'newest');
      });
      const staleResult = await reentrant.validateAsync('username', 'stale');
      expect(staleResult.valid).toBe(true);
      await initialPromise;
      await vi.advanceTimersByTimeAsync(5);
      const newestResult = await newestPromise;
      expect(newestResult?.valid).toBe(true);
      expect(seenValues).toEqual(['initial', 'newest']);

      reentrant.destroy();
      testValidation.destroy();
      testEngine.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('publishes the replacement results and status even if source teardown and logging throw', () => {
    const failure = new Error('Source teardown failed');
    const error = vi.fn(() => {
      throw new Error('Logger failed');
    });
    const subject = new WtEngine({ logger: { error } });
    const validator = new WtValidation(subject);
    subject.compile({ username: { value: 'alice' } });
    const destroy = vi.fn(() => {
      throw failure;
    });
    validator.setAsyncValidationSource({
      waitForPending: async () => [],
      getResolvedResults: () => [],
      destroy,
    });
    const results = vi.fn();
    const statuses: boolean[] = [];
    validator.subscribeToValidations(results);
    validator.subscribeToValidationStatus(() =>
      statuses.push(validator.getValidationStatus().ready),
    );
    const rejected = {
      path: 'username',
      valid: false,
      errors: [{ rule: 'available', message: 'Taken' }],
      warnings: [],
    };
    const next = {
      waitForPending: async () => [rejected],
      getResolvedResults: () => [rejected],
    };
    validator.setAsyncValidationSource(next);
    expect(destroy).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Async validation source destroy error:',
      failure,
    );
    expect(results).toHaveBeenCalledExactlyOnceWith([rejected]);
    expect(statuses).toEqual([false]);
    validator.clearAsyncValidationSource(next);
    expect(results).toHaveBeenLastCalledWith([]);
    expect(statuses).toEqual([false, true]);
    subject.destroy();
  });

  it('destroys replaced async validation sources and sources attached after disposal', () => {
    const testEngine = new WtEngine();
    const testValidation = new WtValidation(testEngine);
    testEngine.compile({ username: { value: 'alice' } });

    const first = new AsyncValidationService(testValidation, { debounceMs: 5 });
    const firstDestroy = vi.spyOn(first, 'destroy');
    const second = new AsyncValidationService(testValidation, { debounceMs: 5 });
    expect(firstDestroy).toHaveBeenCalledTimes(1);

    const secondDestroy = vi.spyOn(second, 'destroy');
    testValidation.destroy();
    expect(secondDestroy).toHaveBeenCalledTimes(1);

    // Attaching a new source to an already-disposed WtValidation detaches it immediately.
    const late = new AsyncValidationService(testValidation, { debounceMs: 5 });
    const pendingBefore = late.getPendingPaths();
    expect(pendingBefore).toEqual([]);
    const lateValidator = vi.fn(async () => ({ path: 'username', valid: false, message: 'Bad' }));
    late.registerAsyncValidator('username', lateValidator);
    expect(testValidation.getValidationStatus().pendingPaths).toEqual([]);
    testEngine.dispatch({
      type: CommandType.SetValue,
      path: 'username',
      payload: 'bob',
      origin: CommandOrigin.User,
    });
    expect(lateValidator).not.toHaveBeenCalled();

    testEngine.destroy();
  });
});
