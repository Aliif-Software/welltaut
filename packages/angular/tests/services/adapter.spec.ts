import '@angular/compiler';
import { computed, isSignal, isWritableSignal, signal } from '@angular/core';
import {
  CommandType,
  ErrorCode,
  ValidationRuleName,
  WtEngine,
  type ChangeSet,
  type WtSchema,
} from '@welltaut/core';
import { getAdapterSnapshot, subscribeAdapter } from '@welltaut/core/adapter';
import { assert, describe, expect, it, vi } from 'vitest';

import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtHistoryService } from '../../src/services/wt-history.service';

const required = { rule: ValidationRuleName.Required, message: 'Required' };
const schema = { qty: { value: 1, validations: [required] }, total: { rule: 'qty * 2' } };

describe('Angular committed adapter', () => {
  it('publishes signals, validation and history before changes$ with one notification per commit', () => {
    const service = new WtEngineService();
    const history = new WtHistoryService(service);
    const observed: unknown[] = [];
    const field = service.selectFieldSlice('qty');
    const read = () => ({
      version: service.version(),
      value: service.getValue('qty'),
      slice: field(),
      state: service.state(),
      results: service.validations(),
      undo: history.canUndo(),
      redo: history.canRedo(),
    });
    const changes: ChangeSet[] = [];
    service.changes$.subscribe((change) => {
      changes.push(change);
      observed.push(read());
    });
    const compile = vi.fn();
    const state = vi.fn();
    service.onCompile(compile);
    service.onStateChange(state);
    try {
      service.compile(schema);
      const engine = service.getEngine();
      assert.isOk(engine);
      const before = read();
      const cs = engine.dispatch({ type: CommandType.SetValue, path: 'qty', payload: '' });
      expect(changes[0]).toBe(cs);
      expect(observed[0]).toStrictEqual(read());
      expect(observed[0]).toMatchObject({
        version: before.version + 1,
        value: '',
        undo: true,
        redo: false,
        slice: { isValid: false },
        results: [expect.objectContaining({ valid: false })],
      });
      history.undo();
      expect(observed[1]).toStrictEqual(read());
      expect(observed[1]).toMatchObject({ undo: false, redo: true });
      history.redo();
      expect(observed[2]).toStrictEqual(read());
      const after = read();
      service.dispatch({
        type: CommandType.PatchMetadata,
        path: 'qty',
        payload: { validations: [] },
      });
      expect(read().version).toBe(after.version + 1);
      expect(read().state).toBe(after.state);
      expect(read().slice.isValid).toBe(true);
      expect(changes).toHaveLength(3);
      expect(state).toHaveBeenCalledTimes(5);
      engine.compile(schema);
      expect(service.getValue('qty')).toBe(1);
      expect(compile).toHaveBeenCalledTimes(2);
      expect(state).toHaveBeenCalledTimes(6);
      expect(changes).toHaveLength(3);
    } finally {
      history.ngOnDestroy();
      service.ngOnDestroy();
    }
  });

  it('switches once even at equal or lower clocks, preserves failed candidates and drops stale owners', () => {
    const service = new WtEngineService();
    const changes = vi.fn();
    const compile = vi.fn();
    const state = vi.fn();
    service.changes$.subscribe(changes);
    service.onCompile(compile);
    service.onStateChange(state);
    const selected = service.selectFieldSlice('qty');
    const stale: WtEngine[] = [];
    try {
      service.compile(schema);
      for (const [i, value] of [1, 2, 3].entries()) {
        const prior = service.getEngine();
        assert.isOk(prior);
        if (i > 0) service.setValue('qty', 9);
        const previous = selected();
        const version = service.version();
        const clock = getAdapterSnapshot(prior);
        expect(() => service.compile({ bad: { rule: 'bad' } }, { engineOptions: {} })).toThrow();
        expect(service.getEngine()).toBe(prior);
        expect(service.version()).toBe(version);
        expect(getAdapterSnapshot(prior)).toBe(clock);
        expect(selected()).toBe(previous);
        service.compile({ qty: { value } }, { engineOptions: {} });
        const engine = service.getEngine();
        assert.isOk(engine);
        expect(getAdapterSnapshot(engine).version).toBeLessThanOrEqual(clock.version);
        expect(selected()).not.toBe(previous);
        expect(selected().value).toBe(value);
        expect(service.version()).toBe(version + 1);
        expect(() => getAdapterSnapshot(prior)).toThrow();
        stale.push(prior);
      }
      for (const old of stale) {
        old.compile(schema);
        old.dispatch({ type: CommandType.SetValue, path: 'qty', payload: 99 });
        old.destroy();
      }
      expect(selected().value).toBe(3);
      expect(compile).toHaveBeenCalledTimes(4);
      expect(state).toHaveBeenCalledTimes(6);
      expect(changes).toHaveBeenCalledTimes(2);
      const engine = service.getEngine();
      assert.isOk(engine);
      const errors: unknown[] = [];
      const stop = subscribeAdapter(engine, () => {
        try {
          service.compile(schema, { engineOptions: {} });
        } catch (error) {
          errors.push(error);
        }
      });
      service.setValue('qty', 4);
      expect(errors).toEqual([expect.objectContaining({ code: ErrorCode.ReentrantTransaction })]);
      expect(service.getEngine()).toBe(engine);
      stop();
    } finally {
      service.ngOnDestroy();
    }
  });

  it.each(['preview', 'validation', 'batch'])(
    'never caches a staged row or an access error on the first %s read',
    (mode) => {
      const service = new WtEngineService();
      service.compile({
        items: { collection: { itemSchema: { qty: { validations: [required] } } } },
      });
      const engine = service.getEngine();
      const validation = service.getValidation();
      assert.isOk(engine);
      assert.isOk(validation);
      const prior = getAdapterSnapshot(engine, validation);
      const numeric = service.collectionRowKeys('items');
      const committed = numeric();
      const count = computed(() => numeric().length);
      const rows = service.collectionRowKeys('items', 'presentation');
      const field = service.selectFieldSlice('items[0].qty');
      const status = service.selectValidationStatus();
      const results = service.validations.asReadonly();
      expect(isWritableSignal(service.validations)).toBe(true);
      expect(isSignal(rows)).toBe(true);
      const append = { type: CommandType.AppendItem, path: 'items' } as const;
      const staged = () => {
        expect(getAdapterSnapshot(engine, validation)).toBe(prior);
        expect(numeric()).toBe(committed);
        expect(count()).toBe(0);
        for (const read of [rows, field, status, service.validations, results]) {
          expect(read).toThrow(
            expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
          );
        }
      };
      try {
        if (mode === 'preview') engine.withPreview([append], staged);
        else if (mode === 'validation') validation.withPreview([append], staged);
        else
          expect(() =>
            engine.batch((send) => {
              send(append);
              staged();
              throw new Error('abort staged rows');
            }),
          ).toThrow('abort staged rows');
        expect(getAdapterSnapshot(engine, validation)).toBe(prior);
        expect(numeric()).toBe(committed);
        expect(rows()).toEqual([]);
        expect(field().value).toBeUndefined();
        expect(status()?.ready).toBe(true);
        expect(results()).toEqual([]);
        expect(service.validations()).toBe(results());
        engine.appendItem('items');
        expect(rows()).toHaveLength(1);
        expect(count()).toBe(1);
        expect(status()?.ready).toBe(false);
        expect(field().isValid).toBe(false);
        expect(results()).toHaveLength(1);
      } finally {
        service.ngOnDestroy();
      }
    },
  );

  it('shares each requested snapshot across observers and leaves unrelated selectors cold', () => {
    const service = new WtEngineService();
    const fields: WtSchema = {
      amount: { value: 1, validations: [{ rule: 'value > limit', message: 'Low' }] },
      limit: { value: 0 },
      total: { rule: 'limit * 2' },
    };
    const size = 4096;
    for (let i = 0; i < size; i++) fields['other' + i] = { value: i };
    service.compile(fields);
    const validation = service.getValidation();
    const engine = service.getEngine();
    assert.isOk(engine);
    assert.isOk(validation);
    const getSlice = vi.spyOn(validation, 'getFieldSlice');
    const getResults = vi.spyOn(validation, 'getValidationResults');
    const snapshots = vi.spyOn(engine, 'getBlackboard');
    try {
      const paths = Object.keys(fields);
      const calls: string[] = [];
      const selectors = paths.map((path) => {
        const select = service.selectFieldSlice(path);
        return computed(() => {
          const value = select();
          calls.push(path);
          return value;
        });
      });
      const previous = selectors.map((read) => read());
      calls.length = 0;
      getSlice.mockClear();
      service.setValue('limit', 2);
      const next = selectors.map((read) => read());
      expect(calls.sort()).toEqual(['amount', 'limit', 'total']);
      expect(getSlice).toHaveBeenCalledTimes(3);
      expect(next[0]?.isValid).toBe(false);
      expect(next[3]).toBe(previous[3]);
      expect(getResults).not.toHaveBeenCalled();
      expect(snapshots).not.toHaveBeenCalled();
      const states: unknown[] = [];
      const results: unknown[] = [];
      const subscribers = Array.from({ length: 32 }, () => [
        service.state$.subscribe((current) => states.push(current)),
        service.validations$.subscribe((current) => results.push(current)),
      ]);
      expect(new Set(states).size).toBe(1);
      expect(new Set(results).size).toBe(1);
      service.setValue('limit', 0);
      expect(states).toHaveLength(64);
      expect(results).toHaveLength(64);
      expect(new Set(states).size).toBe(2);
      expect(new Set(results).size).toBe(2);
      expect(getResults).toHaveBeenCalledTimes(2);
      expect(snapshots).toHaveBeenCalledTimes(2);
      for (const pair of subscribers) for (const subscription of pair) subscription.unsubscribe();
    } finally {
      snapshots.mockRestore();
      getResults.mockRestore();
      getSlice.mockRestore();
      service.ngOnDestroy();
    }
  });

  it('selects numeric and presentation order independently across sparse nested rows', () => {
    const service = new WtEngineService();
    service.compile({
      items: {
        collection: {
          itemSchema: {
            parts: { collection: { itemSchema: { price: {} } } },
          },
        },
      },
    });
    const path = 'items[8].parts';
    const engine = service.getEngine();
    assert.isOk(engine);
    try {
      engine.importState({
        version: 1,
        values: { [path + '[7].price']: 4 },
        errors: {},
        rowKeys: {
          items: [
            { key: 'left', index: 1 },
            { key: 'right', index: 8 },
          ],
          [path]: [
            { key: 'a', index: 2 },
            { key: 'b', index: 7 },
          ],
        },
      });
      const numeric = service.collectionRowKeys('items');
      const presentation = service.collectionRowKeys('items', 'presentation');
      const parts = service.collectionRowKeys(path, 'presentation');
      const original = numeric();
      const children = parts();
      expect(presentation()).toEqual(['left', 'right']);
      service.moveItemByKey('items', 'right', 0);
      expect(presentation()).toEqual(['right', 'left']);
      expect(numeric()).toBe(original);
      expect(parts()).toBe(children);
      service.moveItemByKey(path, 'b', 0);
      expect(parts()).toEqual(['b', 'a']);
      expect(Object.isFrozen(parts())).toBe(true);
      expect(service.collectionRowKeys(path, 'numeric')()).toEqual(['a', 'b']);
      expect(service.fieldPathForRowKey(path, 'b', 'price')).toBe(path + '[7].price');
      service.removeItem(path, 2);
      expect(parts()).toEqual(['b']);
      service.removeItem('items', 8);
      expect(parts()).toEqual([]);
      service.compile({ only: { value: 1 } });
      expect(parts()).toEqual([]);
    } finally {
      service.ngOnDestroy();
    }

    const uncompiled = new WtEngineService();
    expect(uncompiled.collectionRowKeys('items', 'presentation')()).toEqual([]);
    uncompiled.ngOnDestroy();
  });

  it('invalidates committed signal caches on dynamic path or scope changes and writable validation writes', () => {
    const service = new WtEngineService();
    service.compile({ a: { value: 1 }, b: { value: 2 } });
    try {
      const path = signal('a');
      const scope = signal<readonly string[]>(['a']);
      const slice = service.selectFieldSlice(path);
      const status = service.selectValidationStatus(() => scope());
      expect(slice().value).toBe(1);
      expect(status()?.ready).toBe(true);
      const custom = Object.freeze([
        { path: 'a', valid: false, errors: [{ rule: 'custom', message: 'Custom' }], warnings: [] },
      ]);
      service.validations.set(custom);
      expect(service.validations()).toBe(custom);

      path.set('b');
      scope.set(['b']);
      service.batch(() => {
        expect(() => slice()).toThrow(
          expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
        );
        expect(() => status()).toThrow(
          expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
        );
        expect(service.validations()).toBe(custom);
      });
    } finally {
      service.ngOnDestroy();
    }
  });
});
