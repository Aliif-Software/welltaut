import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  WtEngine,
  WtValidation,
  type ActionCommand,
} from '../src';

type Dispatch = (command: ActionCommand) => void;
const write = (payload: number): ActionCommand => ({
  type: CommandType.SetValue,
  path: 'a',
  payload,
});
const patch: ActionCommand = {
  type: CommandType.PatchMetadata,
  path: 'a',
  payload: { rule: 'b + 1' },
};
const append: ActionCommand = { type: CommandType.AppendItem, path: 'rows' };

function trackCommandReads() {
  const inspected = vi.fn();
  const command = new Proxy(patch, {
    get(target, key, receiver) {
      inspected();
      return Reflect.get(target, key, receiver);
    },
  });
  return { command, inspected };
}

function setup() {
  const engine = new WtEngine({ maxCollectionRows: 1, logger: {} });
  const validation = new WtValidation(engine);
  engine.compile({
    a: { value: 1, validations: [{ rule: 'value > 0', message: 'Positive only' }] },
    b: { rule: 'a + 1' },
    note: { visibility: { rule: 'a > 0', onHide: HiddenValueBehavior.Preserve } },
    rows: { collection: { itemSchema: { price: { value: 1 } } } },
  });
  const history = new EngineHistory(engine);
  history.attach();
  const notify = vi.fn();
  engine.subscribe(notify);
  validation.subscribeToValidations(notify);
  validation.subscribeToValidationStatus(notify);
  const snapshot = () => ({
    schema: engine.getSchema(),
    revision: engine.getSchemaRevision(),
    graph: engine.explain('a'),
    state: engine.exportState(),
    rows: engine.getCollectionRows('rows'),
    visibility: engine.evaluateVisibility(),
    validation: validation.getValidationStatus(),
    slice: validation.getFieldSlice('a'),
    history: history.depth(),
  });
  return { engine, notify, snapshot };
}

function caught(work: () => void): unknown {
  try {
    work();
  } catch (error) {
    return error;
  }
  throw new Error('Expected an exception');
}

describe('batch callback contract', () => {
  it('rejects inferred promise results and permits ordinary synchronous results', () => {
    type Callback<Result> = Parameters<typeof WtEngine.prototype.batch<Result>>[0];
    expectTypeOf<Callback<Promise<void>>>().returns.toBeNever();
    expectTypeOf<Callback<number | PromiseLike<number>>>().returns.toBeNever();
    expectTypeOf<Callback<number>>().returns.toBeNumber();
    expectTypeOf<Callback<void>>().returns.toBeVoid();
  });

  it.each([
    [patch, ErrorCode.CompileCycleDetected],
    [append, ErrorCode.CollectionLimitExceeded],
  ] as const)(
    'rolls back a caught failure in %o and permits a fresh transaction',
    (command, code) => {
      const { engine, notify, snapshot } = setup();
      const before = snapshot();
      let original: unknown;
      let again: unknown;
      const failure = caught(() =>
        engine.batch((dispatch) => {
          dispatch(write(-1));
          dispatch(append);
          original = caught(() => dispatch(command));
          try {
            dispatch(write(4));
          } catch (error) {
            again = error;
          }
        }),
      );
      expect(original).toMatchObject({ code });
      expect(failure).toBe(original);
      expect(again).toBe(original);
      expect(engine.isInTransaction()).toBe(false);
      expect(snapshot()).toEqual(before);
      expect(notify).not.toHaveBeenCalled();
      const next = engine.batch((dispatch) => {
        dispatch(append);
        dispatch(write(3));
      });
      expect(next.changes).toMatchObject({ a: 3, b: 4, 'rows[0].price': 1 });
      expect(engine.getCollectionRowKey('rows', 0)).toBe('rows#1');
      expect(notify).toHaveBeenCalled();
      engine.destroy();
    },
  );

  it('keeps the first plugin error and stops subsequent dispatch before derivation', () => {
    const { engine, notify, snapshot } = setup();
    const before = snapshot();
    const original = new Error('derivation failed');
    const deriveCommands = vi.fn((command: ActionCommand) => {
      if (command.type === CommandType.AppendItem) throw original;
      return [append];
    });
    engine.registerPlugin({
      name: 'derivation',
      init() {},
      onDestroy() {},
      deriveCommands,
      afterTransaction: notify,
    });
    const failure = caught(() =>
      engine.batch((dispatch) => {
        caught(() => dispatch(write(2)));
        caught(() => dispatch(write(3)));
      }),
    );
    expect(failure).toBe(original);
    expect(deriveCommands).toHaveBeenCalledTimes(2);
    expect(snapshot()).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
    engine.destroy();
  });

  it('isolates the failed savepoint and resumes the parent after a successful nested batch', () => {
    const { engine } = setup();
    const result = engine.batch((outer) => {
      outer(write(2));
      expect(() =>
        engine.batch((inner) => {
          inner(append);
          caught(() => inner(patch));
        }),
      ).toThrow(expect.objectContaining({ code: ErrorCode.CompileCycleDetected }));
      engine.batch((inner) => {
        expect(() => outer(patch)).toThrow(
          expect.objectContaining({ code: ErrorCode.NoActiveTransaction }),
        );
        inner(append);
      });
      outer(write(5));
    });
    expect(result.changes).toMatchObject({ a: 5, b: 6, 'rows[0].price': 1 });
    expect(engine.getCollectionRows('rows')).toHaveLength(1);
    engine.destroy();
  });

  it.each(['success', 'failure', 'destroy'] as const)(
    'expires the dispatcher after %s before reading the command',
    (outcome) => {
      const { engine } = setup();
      let retained: Dispatch | undefined;
      const batch = () =>
        engine.batch((dispatch) => {
          retained = dispatch;
          if (outcome === 'failure') throw new Error('abort');
          if (outcome === 'destroy') {
            engine.destroy();
            engine.compile({ a: { value: 1 } });
            expect(() => dispatch(write(3))).toThrow(
              expect.objectContaining({ code: ErrorCode.NoActiveTransaction }),
            );
          }
        });
      if (outcome === 'failure') expect(batch).toThrow('abort');
      else batch();
      const expired = retained;
      if (expired === undefined) throw new Error('Missing dispatcher');
      const { command, inspected } = trackCommandReads();
      const before = engine.getSchema();
      const revision = engine.getSchemaRevision();
      const reject = () =>
        expect(() => expired(command)).toThrow(
          expect.objectContaining({ code: ErrorCode.NoActiveTransaction }),
        );
      reject();
      engine.batch((dispatch) => {
        reject();
        dispatch(write(2));
      });
      expect(inspected).not.toHaveBeenCalled();
      expect(engine.getSchema()).toEqual(before);
      expect(engine.getSchemaRevision()).toBe(revision);
      expect(engine.exportState().values.a).toBe(2);
      engine.destroy();
    },
  );

  it('expires the dispatcher before engine teardown calls plugins', () => {
    const { engine } = setup();
    const { command, inspected } = trackCommandReads();
    let teardownError: unknown;
    engine.batch((dispatch) => {
      engine.registerPlugin({
        name: 'teardown',
        init() {},
        onDestroy() {
          teardownError = caught(() => dispatch(command));
        },
      });
      engine.destroy();
    });
    expect(inspected).not.toHaveBeenCalled();
    expect(teardownError).toMatchObject({ code: ErrorCode.NoActiveTransaction });
  });

  it('rejects async work and observes the rejected continuation without publishing', async () => {
    const { engine, snapshot, notify } = setup();
    const before = snapshot();
    let lateError: unknown;
    // A void-typed wrapper models JavaScript and callers whose return type has been erased.
    const callback: (dispatch: Dispatch) => void = async (dispatch) => {
      dispatch(write(-1));
      dispatch(append);
      await Promise.resolve();
      try {
        dispatch(patch);
      } catch (error) {
        lateError = error;
        throw error;
      }
    };
    expect(() => engine.batch(callback)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(lateError).toMatchObject({ code: ErrorCode.NoActiveTransaction });
    expect(snapshot()).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
    engine.destroy();
  });

  it('closes the dispatcher before inspecting a custom thenable and ignores synchronous returns', () => {
    const { engine, snapshot, notify } = setup();
    const before = snapshot();
    let expired: unknown;
    const callback: (dispatch: Dispatch) => void = (dispatch) => {
      dispatch(write(5));
      // A thenable may provide its method dynamically, without a declared property.
      return new Proxy(
        {},
        {
          get(_target, key) {
            if (key !== 'then') return undefined;
            expired = caught(() => dispatch(write(6)));
            return (_resolve: unknown, reject: (error: Error) => void) => reject(new Error('late'));
          },
        },
      );
    };
    expect(() => engine.batch(callback)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(expired).toMatchObject({ code: ErrorCode.NoActiveTransaction });
    expect(snapshot()).toEqual(before);
    expect(notify).not.toHaveBeenCalled();
    expect(
      engine.batch((dispatch) => {
        dispatch(write(7));
        return 42;
      }).changes.a,
    ).toBe(7);
    engine.destroy();
  });
});
