import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  HiddenValueBehavior,
  WtEngine,
  WtValidation,
  type AsyncValidationRequest,
  type ValidationResult,
  type WtSchema,
} from '../src';
import { rows, setup } from './structured-fixtures';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function fixture(schema: WtSchema, path = 'name') {
  const engine = setup(schema);
  const validation = new WtValidation(engine);
  const service = new AsyncValidationService(validation, { debounceMs: 0 });
  const reject = vi.fn(async ({ value }: AsyncValidationRequest) => ({
    path,
    valid: false,
    message: `Rejected ${value}`,
  }));
  service.registerAsyncValidator(path, reject);
  const request = () => service.validateAsync(path, engine.explain(path).value ?? null);
  async function expectDiscarded(result: Promise<ValidationResult> | undefined) {
    expect(service.getPendingPaths()).toEqual([]);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ path, valid: true });
    expect(reject).not.toHaveBeenCalled();
    expect(service.getResolvedResults()).toEqual([]);
    expect(validation.getValidationStatus()).toMatchObject({ ready: true, issues: [] });
  }
  return { engine, validation, service, reject, request, expectDiscarded };
}

describe('async requests staged in a batch', () => {
  it('discards a request superseded by a later write even when the batch restores the original value', async () => {
    const { engine, request, expectDiscarded } = fixture({ name: { value: 'original' } });
    let result: Promise<ValidationResult> | undefined;
    engine.batch((send) => {
      send({ type: CommandType.SetValue, path: 'name', payload: 'temporary' });
      result = request();
      send({ type: CommandType.SetValue, path: 'name', payload: 'original' });
    });
    await expectDiscarded(result);
  });

  it('discards a request when its value is deleted', async () => {
    const { engine, request, expectDiscarded } = fixture({ name: { value: 'old' } });
    let result: Promise<ValidationResult> | undefined;
    engine.batch((send) => {
      result = request();
      send({ type: CommandType.Delete, path: 'name' });
    });
    await expectDiscarded(result);
  });

  it('keeps a candidate that matches the committed value and snapshots mutable input', async () => {
    const { engine, service, reject } = fixture({ name: { value: ['old'] } });
    let result: Promise<ValidationResult> | undefined;
    engine.batch((send) => {
      const candidate = ['new'];
      result = service.validateAsync('name', candidate);
      candidate[0] = 'other';
      send({ type: CommandType.SetValue, path: 'name', payload: ['new'] });
    });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ valid: false });
    expect(reject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: ['new'] }));
  });

  it('keeps only the check requested for the new input after a write', async () => {
    const { engine, service, reject, request } = fixture({ name: { value: 'old' } });
    let previous: Promise<ValidationResult> | undefined;
    let current: Promise<ValidationResult> | undefined;
    engine.batch((send) => {
      previous = request();
      send({ type: CommandType.SetValue, path: 'name', payload: 'new' });
      current = request();
    });
    expect(service.getPendingPaths()).toEqual(['name']);
    await vi.runAllTimersAsync();
    await expect(previous).resolves.toMatchObject({ valid: true });
    await expect(current).resolves.toMatchObject({ valid: false });
    expect(reject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: 'new' }));
  });

  it('does not start a check after its input changes in a nested batch', async () => {
    const { engine, request, expectDiscarded } = fixture({ name: { value: 'old' } });
    let result: Promise<ValidationResult> | undefined;
    engine.batch(() => {
      result = request();
      engine.batch((send) => {
        send({ type: CommandType.SetValue, path: 'name', payload: 'new' });
      });
    });
    await expectDiscarded(result);
  });

  it.each([HiddenValueBehavior.Preserve, HiddenValueBehavior.Reset])(
    'discards a hidden check with %s on hide',
    async (onHide) => {
      const { engine, validation, request, expectDiscarded } = fixture({
        show: { value: true },
        name: { value: 'old', visibility: { rule: 'show', onHide } },
      });
      let result: Promise<ValidationResult> | undefined;
      engine.batch((send) => {
        result = request();
        send({ type: CommandType.SetValue, path: 'show', payload: false });
      });
      await expectDiscarded(result);
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: true });
      expect(validation.getValidationStatus().ready).toBe(true);
    },
  );

  it.each([undefined, 'old', 'new'])('discards the removed row’s check with replacement %s', async (replacement) => {
    const { engine, request, expectDiscarded } = fixture({ items: rows({ name: { value: 'old' } }) }, 'items[0].name');
    engine.appendItem('items');
    const first = engine.getCollectionRowKey('items', 0);
    let result: Promise<ValidationResult> | undefined;
    engine.batch((send) => {
      result = request();
      send({ type: CommandType.RemoveItem, path: 'items', index: 0 });
      if (replacement !== undefined)
        send({ type: CommandType.AppendItem, path: 'items', payload: { name: replacement } });
    });
    expect(engine.getCollectionRowKey('items', 0)).not.toBe(first);
    await expectDiscarded(result);
  });

  it('discards a nested field check when a parent row is replaced', async () => {
    const { engine, request, expectDiscarded } = fixture(
      { orders: rows({ items: rows({ name: { value: 'same' } }) }) },
      'orders[0].items[0].name',
    );
    engine.appendItem('orders');
    engine.appendItem('orders[0].items');
    let result: Promise<ValidationResult> | undefined;
    engine.batch((send) => {
      result = request();
      send({ type: CommandType.RemoveItem, path: 'orders', index: 0 });
      send({ type: CommandType.AppendItem, path: 'orders' });
      send({ type: CommandType.AppendItem, path: 'orders[0].items' });
    });
    expect(engine.explain('orders[0].items[0].name').value).toBe('same');
    await expectDiscarded(result);
  });

  it('allows checks on the replacement row and preserves them across presentation moves', async () => {
    const path = 'items[0].name';
    const { engine, validation, request, reject } = fixture({ items: rows({ name: { value: 'same' } }) }, path);
    engine.appendItem('items');
    let current: Promise<ValidationResult> | undefined;
    engine.batch((send) => {
      send({ type: CommandType.RemoveItem, path: 'items', index: 0 });
      send({ type: CommandType.AppendItem, path: 'items' });
      send({ type: CommandType.AppendItem, path: 'items' });
      current = request();
      const rowKey = engine.getCollectionRowKey('items', 0);
      if (!rowKey) throw new Error('Missing replacement key');
      send({ type: CommandType.MoveItem, path: 'items', rowKey, toPosition: 1 });
    });
    await vi.runAllTimersAsync();
    await expect(current).resolves.toMatchObject({ valid: false });
    expect(reject).toHaveBeenCalledTimes(1);
    expect(validation.getValidationStatus().issues).toMatchObject([
      { path, rowKey: engine.getCollectionRowKey('items', 0) },
    ]);
  });

  it('preserves a candidate check when a nested edit rolls back', async () => {
    const { engine, service, reject } = fixture({ name: { value: 'old' } });
    let result: Promise<ValidationResult> | undefined;
    engine.batch(() => {
      result = service.validateAsync('name', 'candidate');
      expect(() =>
        engine.batch((send) => {
          send({ type: CommandType.SetValue, path: 'name', payload: 'new' });
          throw new Error('rollback');
        }),
      ).toThrow('rollback');
    });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ valid: false });
    expect(reject).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: 'candidate' }));
  });

  it('destroys AsyncValidationService immediately when validation.destroy() runs inside a batch', async () => {
    const { engine, validation, service, reject } = fixture({ name: { value: 'old' } });
    let pending: Promise<ValidationResult> | undefined;
    engine.batch(() => {
      pending = service.validateAsync('name', 'new');
      validation.destroy();
    });
    await vi.runAllTimersAsync();
    expect(reject).not.toHaveBeenCalled();
    expect(service.getPendingPaths()).toEqual([]);
    await expect(pending).resolves.toMatchObject({ valid: true });
    engine.destroy();
  });

  it('destroys a newly attached AsyncValidationService immediately when a nested batch rolls back', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ name: { value: 'old' } });
    const reject = vi.fn(async () => ({ path: 'name', valid: false, message: 'bad' }));
    let nestedService: AsyncValidationService | undefined;
    let pending: Promise<ValidationResult> | undefined;
    engine.batch(() => {
      expect(() =>
        engine.batch(() => {
          nestedService = new AsyncValidationService(validation, { debounceMs: 10 });
          nestedService.registerAsyncValidator('name', reject);
          pending = nestedService.validateAsync('name', 'new');
          throw new Error('inner rollback');
        }),
      ).toThrow('inner rollback');
      expect(nestedService?.getPendingPaths()).toEqual([]);
    });
    await vi.runAllTimersAsync();
    expect(reject).not.toHaveBeenCalled();
    await expect(pending).resolves.toMatchObject({ valid: true });
    engine.destroy();
  });
});
