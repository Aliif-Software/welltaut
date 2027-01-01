import { expect, it, vi } from 'vitest';

import type { Session } from '../../../bindings/typescript/protocol.mts';
import { AsyncValidationService, CommandType, WtEngine, WtValidation } from '../src';

const session = (engine: WtEngine) => (engine as unknown as { session: Session }).session;
const write = (payload: number) => ({ type: CommandType.SetValue, path: 'x', payload }) as const;
const schema = { x: { value: 1 }, computed: { rule: 'x + 1' } };
const committed = (engine: WtEngine) => {
  expect(engine.isInTransaction()).toBe(false);
  expect(session(engine).execute({ stage: { read: { read: null } } })).toMatchObject({ ok: false });
};

it('unsubscribes exactly one observer at a time', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  const observers = [vi.fn(), vi.fn(), vi.fn()];
  const stops = observers.map((listener) => engine.subscribe(listener));
  for (let i = 0; i <= 3; i++) {
    engine.dispatch(write(i + 2));
    stops[i]?.();
    stops[i]?.();
  }
  expect(observers.map((listener) => listener.mock.calls.length)).toEqual([1, 2, 3]);
  engine.destroy();
});

it('drops all old observers across destroy and reuse', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  const listeners = [vi.fn(), vi.fn(), vi.fn()];
  for (const fn of listeners) engine.subscribe(fn);
  engine.destroy();
  engine.compile(schema);
  engine.dispatch(write(2));
  for (const fn of listeners) expect(fn).not.toHaveBeenCalled();
  engine.destroy();
});

it('replaces the complete declaration set on recompile', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  expect(Object.keys(engine.getSchema())).toHaveLength(2);
  engine.compile({ a: { value: 1 }, b: { value: 2 }, c: { value: 3 } });
  expect(Object.keys(engine.getSchema())).toEqual(['a', 'b', 'c']);
  expect(engine.getBlackboard().get('x')).toBeUndefined();
  expect(engine.getBlackboard().get('computed')).toBeUndefined();
  engine.destroy();
});

it('releases async validators without sending commands to a closed session', async () => {
  const error = vi.fn();
  const engine = new WtEngine({ logger: { error } });
  engine.compile(schema);
  const service = new AsyncValidationService(new WtValidation(engine));
  const validator = vi.fn(async () => ({ path: 'x', valid: true }));
  service.registerAsyncValidator('x', validator);
  const pending = service.validateAsync('x', 1);
  engine.destroy();
  await pending;
  expect(validator).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it('disposes once and invalidates every retained handle to engine state', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  const handle = session(engine);
  const disposed = vi.fn();
  handle.onRevision(disposed);
  engine.destroy();
  engine.destroy();
  expect(engine.isCompiled()).toBe(false);
  expect(disposed.mock.calls).toEqual([[null]]);
  expect(() => handle.execute({ read: null })).toThrow('disposed');
});

it('compiles and releases multiple independent sessions without reviving handles', () => {
  const engine = new WtEngine();
  const handles: Session[] = [];
  for (let i = 0; i < 20; i++) {
    engine.compile(schema);
    handles.push(session(engine));
    engine.dispatch(write(i));
    expect(engine.exportState().values).toEqual({ x: i, computed: i + 1 });
    engine.destroy();
  }
  for (const handle of handles) expect(() => handle.execute({ read: null })).toThrow('disposed');
});

it('closes the host and Blood savepoints after commit', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  committed(engine);
  engine.batch((send) => {
    expect(engine.isInTransaction()).toBe(true);
    send(write(2));
    expect(engine.explain('computed').value).toBe(3);
  });
  committed(engine);
  expect(engine.getBlackboard().get('x')).toMatchObject({ value: 2 });
  engine.destroy();
});

it('discards provisional writes from the board and the live session on rollback', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  const before = engine.exportState();
  expect(() =>
    engine.batch((send) => {
      send(write(999));
      expect(engine.explain('computed').value).toBe(1000);
      throw new Error('cancel');
    }),
  ).toThrow('cancel');
  committed(engine);
  expect(engine.exportState()).toEqual(before);
  expect(engine.getBlackboard().get('x')).toMatchObject({ value: 1 });
  engine.destroy();
});

it('delivers no pending writes in a subsequent empty transaction', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  const observer = vi.fn();
  engine.subscribe(observer);
  engine.dispatch(write(2));
  engine.batch(() => {});
  committed(engine);
  expect(observer).toHaveBeenCalledTimes(1);
  expect(engine.exportState().values).toEqual({ x: 2, computed: 3 });
  engine.destroy();
});

it('unregisters a dependent and removes both directions of the edge', () => {
  const engine = new WtEngine();
  engine.compile(schema);
  const dependencies = () => session(engine).execute({ dependencies: 'computed' });
  expect(dependencies()).toMatchObject({ dependencies: ['x'] });
  engine.compile({ x: schema.x });
  expect(dependencies()).toMatchObject({ dependencies: [] });
  engine.dispatch(write(7));
  expect(engine.exportState().values).toEqual({ x: 7 });
  engine.destroy();
});
