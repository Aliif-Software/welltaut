import { describe, expect, it, vi } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  EngineHistory,
  ErrorCode,
  FieldMetadataKey,
  HiddenValueBehavior,
  PrecisionMode,
  ResetMode,
  ResetScope,
  WtEngine,
  WtValidation,
} from '../src';
import { subscribeAdapter } from '../src/adapter';

describe('nested savepoint undo-journal semantics', () => {
  it('handles parent writes, repeated writes, value/error transitions, deletions, resets, and unchanged writes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      a: { value: 1 },
      b: { value: 2 },
      c: { value: 3 },
      outA: { rule: 'a * 10' },
      outB: { rule: 'b * 10' },
    });
    const history = new EngineHistory(engine);
    history.attach();
    const events: number[] = [];
    const unsub = subscribeAdapter(
      engine,
      () => {
        events.push(1);
      },
      validation,
    );

    const cs = engine.batch((outer) => {
      outer({ type: CommandType.SetValue, path: 'a', payload: 5, origin: CommandOrigin.User });
      outer({ type: CommandType.SetValue, path: 'a', payload: 7, origin: CommandOrigin.User });
      expect(engine.explain('outA').value).toBe(70);

      // Caught child transitions value -> error -> value, deletes/recreates b, resets c, then rolls back.
      expect(() =>
        engine.batch((inner) => {
          inner({
            type: CommandType.SetValue,
            path: 'a',
            payload: null,
            origin: CommandOrigin.User,
          });
          expect(engine.explain('outA').error?.code).toBe(ErrorCode.EvalNullOperand);

          inner({ type: CommandType.Delete, path: 'b', origin: CommandOrigin.User });
          expect(engine.explain('outB').error?.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);

          inner({ type: CommandType.SetValue, path: 'b', payload: 9, origin: CommandOrigin.User });
          expect(engine.explain('outB').value).toBe(90);

          inner({
            type: CommandType.Reset,
            path: 'c',
            payload: { scope: ResetScope.Path, mode: ResetMode.Delete },
            origin: CommandOrigin.User,
          });
          // Unchanged write inside failing child must not leak into outer frame.
          inner({ type: CommandType.SetValue, path: 'a', payload: 7, origin: CommandOrigin.User });
          throw new Error('rollback child');
        }),
      ).toThrow('rollback child');

      expect(engine.explain('outA').value).toBe(70);
      expect(engine.explain('outB').value).toBe(20);
      expect(engine.getBlackboard().get('c')?.kind).toBe('value');

      // Depth-3 grandchild commits into depth-2 parent; depth-2 commits into depth-1 outer.
      engine.batch((mid) => {
        mid({ type: CommandType.SetValue, path: 'b', payload: null, origin: CommandOrigin.User });
        expect(engine.explain('outB').error?.code).toBe(ErrorCode.EvalNullOperand);
        engine.batch((grand) => {
          grand({
            type: CommandType.SetValue,
            path: 'b',
            payload: 4,
            origin: CommandOrigin.User,
          });
          expect(engine.explain('outB').value).toBe(40);
          grand({
            type: CommandType.SetValue,
            path: 'c',
            payload: 99,
            origin: CommandOrigin.User,
          });
        });
        expect(engine.explain('outB').value).toBe(40);
      });

      // Second depth-2 frame mutates b to null and c to 123 then rolls back; grandchild's commit survives.
      expect(() =>
        engine.batch((mid) => {
          mid({ type: CommandType.SetValue, path: 'b', payload: null, origin: CommandOrigin.User });
          engine.batch((grand) => {
            grand({
              type: CommandType.SetValue,
              path: 'c',
              payload: 123,
              origin: CommandOrigin.User,
            });
          });
          throw new Error('rollback mid');
        }),
      ).toThrow('rollback mid');

      expect(engine.explain('outB').value).toBe(40);
      expect(engine.explain('c').value).toBe(99);
      // Zero intermediate subscriber notifications during nested work.
      expect(events).toHaveLength(0);
    });

    expect(events).toHaveLength(1);
    expect(cs.changes).toEqual({ a: 7, b: 4, c: 99, outA: 70, outB: 40 });
    expect(history.canUndo()).toBe(true);

    history.undo();
    expect(engine.explain('a').value).toBe(1);
    expect(engine.explain('b').value).toBe(2);
    expect(engine.explain('c').value).toBe(3);

    unsub();
    history.detach();
    validation.destroy();
    engine.destroy();
  });

  it('isolates outer rollback after committed descendants, preview success/throw, and nested structural/precision/visibility edits', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Standard });
    const validation = new WtValidation(engine);
    engine.compile({
      show: { value: true },
      flag: {
        value: 'on',
        visibility: { rule: 'show == true', onHide: HiddenValueBehavior.Reset },
      },
      items: {
        collection: {
          itemSchema: {
            price: { value: 1 },
            line: { rule: 'price * 2' },
          },
        },
      },
      total: { rule: 'SUM(items[*].line)' },
    });
    engine.appendItem('items', { price: 2 });
    const origKey = engine.getCollectionRowKey('items', 0);
    const notifySpy = vi.fn();
    const unsub = subscribeAdapter(engine, notifySpy, validation);

    // Outer rollback discards committed nested append, metadata patch, visibility reset, and decimal precision edit.
    expect(() =>
      engine.batch((outer) => {
        outer({
          type: CommandType.SetValue,
          path: 'show',
          payload: false,
          origin: CommandOrigin.User,
        });
        engine.batch((inner) => {
          engine.appendItem('items', { price: '0.1' });
          inner({
            type: CommandType.PatchMetadata,
            path: 'items[1].price',
            payload: {
              [FieldMetadataKey.Precision]: PrecisionMode.Decimal,
              [FieldMetadataKey.Value]: '0.1',
            },
            origin: CommandOrigin.User,
          });
        });
        expect(engine.explain('items[1].line').value).toBe('0.2');
        throw new Error('outer abort');
      }),
    ).toThrow('outer abort');

    expect(notifySpy).not.toHaveBeenCalled();
    expect(engine.getCollectionRows('items')).toHaveLength(1);
    expect(engine.getCollectionRowKey('items', 0)).toBe(origKey);
    expect(engine.isFieldVisible('flag')).toBe(true);
    expect(engine.explain('flag').value).toBe('on');
    expect(engine.explain('total').value).toBe(4);

    // Preview success and throwing preview leave committed state untouched.
    const previewTotal = engine.withPreview(
      [
        {
          type: CommandType.SetValue,
          path: 'items[0].price',
          payload: 10,
          origin: CommandOrigin.User,
        },
      ],
      (view) => view.explain('total').value,
    );
    expect(previewTotal).toBe(20);
    expect(engine.explain('total').value).toBe(4);

    expect(() =>
      engine.withPreview(
        [
          {
            type: CommandType.SetValue,
            path: 'items[0].price',
            payload: 99,
            origin: CommandOrigin.User,
          },
        ],
        () => {
          throw new Error('preview throw');
        },
      ),
    ).toThrow('preview throw');
    expect(engine.explain('total').value).toBe(4);
    expect(notifySpy).not.toHaveBeenCalled();

    unsub();
    validation.destroy();
    engine.destroy();
  });
});
