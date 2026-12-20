import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { FunctionName, HiddenValueBehavior, PrecisionMode, SetValueCommand } from '../src/core/model';

describe('WtEngine', () => {
  let engine: WtEngine;

  beforeEach(() => {
    engine = new WtEngine();
  });

  afterEach(() => {
    engine.destroy();
  });

  describe('plugins', () => {
    it('initializes plugins with a read-only engine view', () => {
      const mockPlugin = {
        name: 'read-only',
        init: vi.fn(),
        onDestroy: vi.fn(),
      };

      engine.registerPlugin(mockPlugin);

      expect(mockPlugin.init).toHaveBeenCalledWith(
        expect.objectContaining({
          getValue: expect.any(Function),
          isFieldVisible: expect.any(Function),
          explain: expect.any(Function),
        }),
      );
    });

    it('cleans up plugins on destroy', () => {
      const mockPlugin = {
        name: 'cleanup',
        init: vi.fn(),
        onDestroy: vi.fn(),
      };

      engine.registerPlugin(mockPlugin);
      engine.destroy();

      expect(mockPlugin.onDestroy).toHaveBeenCalled();
    });

    it('derives from each post-write value even when only the first write changes the field', () => {
      engine.compile({ reference: { value: 'old' } });
      const observed = vi.fn();
      const afterTransaction = vi.fn();
      engine.registerPlugin({
        name: 'observe-writes',
        init: vi.fn(),
        onDestroy: vi.fn(),
        deriveCommands(command, view) {
          observed(view.getValue(command.path), engine.exportState().values[command.path]);
          return [];
        },
        afterTransaction,
      });

      const write = { type: CommandType.SetValue, path: 'reference', payload: 'new' } as const;
      engine.dispatch(write);
      engine.dispatch(write);

      expect(observed.mock.calls).toEqual([
        [{ kind: 'value', value: 'new' }, 'old'],
        [{ kind: 'value', value: 'new' }, 'new'],
      ]);
      expect(afterTransaction).toHaveBeenCalledTimes(1);
    });

    it('applies derived commands inside the same transaction', () => {
      engine.compile({ Price: { value: 100 } });

      engine.registerPlugin({
        name: 'derive',
        init: () => {},
        onDestroy: () => {},
        deriveCommands: (command) =>
          command.type === CommandType.SetValue && command.path === 'Price' && command.payload === 10
            ? [
                {
                  type: CommandType.SetValue,
                  path: 'Price',
                  payload: 999,
                  origin: CommandOrigin.System,
                } as SetValueCommand,
              ]
            : [],
      });

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('Price')).toMatchObject({ kind: 'value', value: 999 });
    });

    it('stops derivation cycles after the pass limit', () => {
      engine.compile({ Price: { value: 100 } });

      engine.registerPlugin({
        name: 'cycle',
        init: () => {},
        onDestroy: () => {},
        deriveCommands: (command) => [command],
      });

      expect(() =>
        engine.dispatch({
          path: 'Price',
          type: CommandType.SetValue,
          payload: 10,
          origin: CommandOrigin.User,
        }),
      ).toThrow(ErrorCode.MaxDerivationPassesExceeded);
    });

    it('queues reentrant dispatch FIFO during emit up to the configured bound', () => {
      engine.compile({ Price: { value: 100 } });
      let reentrantError = '';
      let dispatches = 0;

      engine.registerPlugin({
        name: 'reentrant',
        init: () => {},
        onDestroy: () => {},
        afterTransaction: () => {
          dispatches += 1;
          if (dispatches > 1) return;
          try {
            engine.dispatch({
              path: 'Price',
              type: CommandType.SetValue,
              payload: 999,
              origin: CommandOrigin.System,
            });
          } catch (error) {
            reentrantError = error instanceof Error ? error.message : String(error);
          }
        },
      });

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(reentrantError).toBe('');
      expect(engine.getBlackboard().get('Price')).toMatchObject({ kind: 'value', value: 999 });
    });

    it('bounds the reentrant dispatch queue to avoid infinite listener loops', () => {
      const bounded = new WtEngine({ maxReentrantQueueDepth: 2 });
      bounded.compile({ Price: { value: 100 } });
      let reentrantError = '';

      bounded.registerPlugin({
        name: 'loop',
        init: () => {},
        onDestroy: () => {},
        afterTransaction: () => {
          try {
            bounded.dispatch({
              path: 'Price',
              type: CommandType.SetValue,
              payload: (() => {
                const node = bounded.getBlackboard().get('Price');
                return node?.kind === 'value' ? Number(node.value) + 1 : 1;
              })(),
              origin: CommandOrigin.System,
            });
          } catch (error) {
            reentrantError = error instanceof Error ? error.message : String(error);
          }
        },
      });

      bounded.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(reentrantError).toBe(ErrorCode.ReentrantTransaction);
      bounded.destroy();
    });
  });

  describe('engine instance isolation', () => {
    it('should have independent blackboards', () => {
      const engine1 = new WtEngine();
      const engine2 = new WtEngine();

      engine1.compile({ A: { value: 1 } });
      engine2.compile({ B: { value: 2 } });

      expect(engine1.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
      expect(engine1.getBlackboard().get('B')).toBeUndefined();

      expect(engine2.getBlackboard().get('B')).toEqual({ kind: 'value', value: 2 });
      expect(engine2.getBlackboard().get('A')).toBeUndefined();

      engine1.destroy();
      engine2.destroy();
    });

    it('should have independent registries', () => {
      const engine1 = new WtEngine();
      const engine2 = new WtEngine();

      engine1.compile({});

      // Both should have built-ins
      expect(engine1.getFunctionRegistry().get(FunctionName.Abs)).toBeDefined();
      expect(engine2.getFunctionRegistry().get(FunctionName.Abs)).toBeDefined();

      engine1.destroy();
      engine2.destroy();
    });
  });

  describe('hidden value policies', () => {
    it('omit reads null in formulas while the raw value stays stored', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 100,
          visibility: { onHide: HiddenValueBehavior.Omit, rule: 'flag' },
        },
        total: { rule: 'COALESCE(amount, 0)' },
      });

      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 0 });
      expect(engine.getBlackboard().get('amount')).toMatchObject({ kind: 'value', value: 100 });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: true,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 100 });
    });

    it('evaluates decimal field visibility with decimal math', () => {
      engine.compile({
        amount: {
          value: '5',
          precision: PrecisionMode.Decimal,
          visibility: { rule: '0.1 + 0.2 == 0.3', onHide: HiddenValueBehavior.Preserve },
        },
      });

      expect(engine.isFieldVisible('amount')).toBe(true);
      expect(engine.evaluateVisibility()['amount']).toBe(true);
    });

    it('preserve keeps the raw value visible to formulas', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 100,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'flag' },
        },
        total: { rule: 'COALESCE(amount, 0)' },
      });

      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 100 });
    });

    it('clears initially hidden defaults to stored null and keeps the field cleared when shown again', () => {
      engine.compile({
        show: { value: false },
        confirmed: { value: false, visibility: { rule: 'show', onHide: HiddenValueBehavior.Reset } },
      });
      expect(engine.exportState().values.confirmed).toBeNull();
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: true });
      expect(engine.explain('confirmed').value).toBeNull();
      engine.dispatch({ type: CommandType.SetValue, path: 'confirmed', payload: true });
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: false });
      expect(engine.exportState().values.confirmed).toBeNull();
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: true });
      expect(engine.explain('confirmed').value).toBeNull();
    });

    it('reset commits null on a visible to hidden transition', () => {
      engine.compile({
        flag: { value: true },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
      });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: false,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('amount')).toMatchObject({ kind: 'value', value: null });
    });

    it('does not resurrect a hidden reset field deleted in a transaction', () => {
      engine.compile({
        flag: { value: true },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
      });

      const changeSet = engine.batch((dispatch) => {
        dispatch({
          type: CommandType.SetValue,
          path: 'flag',
          payload: false,
          origin: CommandOrigin.User,
        });
        dispatch({ type: CommandType.Delete, path: 'amount', origin: CommandOrigin.User });
      });
      expect(changeSet.deletedPaths).toContain('amount');
      expect(engine.getBlackboard().get('amount')).toBeUndefined();
    });

    it('reset clears a non-null value that starts hidden on compile', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
      });

      expect(engine.getBlackboard().get('amount')).toMatchObject({ kind: 'value', value: null });
    });

    it('handles resets whose visibility depends on a computed field', () => {
      engine.compile({
        price: { value: 100 },
        qty: { value: 20 },
        subtotal: { rule: 'price * qty' },
        discountRate: {
          value: 0.1,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'subtotal > 3000' },
        },
        afterDiscount: { rule: 'COALESCE(discountRate, 0)' },
      });

      expect(engine.getBlackboard().get('discountRate')).toMatchObject({
        kind: 'value',
        value: null,
      });
      expect(engine.getBlackboard().get('afterDiscount')).toMatchObject({
        kind: 'value',
        value: 0,
      });
    });

    it('recomputes dependents after a compile time reset', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
        total: { rule: 'COALESCE(amount, 0)' },
      });

      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 0 });
    });

    it('masks omitted hidden values behind collection row aliases', () => {
      engine.compile({
        flag: { value: false },
        items: {
          collection: {
            itemSchema: {
              enabled: { value: false },
              price: { value: 100 },
              discount: {
                value: 10,
                visibility: { onHide: HiddenValueBehavior.Omit, rule: 'enabled' },
              },
              lineTotal: { rule: 'price - COALESCE(discount, 0)' },
            },
          },
        },
      });
      engine.appendItem('items', {});

      expect(engine.getBlackboard().get('items[0].lineTotal')).toMatchObject({
        kind: 'value',
        value: 100,
      });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'items[0].enabled',
        payload: true,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('items[0].lineTotal')).toMatchObject({
        kind: 'value',
        value: 90,
      });
    });
  });
});
