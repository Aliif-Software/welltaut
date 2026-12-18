import { describe, expect, it, vi } from 'vitest';

import {
  ArityKind,
  CommandOrigin,
  CommandType,
  FieldMetadataKey,
  HiddenValueBehavior,
  WtEngine,
} from '../src';
import { lookupAdapterField, subscribeAdapter } from '../src/adapter';

describe('lookupAdapterField committed-only contract', () => {
  it('returns field flags, visibility, and nested row-ancestor keys in committed state', () => {
    const engine = new WtEngine();
    expect(lookupAdapterField(engine, 'name')).toBeUndefined();

    engine.compile({
      showSecret: { value: false },
      name: { value: 'Ada' },
      secret: {
        value: 'hidden',
        visibility: { rule: 'showSecret == true', onHide: HiddenValueBehavior.Preserve },
      },
      meta: { group: true },
      'meta.tag': { value: 'vip' },
      total: { rule: '1 + 2' },
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  price: { value: 10 },
                },
              },
            },
          },
        },
      },
    });

    expect(lookupAdapterField(engine, '')).toBeUndefined();
    expect(lookupAdapterField(engine, 'missing')).toBeUndefined();
    expect(lookupAdapterField(engine, 'meta')).toMatchObject({
      path: 'meta',
      isGroup: true,
      isCollection: false,
      isComputed: false,
      visible: true,
      ancestors: [],
    });
    expect(lookupAdapterField(engine, 'groups')).toMatchObject({
      path: 'groups',
      isGroup: false,
      isCollection: true,
      isComputed: false,
      visible: true,
      ancestors: [],
    });
    expect(lookupAdapterField(engine, 'total')).toMatchObject({
      path: 'total',
      isGroup: false,
      isCollection: false,
      isComputed: true,
      visible: true,
      ancestors: [],
    });
    expect(lookupAdapterField(engine, 'secret')?.visible).toBe(false);

    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[1].items', { price: 20 });
    engine.appendItem('groups[1].items', { price: 30 });
    // Remove row 0 so the remaining inner row stays sparse at index 1.
    engine.removeItem('groups[1].items', 0);

    const groupKey = engine.getCollectionRowKey('groups', 1);
    const itemKey = engine.getCollectionRowKey('groups[1].items', 1);
    expect(lookupAdapterField(engine, 'groups[1].items[1].price')).toEqual({
      path: 'groups[1].items[1].price',
      isGroup: false,
      isCollection: false,
      isComputed: false,
      visible: true,
      ancestors: [
        { collectionPath: 'groups', index: 1, key: groupKey },
        { collectionPath: 'groups[1].items', index: 1, key: itemKey },
      ],
    });
    expect(lookupAdapterField(engine, 'groups[1].items[0].price')).toBeUndefined();

    engine.destroy();
    expect(lookupAdapterField(engine, 'name')).toBeUndefined();
  });

  it('returns undefined inside active batches, nested batches, and previews without evaluating or notifying', () => {
    const engine = new WtEngine();
    let evalCalls = 0;
    engine.registerFunction('COUNT_EVAL', { kind: ArityKind.Exact, count: 1 }, (args) => {
      evalCalls += 1;
      return args[0] ?? 0;
    });
    engine.compile({
      showSecret: { value: true },
      secret: {
        value: 'v',
        visibility: { rule: 'showSecret == true', onHide: HiddenValueBehavior.Preserve },
      },
      watched: { rule: 'COUNT_EVAL(showSecret ? 1 : 0)' },
      items: {
        collection: {
          itemSchema: {
            price: { value: 1 },
          },
        },
      },
    });
    engine.appendItem('items', { price: 10 });
    const listener = vi.fn();
    const unsub = subscribeAdapter(engine, listener);
    evalCalls = 0;

    // Outer and nested batch: staged append, deletion, metadata patch, and visibility flip.
    engine.batch(() => {
      engine.appendItem('items', { price: 20 });
      expect(lookupAdapterField(engine, 'items[0].price')).toBeUndefined();
      expect(lookupAdapterField(engine, 'items[1].price')).toBeUndefined();
      expect(lookupAdapterField(engine, 'secret')).toBeUndefined();

      expect(() =>
        engine.batch((inner) => {
          inner({
            type: CommandType.SetValue,
            path: 'showSecret',
            payload: false,
            origin: CommandOrigin.User,
          });
          inner({
            type: CommandType.PatchMetadata,
            path: 'secret',
            payload: { [FieldMetadataKey.Value]: 'patched' },
            origin: CommandOrigin.User,
          });
          inner({
            type: CommandType.Delete,
            path: 'items[0].price',
            origin: CommandOrigin.User,
          });
          expect(lookupAdapterField(engine, 'secret')).toBeUndefined();
          expect(lookupAdapterField(engine, 'items[0].price')).toBeUndefined();
          throw new Error('nested rollback');
        }),
      ).toThrow('nested rollback');

      expect(lookupAdapterField(engine, 'items[1].price')).toBeUndefined();
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(lookupAdapterField(engine, 'items[1].price')?.path).toBe('items[1].price');
    expect(lookupAdapterField(engine, 'secret')?.visible).toBe(true);

    // Preview projection and throwing preview never leak staged results or notify.
    const callsBeforePreview = listener.mock.calls.length;
    engine.withPreview(
      [
        {
          type: CommandType.SetValue,
          path: 'showSecret',
          payload: false,
          origin: CommandOrigin.User,
        },
        {
          type: CommandType.AppendItem,
          path: 'items',
          payload: { price: 30 },
          origin: CommandOrigin.User,
        },
      ],
      () => {
        const evalsBeforeLookup = evalCalls;
        expect(lookupAdapterField(engine, 'secret')).toBeUndefined();
        expect(lookupAdapterField(engine, 'items[2].price')).toBeUndefined();
        expect(evalCalls).toBe(evalsBeforeLookup);
      },
    );
    const evalsBeforeThrowingPreview = evalCalls;
    expect(() =>
      engine.withPreview(
        [
          {
            type: CommandType.AppendItem,
            path: 'items',
            payload: { price: 40 },
            origin: CommandOrigin.User,
          },
        ],
        () => {
          const evalsBeforeLookup = evalCalls;
          expect(lookupAdapterField(engine, 'items[2].price')).toBeUndefined();
          expect(evalCalls).toBe(evalsBeforeLookup);
          throw new Error('preview abort');
        },
      ),
    ).toThrow('preview abort');

    expect(listener).toHaveBeenCalledTimes(callsBeforePreview);
    expect(evalCalls).toBe(evalsBeforeThrowingPreview);
    expect(lookupAdapterField(engine, 'items[2].price')).toBeUndefined();
    expect(lookupAdapterField(engine, 'secret')?.visible).toBe(true);

    // Recompile refreshes committed lookup cleanly.
    engine.compile({ other: { value: 42 } });
    expect(lookupAdapterField(engine, 'secret')).toBeUndefined();
    expect(lookupAdapterField(engine, 'other')?.path).toBe('other');

    unsub();
    engine.destroy();
  });
});
