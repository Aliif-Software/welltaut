import { describe, expect, it, vi } from 'vitest';

import { CommandOrigin, CommandType, ValidationRuleName, WtEngine, WtValidation } from '../src';

describe('plugin lifecycle', () => {
  it('stops notifying observers and discards queued commands if a subscriber destroys the engine', () => {
    const engine = new WtEngine();
    engine.compile({ a: { value: 1 } });
    const second = vi.fn();
    engine.subscribe(() => {
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
      engine.destroy();
    });
    engine.subscribe(second);
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    expect(second).not.toHaveBeenCalled();
    expect(engine.isCompiled()).toBe(false);
  });

  it('stops plugin and subscriber delivery during a queued transaction that destroys the engine', () => {
    const engine = new WtEngine();
    const plugin = vi.fn();
    const listener = vi.fn();
    engine.registerPlugin({
      name: 'stop',
      init: () => {},
      onDestroy: () => {},
      afterTransaction: (changes) => {
        if (changes.changes.a === 2) engine.destroy();
      },
    });
    engine.registerPlugin({
      name: 'observe',
      init: () => {},
      onDestroy: () => {},
      afterTransaction: plugin,
    });
    engine.compile({ a: { value: 0 } });
    engine.subscribe((changes) => {
      listener(changes);
      if (changes.changes.a === 1) {
        for (const payload of [2, 3]) engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
      }
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 1 });
    expect(engine.isCompiled()).toBe(false);
    expect(plugin).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each(['plugin', 'listener'])('stops compile notifications when a %s destroys the engine', (phase) => {
    const engine = new WtEngine();
    const later = vi.fn();
    if (phase === 'plugin') {
      engine.registerPlugin({
        name: 'stop',
        init: () => {},
        onDestroy: () => {},
        onCompile: () => engine.destroy(),
      });
      engine.registerPlugin({
        name: 'later',
        init: () => {},
        onDestroy: () => {},
        onCompile: later,
      });
    } else {
      engine.subscribeToCompiles(() => engine.destroy());
    }
    engine.subscribeToCompiles(later);
    engine.compile({ a: { value: 1 } });
    expect(later).not.toHaveBeenCalled();
    expect(engine.isCompiled()).toBe(false);
  });

  it('isolates throwing custom loggers, skips failed plugin.init() registrations, and isolates plugin.onDestroy()', () => {
    // (a) Throwing logger.error() during failing plugin.onCompile() and compileListener must not throw
    const badLoggerEngine = new WtEngine({
      logger: {
        error: () => {
          throw new Error('logger error boom');
        },
        warn: () => {
          throw new Error('logger warn boom');
        },
      },
    });
    const survivingListener = vi.fn();
    badLoggerEngine.registerPlugin({
      name: 'bad-on-compile',
      init: () => {},
      onCompile: () => {
        throw new Error('onCompile boom');
      },
      onDestroy: () => {},
    });
    badLoggerEngine.subscribeToCompiles(() => {
      throw new Error('listener boom');
    });
    badLoggerEngine.subscribeToCompiles(survivingListener);
    expect(() => badLoggerEngine.compile({ a: { value: 5 } })).not.toThrow();
    expect(survivingListener).toHaveBeenCalledTimes(1);
    expect(badLoggerEngine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 5 });

    // Throwing logger.error() during a throwing custom validator still returns failed ValidationResult
    const badLoggerValidation = new WtValidation(badLoggerEngine);
    badLoggerValidation.registerValidator('explodes', () => {
      throw new Error('validator boom');
    });
    badLoggerEngine.compile({
      a: {
        value: 'x',
        validations: [{ rule: 'explodes', message: 'Validator failed' }],
      },
    });
    const validationRes = badLoggerValidation.validateField('a');
    expect(validationRes.valid).toBe(false);
    expect(validationRes.errors).toHaveLength(1);

    // (b) Plugin whose init() throws is NOT registered and never receives later lifecycle callbacks
    const onCompile = vi.fn();
    const deriveCommands = vi.fn(() => []);
    const afterTransaction = vi.fn();
    const onDestroy = vi.fn();
    const engine = new WtEngine({ logger: {} });
    expect(() =>
      engine.registerPlugin({
        name: 'bad-init',
        init: () => {
          throw new Error('init boom');
        },
        onCompile,
        deriveCommands,
        afterTransaction,
        onDestroy,
      }),
    ).toThrow('init boom');

    engine.compile({ x: { value: 1 } });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 2,
      origin: CommandOrigin.User,
    });
    engine.destroy();
    expect(onCompile).not.toHaveBeenCalled();
    expect(deriveCommands).not.toHaveBeenCalled();
    expect(afterTransaction).not.toHaveBeenCalled();
    expect(onDestroy).not.toHaveBeenCalled();

    // (c) Throwing plugin.onDestroy() still destroys remaining plugins and resets engine state
    const secondDestroy = vi.fn();
    const destroyErrors: unknown[][] = [];
    const destroyEngine = new WtEngine({
      logger: {
        error: (...args: unknown[]) => destroyErrors.push(args),
      },
    });
    destroyEngine.registerPlugin({
      name: 'bad-destroy',
      init: () => {},
      onDestroy: () => {
        throw new Error('destroy boom');
      },
    });
    destroyEngine.registerPlugin({
      name: 'good-destroy',
      init: () => {},
      onDestroy: secondDestroy,
    });
    destroyEngine.compile({ z: { value: 99 } });
    expect(() => destroyEngine.destroy()).not.toThrow();
    expect(secondDestroy).toHaveBeenCalledTimes(1);
    expect(destroyErrors.some((args) => args[0] === 'Plugin onDestroy error:')).toBe(true);
    expect(destroyEngine.isCompiled()).toBe(false);
    expect(destroyEngine.getBlackboard().get('z')).toBeUndefined();
  });

  it('handles reentrant destroy(), destroy() inside active batch(), and throwing asyncSource.destroy()', () => {
    const engine = new WtEngine({ logger: {} });
    let destroyCalls = 0;
    engine.registerPlugin({
      name: 'reentrant-destroy',
      init: () => {},
      onDestroy: () => {
        destroyCalls += 1;
        engine.destroy();
      },
    });
    engine.compile({ a: { value: 1 } });
    expect(() => engine.destroy()).not.toThrow();
    expect(destroyCalls).toBe(1);

    const commitEngine = new WtEngine({ logger: {} });
    commitEngine.compile({ a: { value: 1 } });
    commitEngine.batch((dispatch) => {
      dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 99,
        origin: CommandOrigin.User,
      });
      commitEngine.destroy();
    });
    expect(commitEngine.isCompiled()).toBe(false);
    expect(commitEngine.getBlackboard().get('a')).toBeUndefined();

    const rollbackEngine = new WtEngine({ logger: {} });
    rollbackEngine.compile({
      items: { collection: { itemSchema: { x: { value: 1 } } } },
    });
    rollbackEngine.appendItem('items', { x: 7 });
    expect(() =>
      rollbackEngine.batch((dispatch) => {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'items',
          index: 0,
          origin: CommandOrigin.User,
        });
        rollbackEngine.destroy();
        throw new Error('after destroy');
      }),
    ).toThrow('after destroy');
    expect(rollbackEngine.getBlackboard().get('items[0].x')).toBeUndefined();
    expect(rollbackEngine.getCollectionRows('items')).toEqual([]);

    const cleanupEngine = new WtEngine({ logger: {} });
    const cleanupValidation = new WtValidation(cleanupEngine);
    cleanupEngine.compile({
      a: { value: 1, validations: [{ rule: ValidationRuleName.Required, message: 'req' }] },
    });
    cleanupValidation.setAsyncValidationSource({
      getResolvedResults: () => [],
      waitForPending: async () => [],
      destroy: () => {
        throw new Error('async destroy boom');
      },
    });
    expect(() => cleanupValidation.destroy()).not.toThrow();
    expect(cleanupValidation.validateField('a').valid).toBe(true);
  });

  it('destroys a plugin immediately if plugin.init() destroys the engine', () => {
    const engine = new WtEngine({ logger: {} });
    const onDestroy = vi.fn();
    engine.registerPlugin({
      name: 'self-destroy',
      init: () => {
        engine.destroy();
      },
      onDestroy,
    });
    expect(onDestroy).toHaveBeenCalledTimes(1);
  });
});
