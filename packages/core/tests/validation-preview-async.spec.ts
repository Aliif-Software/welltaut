import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  HiddenValueBehavior,
  ValidationRuleName,
  WtValidation,
  type AsyncValidationRequest,
} from '../src';
import { rows, setup } from './structured-fixtures';

describe('preview readiness', () => {
  it('ignores committed passes and failures, never cancels pending checks or schedules new ones', async () => {
    const engine = setup({
      show: { value: true },
      a: { value: 'a' },
      b: { value: 'b' },
      c: { value: 'c' },
      hidden: { value: 'no', visibility: { rule: 'show', onHide: HiddenValueBehavior.Reset } },
      name: {
        value: '',
        validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
      },
      calc: { rule: '1 / 0', validations: [{ rule: 'false', message: 'No result' }] },
      items: rows({ code: { value: 'id' } }),
    });
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    const aborted = vi.fn();
    let finish: () => void = () => {
      throw new Error('Check did not start');
    };
    const validator = vi.fn(async ({ path, signal }: AsyncValidationRequest) => {
      if (path === 'c') {
        signal.addEventListener('abort', aborted);
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      }
      return { path, valid: path !== 'b', message: 'Taken' };
    });
    const added = 'items[0].code';
    const registered = ['a', 'b', 'c', 'hidden', 'name', 'calc', added];
    vi.useFakeTimers();
    try {
      for (const path of registered) service.registerAsyncValidator(path, validator);
      const passed = service.validateAsync('a', 'a');
      const failed = service.validateAsync('b', 'b');
      const pending = service.validateAsync('c', 'c');
      await vi.advanceTimersByTimeAsync(0);
      expect((await passed).valid).toBe(true);
      expect((await failed).valid).toBe(false);
      expect(validator).toHaveBeenCalledTimes(3);
      const before = validation.getValidationStatus({});
      expect(before.pendingPaths).toEqual(['c']);
      expect(before.errorsByPath.b).toEqual(['Taken']);
      expect(before).not.toHaveProperty('unverifiedPaths');
      const epochs = registered.map((path) => service.getPathEpoch(path));
      const timers = vi.getTimerCount();
      const notify = vi.fn();
      validation.subscribeToValidationStatus(notify);
      const check = vi.spyOn(service, 'validateAsync');
      const cancel = vi.spyOn(service, 'cancelPendingValidation');
      const committed = vi.spyOn(service, 'getResolvedResults');
      const untouched = validation.withPreview([], (view) =>
        view.getValidationStatus(['c', 'a', 'b', 'a']),
      );
      expect(untouched).toMatchObject({
        valid: true,
        ready: false,
        issues: [],
        unverifiedPaths: ['c', 'a', 'b'],
        pendingPaths: [],
      });
      expect(Object.isFrozen(untouched.unverifiedPaths)).toBe(true);
      const project = (abort: boolean) =>
        validation.withPreview(
          [
            { type: CommandType.SetValue, path: 'a', payload: 'different' },
            { type: CommandType.SetValue, path: 'name', payload: 'D' },
            { type: CommandType.SetValue, path: 'c', payload: 'change' },
            { type: CommandType.SetValue, path: 'show', payload: false },
            { type: CommandType.AppendItem, path: 'items' },
          ],
          (view) => {
            const visible = view.getValidationStatus();
            expect(visible).toMatchObject({
              ready: false,
              valid: false,
              pendingPaths: [],
              unverifiedPaths: ['a', 'b', 'c', 'calc', added, 'name'],
              errorsByPath: { calc: ['No result'] },
            });
            expect(Object.keys(visible.evaluationErrors)).toEqual(['calc']);
            expect(view.getValidationStatus(['name'])).toMatchObject({
              valid: true,
              ready: false,
              unverifiedPaths: ['name'],
            });
            const excluded = view.getValidationStatus(['hidden', 'show']);
            expect(excluded.ready).toBe(true);
            expect(excluded).not.toHaveProperty('unverifiedPaths');
            const rowKey = view.getCollectionRows('items')[0]?.key ?? '';
            expect(
              view.getValidationStatus({ scopes: [{ kind: 'row', path: 'items', rowKey }] })
                .unverifiedPaths,
            ).toEqual([added]);
            if (abort) throw new Error('abort');
          },
        );
      project(false);
      expect(() => project(true)).toThrow('abort');
      expect(() =>
        validation.withPreview(
          [
            { type: CommandType.SetValue, path: 'c', payload: 'change' },
            { type: CommandType.SetValue, path: 'calc', payload: 5 },
          ],
          () => {},
        ),
      ).toThrow();
      expect(vi.getTimerCount()).toBe(timers);
      for (const call of [check, cancel, committed, aborted, notify])
        expect(call).not.toHaveBeenCalled();
      expect(validator).toHaveBeenCalledTimes(3);
      expect(registered.map((path) => service.getPathEpoch(path))).toEqual(epochs);
      expect(validation.getValidationStatus({})).toStrictEqual(before);
      finish();
      expect((await pending).valid).toBe(true);
      expect(service.getPendingPaths()).toEqual([]);
      expect(aborted).not.toHaveBeenCalled();
      expect(validation.getValidationStatus({ scopes: [{ kind: 'field', path: 'c' }] }).ready).toBe(
        true,
      );
    } finally {
      engine.destroy();
      vi.useRealTimers();
    }
  });

  it('does not transfer a draft or pending answer to a reused row slot', async () => {
    const engine = setup({ items: rows({ qty: { value: 1 } }) });
    engine.appendItem('items');
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    const path = 'items[0].qty';
    const original = engine.getCollectionRowKey('items', 0) ?? '';
    validation.setDraft(path, { text: '-', message: 'Complete quantity' });
    const aborted = vi.fn();
    let complete: (() => void) | undefined;
    service.registerAsyncValidator(path, async ({ signal }) => {
      signal.addEventListener('abort', aborted);
      await new Promise<void>((resolve) => {
        complete = resolve;
      });
      return { path, valid: false, message: 'Old row' };
    });
    const commands = [
      { type: CommandType.RemoveItem, path: 'items', index: 0 },
      { type: CommandType.AppendItem, path: 'items' },
    ] as const;
    vi.useFakeTimers();
    try {
      const pending = service.validateAsync(path, 1);
      await vi.advanceTimersByTimeAsync(0);
      const revision = validation.getValidationStatusRevision();
      const replacement = validation.withPreview([...commands], (view) => {
        const rowKey = view.getCollectionRows('items')[0]?.key ?? '';
        expect(rowKey).not.toBe(original);
        expect(
          view.getValidationStatus({ scopes: [{ kind: 'row', path: 'items', rowKey }] }),
        ).toMatchObject({
          ready: false,
          valid: true,
          issues: [],
          pendingPaths: [],
          unverifiedPaths: [path],
        });
        expect(
          view.getValidationStatus({ scopes: [{ kind: 'row', path: 'items', rowKey: original }] })
            .issues[0],
        ).toMatchObject({ kind: ValidationRuleName.Unavailable, rowKey: original });
        return rowKey;
      });
      expect(validation.getValidationStatusRevision()).toBe(revision);
      expect(validation.getValidationStatus({})).toMatchObject({
        valid: false,
        pendingPaths: [path],
      });
      expect(aborted).not.toHaveBeenCalled();
      engine.execute([...commands]);
      expect(engine.getCollectionRowKey('items', 0)).toBe(replacement);
      expect(aborted).toHaveBeenCalledOnce();
      const committed = validation.getValidationStatusRevision();
      complete?.();
      await pending;
      await vi.runAllTimersAsync();
      expect(validation.getValidationStatusRevision()).toBe(committed);
      expect(validation.getValidationStatus({})).toMatchObject({
        valid: true,
        ready: false,
        issues: [],
      });
    } finally {
      engine.destroy();
      vi.useRealTimers();
    }
  });

  it('uses a conservative answer without calling an opaque async source', () => {
    const validation = new WtValidation(
      setup({
        title: { value: 'A' },
        group: { group: true },
        'group.cost': { rule: '1 + 1' },
        entries: rows({}),
      }),
    );
    const source = {
      getPendingPaths: vi.fn(() => []),
      getResolvedResults: vi.fn(() => []),
      waitForPending: vi.fn(async () => []),
      cancelAllPending: vi.fn(),
      invalidateForChangeSet: vi.fn(),
      destroy: vi.fn(),
    };
    validation.setAsyncValidationSource(source);
    const status = validation.withPreview([], (view) => view.getValidationStatus());
    expect(status).toMatchObject({
      unverifiedPaths: ['group.cost', 'title'],
      ready: false,
      valid: true,
      pendingPaths: [],
    });
    for (const callback of Object.values(source)) expect(callback).not.toHaveBeenCalled();
  });
});
