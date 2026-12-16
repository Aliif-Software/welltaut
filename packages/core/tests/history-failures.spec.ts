import { describe, expect, it, vi } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  EngineHistory,
  MigrationPolicyKind,
  WtEngine,
  WtValidation,
  type EngineValue,
} from '../src';

describe('history failures', () => {
  it('keeps EngineHistory consistent on listener throw, failed migrate(), and throwing plugin onCompile()', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 } });
    const history = new EngineHistory(engine);
    history.attach();
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 2,
      origin: CommandOrigin.User,
    });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 3,
      origin: CommandOrigin.User,
    });

    let observedValueDuringUndo: EngineValue | undefined;
    const unsub = history.subscribe(() => {
      const node = engine.getBlackboard().get('x');
      observedValueDuringUndo = node?.kind === 'value' ? node.value : undefined;
    });
    history.undo();
    expect(observedValueDuringUndo).toBe(2);
    unsub();

    let callCount = 0;
    expect(() =>
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (snap) => {
          callCount += 1;
          if (callCount === 3) throw new Error('redo migrate fail');
          return { ...snap, schemaVersion: '2.0' };
        },
      }),
    ).toThrow('redo migrate fail');
    expect(history.depth()).toEqual({ undo: 1, redo: 1 });
    expect(history.undo()).toBe(true);

    const loggedErrors: unknown[][] = [];
    const isolatedEngine = new WtEngine({
      logger: {
        error: (...args: unknown[]) => {
          loggedErrors.push(args);
        },
      },
    });
    isolatedEngine.compile({ x: { value: 1 } });
    const isolatedHistory = new EngineHistory(isolatedEngine);
    isolatedHistory.attach();
    isolatedEngine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 2,
      origin: CommandOrigin.User,
    });
    expect(isolatedHistory.depth()).toEqual({ undo: 1, redo: 0 });

    const afterPluginCompile = vi.fn();
    const afterListener = vi.fn();
    isolatedEngine.registerPlugin({
      name: 'bad-compile',
      init: () => {},
      onCompile: () => {
        throw new Error('onCompile boom');
      },
      onDestroy: () => {},
    });
    isolatedEngine.registerPlugin({
      name: 'good-compile',
      init: () => {},
      onCompile: afterPluginCompile,
      onDestroy: () => {},
    });
    isolatedEngine.subscribeToCompiles(() => {
      throw new Error('listener boom');
    });
    isolatedEngine.subscribeToCompiles(afterListener);

    expect(() => isolatedEngine.compile({ y: { value: 10 } })).not.toThrow();
    expect(afterPluginCompile).toHaveBeenCalledTimes(1);
    expect(afterListener).toHaveBeenCalledTimes(1);
    expect(loggedErrors.some((args) => args[0] === 'Plugin onCompile error:')).toBe(true);
    expect(loggedErrors.some((args) => args[0] === 'Compile listener error:')).toBe(true);
    expect(isolatedEngine.getBlackboard().get('y')).toEqual({ kind: 'value', value: 10 });
    expect(isolatedHistory.depth()).toEqual({ undo: 0, redo: 0 });
    isolatedHistory.detach();
    history.detach();
  });

  it('isolates throwing EngineHistory listeners and avoids caching mid-transaction validateField()', () => {
    const logged: unknown[][] = [];
    const engine = new WtEngine({
      logger: { error: (...args: unknown[]) => logged.push(args) },
    });
    engine.compile({ a: { value: 1 } });
    const history = new EngineHistory(engine);
    const secondListener = vi.fn();
    history.subscribe(() => {
      throw new Error('history listener boom');
    });
    history.subscribe(secondListener);

    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 2,
        origin: CommandOrigin.User,
      }),
    ).not.toThrow();
    expect(secondListener).toHaveBeenCalledTimes(1);
    expect(() => history.undo()).not.toThrow();
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 1 });
    expect(secondListener).toHaveBeenCalledTimes(2);
    expect(logged.some((args) => args[0] === 'History listener error:')).toBe(true);
    history.detach();

    const txEngine = new WtEngine({ logger: {} });
    const validation = new WtValidation(txEngine);
    txEngine.compile({
      b: { value: 20 },
      items: {
        collection: {
          itemSchema: {
            x: { value: 10, validations: [{ rule: 'x < b', message: 'must be below b' }] },
          },
        },
      },
    });
    txEngine.appendItem('items');
    expect(validation.validateField('items[0].x').valid).toBe(true);
    expect(() =>
      txEngine.batch((dispatch) => {
        try {
          txEngine.batch((inner) => {
            inner({
              type: CommandType.RemoveItem,
              path: 'items',
              index: 0,
              origin: CommandOrigin.User,
            });
            throw new Error('abort inner');
          });
        } catch {
          // expected inner rollback clearing syncResultCache for items[0].x
        }
        dispatch({
          type: CommandType.SetValue,
          path: 'b',
          payload: 5,
          origin: CommandOrigin.User,
        });
        expect(validation.validateField('items[0].x').valid).toBe(false);
        throw new Error('abort outer');
      }),
    ).toThrow('abort outer');
    expect(validation.validateField('items[0].x').valid).toBe(true);
  });
});
