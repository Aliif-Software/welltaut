import { describe, expect, it, vi } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  WtEngine,
  WtProtocolError,
  type ExportedEngineState,
  type WtSchema,
} from '../src';

describe('collection import', () => {
  it('evaluates newly materialized itemSchema computed fields in topological order on importState()', () => {
    const schema: WtSchema = {
      items: {
        collection: {
          itemSchema: {
            total: { rule: 'sub + 1' },
            sub: { rule: 'qty * price' },
            qty: { value: 2 },
            price: { value: 50 },
          },
        },
      },
    };
    const source = new WtEngine();
    source.compile(schema);
    source.appendItem('items');
    const exported = source.exportState();

    const target = new WtEngine();
    target.compile(schema);
    target.importState(exported);
    expect(target.getBlackboard().get('items[0].sub')).toEqual({ kind: 'value', value: 100 });
    expect(target.getBlackboard().get('items[0].total')).toEqual({ kind: 'value', value: 101 });
  });

  it('rejects rowKeySeq overflow, duplicate rowKeys, and malformed importState() inputs with WtProtocolError', () => {
    const engine = new WtEngine({ maxCollectionRows: 2 });
    engine.compile({ items: { collection: { itemSchema: { price: { value: 1 } } } } });

    const assertInvalid = (raw: unknown) => {
      try {
        engine.importState(raw as ExportedEngineState);
        expect.unreachable('Expected WtProtocolError');
      } catch (error) {
        expect(error).toBeInstanceOf(WtProtocolError);
        expect((error as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      }
    };

    assertInvalid(null);
    assertInvalid({ version: 1, values: null, errors: {} });
    assertInvalid({
      version: 1,
      values: { 'items[0].price': 1 },
      errors: {},
      rowKeys: { items: [{ key: 'items#9007199254740992', index: 0 }] },
    });
    assertInvalid({
      version: 1,
      values: { 'items[0].price': 1, 'items[1].price': 2 },
      errors: {},
      rowKeys: {
        items: [
          { key: 'dup', index: 0 },
          { key: 'dup', index: 1 },
        ],
      },
    });
  });

  it('preserves pre-existing rows of empty itemSchema collections when importState() rolls back', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 }, items: { collection: { itemSchema: {} } } });
    engine.appendItem('items');
    expect(() =>
      engine.importState({
        version: 1,
        values: { x: Number.NaN },
        errors: {},
        rowKeys: { items: [{ key: 'items#1', index: 0 }] },
      }),
    ).toThrow(WtProtocolError);
    expect(engine.getCollectionRows('items')).toEqual([{ key: 'items#1', index: 0 }]);
  });

  it('clears fields staged earlier in the same batch when importState() omits them', () => {
    const engine = new WtEngine();
    engine.compile({ x: {} });
    engine.batch((dispatch) => {
      dispatch({
        type: CommandType.SetValue,
        path: 'x',
        payload: 99,
        origin: CommandOrigin.User,
      });
      engine.importState({ version: 1, values: {}, errors: {} });
    });
    expect(engine.getBlackboard().get('x')).toBeUndefined();
  });

  it('cleans up ad-hoc nested bracket patches, recomputes 3-level partial wildcards on importState, and suppresses net no-op collection ChangeSets', () => {
    const patchEngine = new WtEngine({ logger: {} });
    patchEngine.compile({
      groups: { collection: { itemSchema: { name: { value: 'g' } } } },
    });
    patchEngine.appendItem('groups');
    patchEngine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].fakeNested[0].x',
      payload: { value: 77 },
      origin: CommandOrigin.System,
    });
    expect(patchEngine.getBlackboard().get('groups[0].fakeNested[0].x')).toEqual({
      kind: 'value',
      value: 77,
    });
    patchEngine.removeItem('groups', 0);
    expect(patchEngine.getBlackboard().get('groups[0].fakeNested[0].x')).toBeUndefined();
    expect(Object.hasOwn(patchEngine.getSchema(), 'groups[0].fakeNested[0].x')).toBe(false);

    const wildEngine = new WtEngine({ logger: {} });
    wildEngine.compile({
      a: {
        collection: {
          itemSchema: {
            b: {
              collection: {
                itemSchema: {
                  c: {
                    collection: {
                      itemSchema: {
                        label: { value: '' },
                        qty: { value: 5 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      totalA0: { rule: 'SUM(a[0].b[*].c[*].qty)' },
    });
    wildEngine.importState({
      version: 1,
      values: { 'a[0].b[1].c[0].label': 'hello' },
      errors: {},
    });
    expect(wildEngine.getBlackboard().get('totalA0')).toEqual({ kind: 'value', value: 5 });

    const noopEngine = new WtEngine({ logger: {} });
    const afterTransaction = vi.fn();
    const onChange = vi.fn();
    noopEngine.registerPlugin({
      name: 'noop-check',
      init: () => {},
      afterTransaction,
      onDestroy: () => {},
    });
    noopEngine.compile({
      x: { value: 1 },
      items: { collection: { itemSchema: {} } },
    });
    noopEngine.subscribe(onChange);
    noopEngine.batch((dispatch) => {
      dispatch({ type: CommandType.AppendItem, path: 'items', origin: CommandOrigin.User });
      dispatch({
        type: CommandType.PatchMetadata,
        path: 'x',
        payload: {},
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.RemoveItem,
        path: 'items',
        index: 0,
        origin: CommandOrigin.User,
      });
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(afterTransaction).not.toHaveBeenCalled();
  });
});
