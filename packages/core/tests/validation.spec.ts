import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { subscribeToDraftChanges, subscribeToEditReset } from '../src/adapter';
import { CommandType, ErrorCode, FieldMetadataKey, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { HiddenValueBehavior, PrecisionMode } from '../src/core/model';
import { AsyncValidationService } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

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

  it('reports required and content issues independently unless the content rule guards empty input', () => {
    const required = { rule: ValidationRuleName.Required, message: 'Required' };
    const length = { rule: 'LEN(TRIM(value)) >= 12', message: 'Too short' };
    engine.compile({ reason: { value: '', validations: [required, length] } });
    const kinds = () => validation.getValidationStatus().issues.map((issue) => issue.kind);
    expect(kinds()).toEqual(['incomplete', 'invalid']);

    const guarded = { ...length, rule: "value == null || value == '' || LEN(TRIM(value)) >= 12" };
    engine.compile({ reason: { value: '', validations: [required, guarded] } });
    expect(kinds()).toEqual(['incomplete']);
    for (const payload of [null, '   ', ' 12345678901 ']) {
      engine.dispatch({ type: CommandType.SetValue, path: 'reason', payload });
      expect(kinds()).toEqual([payload === null ? 'incomplete' : 'invalid']);
    }
    engine.dispatch({ type: CommandType.SetValue, path: 'reason', payload: ' 123456789012 ' });
    expect(kinds()).toEqual([]);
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
  ])('discards staged $kind after an inner structural rollback (outer abort $abort)', ({ kind, abort }) => {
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
  });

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
      validation.subscribeToValidationStatus(() => events.push(`status ${validation.getValidationStatus().ready}`));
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

  it.each([true, false])('publishes one committed validator snapshot (value change %s)', (write) => {
    validation.registerValidator('accept', () => true);
    engine.compile({
      code: { value: 'saved', validations: [{ rule: 'accept', message: 'Rejected' }] },
    });
    const events: string[] = [];
    validation.subscribeToValidations((results) => events.push(`result ${results[0]?.valid}`));
    validation.subscribeToValidationStatus(() => events.push(`status ${validation.getValidationStatus().ready}`));
    engine.batch((send) => {
      if (write) send({ type: CommandType.SetValue, path: 'code', payload: 'changed' });
      validation.registerValidator('accept', (value) => value !== (write ? 'changed' : 'saved'));
      expect(events).toEqual([]);
    });
    expect(events).toEqual(['result false', 'status false']);
  });

  it('rejects preview plugin registrations before installation and permits real transactions', () => {
    validation.registerValidator('accept', () => true);
    engine.registerPlugin({
      name: 'replace-validator',
      init() {},
      onDestroy() {},
      deriveCommands: () => {
        validation.registerValidator('accept', (value) => value === 'candidate');
        return [];
      },
    });
    engine.compile({
      code: { value: 'saved', validations: [{ rule: 'accept', message: 'Rejected' }] },
    });
    const results = vi.fn();
    const status = vi.fn();
    validation.subscribeToValidations(results);
    validation.subscribeToValidationStatus(status);
    const revision = validation.getValidationStatusRevision();
    expect(() =>
      engine.preview([
        { type: CommandType.PatchMetadata, path: 'code', payload: { validations: [] } },
        { type: CommandType.SetValue, path: 'code', payload: 'candidate' },
      ]),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.InvalidCommand,
        details: expect.objectContaining({ reason: 'previewMutation' }),
      }),
    );
    expect(validation.validateField('code').valid).toBe(true);
    expect(validation.getValidationStatusRevision()).toBe(revision);
    expect(results).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    engine.dispatch({ type: CommandType.SetValue, path: 'code', payload: 'real' });
    expect(validation.validateField('code').valid).toBe(false);
    expect(validation.validateFieldValue('code', 'candidate').valid).toBe(true);
    expect(results).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledOnce();
  });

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
    validation.subscribeToValidationStatus(() => events.push(`status ${validation.getValidationStatus().ready}`));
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
    const replace = () => engine.execute([{ type: CommandType.RemoveItem, path: 'rows', index: 0 }, field]);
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
    validation.subscribeToValidations((results) => seen.push(results.map((result) => result.valid)));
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
    validation.subscribeToValidationStatus(() => statuses.push(validation.getValidationStatus().ready));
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
});
