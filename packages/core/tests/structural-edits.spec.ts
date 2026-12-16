import { describe, expect, it } from 'vitest';

import {
  ArityKind,
  CommandOrigin,
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  HiddenValueBehavior,
  ResetMode,
  ResetScope,
  WtEngine,
  WtProtocolError,
  WtValidation,
} from '../src';

describe('structural edits', () => {
  it('validates itemSchema expression syntax at compile() and rolls back partial AppendItem failures cleanly', () => {
    const syntaxEngine = new WtEngine();
    expect(() =>
      syntaxEngine.compile({
        items: { collection: { itemSchema: { a: { value: 1 }, bad: { rule: '1 + *' } } } },
      }),
    ).toThrowError(WtProtocolError);

    const runtimeEngine = new WtEngine();
    let shouldThrow = false;
    runtimeEngine.registerFunction('MAYBE_THROW', { kind: ArityKind.Exact, count: 1 }, ([v]) => {
      if (shouldThrow) throw new Error('boom');
      return v ?? 0;
    });
    runtimeEngine.compile({
      items: {
        collection: {
          itemSchema: {
            a: { value: 1 },
            b: { rule: 'MAYBE_THROW(a)' },
          },
        },
      },
    });
    shouldThrow = true;
    expect(() =>
      runtimeEngine.preview([
        { type: CommandType.AppendItem, path: 'items', origin: CommandOrigin.User },
      ]),
    ).toThrow('boom');
    expect(Object.keys(runtimeEngine.getSchema())).toEqual(['items']);
    expect(runtimeEngine.getCollectionRows('items')).toEqual([]);
  });

  it('clears deletedPaths when Delete is followed by PatchMetadata value in the same transaction', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 }, y: { rule: 'x * 2' } });
    const cs = engine.execute([
      { type: CommandType.Delete, path: 'x', origin: CommandOrigin.User },
      {
        type: CommandType.PatchMetadata,
        path: 'x',
        payload: { value: 42 },
        origin: CommandOrigin.System,
      },
    ]);
    expect(cs.deletedPaths).toEqual([]);
    expect(engine.getBlackboard().get('x')).toEqual({ kind: 'value', value: 42 });
    expect(engine.getBlackboard().get('y')).toEqual({ kind: 'value', value: 84 });
  });

  it('avoids split-brain rollback when a visibility custom function throws during commit preparation', () => {
    const engine = new WtEngine();
    engine.registerFunction('BOOM', { kind: ArityKind.Exact, count: 1 }, ([v]) => {
      if (v === 2) throw new Error('visibility boom');
      return true;
    });
    engine.compile({
      x: { value: 1 },
      note: {
        value: 'hi',
        visibility: { rule: 'BOOM(x)', onHide: HiddenValueBehavior.Preserve },
      },
      items: { collection: { itemSchema: { price: { value: 10 } } } },
    });
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({
          type: CommandType.AppendItem,
          path: 'items',
          payload: { price: 50 },
          origin: CommandOrigin.User,
        });
        dispatch({
          type: CommandType.SetValue,
          path: 'x',
          payload: 2,
          origin: CommandOrigin.User,
        });
      }),
    ).toThrow('visibility boom');
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(engine.getBlackboard().get('x')).toEqual({ kind: 'value', value: 1 });
    expect(engine.getBlackboard().get('items[0].price')).toBeUndefined();
  });

  it('enforces collection limits on PATCH_METADATA introducing new concrete rows', () => {
    const engine = new WtEngine({ maxCollectionRows: 1, maxCollectionIndex: 2 });
    engine.compile({ items: { collection: { itemSchema: { price: { value: 1 } } } } });
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'items[5].price',
        payload: { value: 10 },
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);

    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].price',
      payload: { value: 10 },
      origin: CommandOrigin.System,
    });
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'items[1].price',
        payload: { value: 20 },
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);
  });

  it('preserves adHocRowPrefixes across failed recompile rollback so RemoveItem removes ad-hoc fields', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: { name: { value: '' } },
        },
      },
    });
    engine.appendItem('items', { name: 'row-0' });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].extraNote',
      payload: { [FieldMetadataKey.Value]: 'ad-hoc' },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('items[0].extraNote')).toEqual({
      kind: 'value',
      value: 'ad-hoc',
    });

    // Trigger a post-clearState() cycle failure so restoreEngineStateBackup() actually runs
    let cycleErr: unknown;
    try {
      engine.compile({
        a: { rule: 'b + 1' },
        b: { rule: 'a + 1' },
      });
    } catch (error) {
      cycleErr = error;
    }
    expect(cycleErr).toBeInstanceOf(WtProtocolError);
    expect((cycleErr as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
    expect(engine.getBlackboard().get('items[0].extraNote')).toEqual({
      kind: 'value',
      value: 'ad-hoc',
    });

    // Removing row 0 must still remove the ad-hoc patched field from both schema and blackboard
    engine.removeItem('items', 0);
    expect(Object.hasOwn(engine.getSchema(), 'items[0].extraNote')).toBe(false);
    expect(engine.getBlackboard().get('items[0].extraNote')).toBeUndefined();
  });

  it('rejects AppendItem scalar overrides on group: true fields and marks throwing cross-field validators impure', () => {
    const engine = new WtEngine({ logger: {} });
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            grp: { group: true },
            'grp.name': { value: 'ok' },
          },
        },
      },
    });
    expect(() => engine.appendItem('items', { grp: 'hacked' })).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(engine.getCollectionRows('items')).toEqual([]);

    engine.appendItem('items', { 'grp.name': 'edited' });
    engine.dispatch({
      type: CommandType.Reset,
      path: 'items[0]',
      payload: { mode: ResetMode.ToSchemaDefault, scope: ResetScope.Subtree },
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].grp')).toBeUndefined();
    expect(engine.getBlackboard().get('items[0].grp.name')).toEqual({ kind: 'value', value: 'ok' });

    const valEngine = new WtEngine({ logger: {} });
    const validation = new WtValidation(valEngine);
    validation.registerValidator('crossThrow', (_val, ctx) => {
      const other = ctx.engine.getBlackboard().get('other');
      if (other?.kind === 'value' && other.value === null) {
        throw new Error('missing other');
      }
      return true;
    });
    valEngine.compile({
      other: { value: null },
      target: { value: 'v', validations: [{ rule: 'crossThrow', message: 'bad' }] },
    });
    expect(validation.validateField('target').valid).toBe(false);
    valEngine.dispatch({
      type: CommandType.SetValue,
      path: 'other',
      payload: 'ready',
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('target').valid).toBe(true);
  });
});
