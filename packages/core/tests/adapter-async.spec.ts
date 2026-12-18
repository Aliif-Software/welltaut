import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { CommandType, ErrorCode, WtValidation } from '../src';
import { getAdapterSnapshot, subscribeAdapter, type AdapterEvent } from '../src/adapter';
import { AsyncValidationService } from '../src/validation/async-validation';
import { setup } from './structured-fixtures';

const schema = { name: { value: 'Ada' } };
const path = 'name';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function observe() {
  const engine = setup(schema);
  const validation = new WtValidation(engine);
  const service = new AsyncValidationService(validation, { debounceMs: 0, timeoutMs: 20 });
  const events: AdapterEvent[] = [];
  const trace: unknown[] = [];
  const bare = vi.fn();
  const read = () => ({
    pending: service.getPendingPaths(),
    valid: validation.getValidationStatus().valid,
    snapshot: getAdapterSnapshot(engine, validation),
  });
  subscribeAdapter(engine, bare);
  subscribeAdapter(
    engine,
    (event) => {
      events.push(event);
      trace.push(read());
    },
    validation,
  );
  return { engine, validation, service, events, trace, bare, read };
}

it('publishes registration, pending, rejection, cancellation and timeout once per operation', async () => {
  const { service, events, trace, read, bare } = observe();
  const initial = read().snapshot;
  let respond = true;
  service.registerAsyncValidator(path, async () => {
    if (!respond) return new Promise<never>(() => {});
    return { path, valid: false, message: 'Taken' };
  });
  const request = service.validateAsync(path, 'Ada');
  expect(trace[1]).toStrictEqual(read());
  expect(read().pending).toEqual([path]);
  await vi.runAllTimersAsync();
  expect((await request).valid).toBe(false);
  expect(trace[2]).toStrictEqual(read());
  expect(read().valid).toBe(false);
  respond = false;
  const second = service.validateAsync(path, 'Ada');
  service.cancelPendingValidation(path);
  await second;
  expect(trace[4]).toStrictEqual(read());
  service.cancelPendingValidation(path);
  expect(events).toHaveLength(5);
  const third = service.validateAsync(path, 'Ada');
  await vi.runAllTimersAsync();
  expect((await third).valid).toBe(false);
  expect(events).toHaveLength(7);
  for (const [index, event] of events.entries()) {
    expect(event).toStrictEqual({
      compiled: false,
      snapshot: { ...initial, validation: initial.validation + index + 1 },
    });
  }
  expect(bare).not.toHaveBeenCalled();
});

it('folds commit invalidation into one publication and ignores late completions after disposal', async () => {
  const { engine, validation, service, events, trace, read } = observe();
  const resolve: (() => void)[] = [];
  service.registerAsyncValidator(
    path,
    () =>
      new Promise((done) => {
        resolve.push(() => done({ path, valid: false }));
      }),
  );
  const first = service.validateAsync(path, 'Ada');
  await vi.advanceTimersByTimeAsync(0);
  const second = service.validateAsync(path, 'Ada');
  await vi.advanceTimersByTimeAsync(0);
  resolve[0]?.();
  await first;
  expect(events).toHaveLength(3);
  engine.dispatch({ type: CommandType.SetValue, path, payload: 'Grace' });
  expect(events).toHaveLength(4);
  expect(trace[3]).toStrictEqual(read());
  expect(read().pending).toEqual([]);
  resolve[1]?.();
  await second;
  const third = service.validateAsync(path, 'Grace');
  await vi.advanceTimersByTimeAsync(0);
  validation.destroy();
  resolve[2]?.();
  await third;
  await vi.runAllTimersAsync();
  expect(events).toHaveLength(5);
});

it('prepares compile before legacy callbacks and keeps a new request alive', async () => {
  const { engine, validation, service, events, trace, read } = observe();
  service.registerAsyncValidator(path, async () => ({ path, valid: true }));
  const before = read().snapshot;
  const errors: unknown[] = [];
  subscribeAdapter(
    engine,
    () => {
      try {
        service.validateAsync(path, 'Ada');
      } catch (error) {
        errors.push(error);
      }
    },
    validation,
  );
  engine.subscribeToCompiles(() => {
    void service.validateAsync(path, 'Ada');
  });
  engine.compile(schema);
  expect(events.slice(1).map((e) => [e.compiled, e.snapshot.validation])).toEqual([
    [true, before.validation + 1],
    [false, before.validation + 2],
  ]);
  expect(errors).toEqual(
    Array.from({ length: 2 }, () =>
      expect.objectContaining({ code: ErrorCode.ReentrantTransaction }),
    ),
  );
  expect(trace[1]).toMatchObject({ pending: [] });
  expect(trace[2]).toStrictEqual(read());
  expect(read().pending).toEqual([path]);
  await vi.runAllTimersAsync();
  expect(trace[3]).toStrictEqual(read());
  expect(events).toHaveLength(4);
});

it('keeps the previous request alive when an async edit inside a batch is rolled back', async () => {
  const { service, engine, validation, events, read } = observe();
  const called = vi.fn(async () => ({ path, valid: true }));
  service.registerAsyncValidator(path, called);
  const live = service.validateAsync(path, 'Ada');
  const before = read();
  const epoch = service.getPathEpoch(path);
  let discarded: ReturnType<typeof service.validateAsync> | undefined;
  expect(() =>
    engine.batch(() => {
      service.cancelAllPending();
      discarded = service.validateAsync(path, 'Grace');
      validation.setDraft(path, { text: 'Gr', message: 'Incomplete' });
      expect(getAdapterSnapshot(engine, validation)).toBe(before.snapshot);
      expect(events).toHaveLength(2);
      throw new Error('abort');
    }),
  ).toThrow('abort');
  expect(events).toHaveLength(2);
  expect(read()).toStrictEqual(before);
  expect(read().snapshot).toBe(before.snapshot);
  expect(service.getPathEpoch(path)).toBe(epoch);
  await vi.runAllTimersAsync();
  expect((await live).valid).toBe(true);
  expect((await discarded)?.valid).toBe(true);
  expect(called).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ value: 'Ada' }));
  expect(events).toHaveLength(3);
});

it('folds accepted async work and editor changes into the outer publication after a savepoint', async () => {
  const { service, engine, validation, events, read } = observe();
  const called = vi.fn(async () => ({ path, valid: true }));
  service.registerAsyncValidator(path, called);
  const before = read();
  const draft = { text: 'typed', message: 'Incomplete' };
  let request: ReturnType<typeof service.validateAsync> | undefined;
  engine.batch(() => {
    request = service.validateAsync(path, 'Ada');
    validation.setDraft(path, draft);
    expect(() =>
      engine.batch(() => {
        service.cancelPendingValidation(path);
        validation.setDraft(path, undefined);
        throw new Error('inner');
      }),
    ).toThrow('inner');
    expect(read().snapshot).toBe(before.snapshot);
    expect(events).toHaveLength(1);
  });
  expect(events).toHaveLength(2);
  expect(events[1]).toMatchObject({
    draftChange: { kind: 'edit', path },
    snapshot: {
      ...before.snapshot,
      validation: before.snapshot.validation + 1,
      draft: before.snapshot.draft + 1,
    },
  });
  expect(read().pending).toEqual([path]);
  expect(validation.getDrafts().get(path)).toEqual(draft);
  await vi.runAllTimersAsync();
  expect((await request)?.valid).toBe(true);
  expect(called).toHaveBeenCalledTimes(1);
  expect(events).toHaveLength(3);
});
