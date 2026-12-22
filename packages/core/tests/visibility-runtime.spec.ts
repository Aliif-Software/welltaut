import { describe, expect, it, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { ArityKind, type ChangeSet, type WtSchema, HiddenValueBehavior, type ValueNode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import {
  buildEvaluationContextForPath,
  evaluateFieldVisibility,
  type CompiledField,
} from '../src/core/visibility-runtime';
import { Evaluator } from '../src/parser/evaluator';
import { Parser } from '../src/parser/parser';

describe('buildEvaluationContextForPath', () => {
  it('binds ancestor row aliases and indices for nested collections', () => {
    const snapshot: Record<string, ValueNode> = {
      'groups[0].name': { kind: 'value', value: 'A' },
      'groups[0].items[2].amount': { kind: 'value', value: 100 },
    };

    const context = buildEvaluationContextForPath('groups[0].items[2].amount', snapshot, {}, new Set());

    expect(context['$parent.name']).toMatchObject({ kind: 'value', value: 'A' });
    expect(context['$parent.index']).toMatchObject({ kind: 'value', value: 0 });
    expect(context['$index']).toMatchObject({ kind: 'value', value: 2 });
    expect(context['amount']).toMatchObject({ kind: 'value', value: 100 });
  });

  it('evaluates $parent scope inside a visibility rule', () => {
    const snapshot: Record<string, ValueNode> = {
      'groups[0].name': { kind: 'value', value: 'A' },
      'groups[0].items[2].amount': { kind: 'value', value: 100 },
    };
    const parser = new Parser();
    const rule = "$parent.name == 'A'";
    const parsed = parser.parse(rule);
    if (!parsed.ok) throw new Error(parsed.error.message);

    const field = {
      visibility: { rule, onHide: HiddenValueBehavior.Preserve },
    };
    const compiled: CompiledField = {
      path: 'groups[0].items[2].amount',
      field,
      dependencies: [],
      visibilityAST: parsed,
    };
    const evaluator = new Evaluator(FunctionRegistry.createWithBuiltins());
    const context = buildEvaluationContextForPath(compiled.path, snapshot, {}, new Set());

    expect(evaluateFieldVisibility(field, compiled, evaluator, context)).toBe(true);
  });
});

describe('incremental visibilityChanges and visibilityCache', () => {
  it('reports Preserve visibility flips and notifies subscribers even when stored values do not change', () => {
    const engine = new WtEngine();
    engine.compile({
      showNote: { value: true },
      note: {
        value: 'keep me',
        visibility: { rule: 'showNote == true', onHide: HiddenValueBehavior.Preserve },
      },
    });

    const received: ChangeSet[] = [];
    engine.subscribe((cs) => received.push(cs));

    const hideCs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'showNote',
      payload: false,
      origin: CommandOrigin.User,
    });
    expect(hideCs.visibilityChanges).toEqual({ note: false });
    expect(hideCs.changes['note']).toBeUndefined();
    expect(engine.isFieldVisible('note')).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]?.visibilityChanges).toEqual({ note: false });

    // PatchMetadata changing only visibility emits and reports the flip without any value change
    const patchCs = engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'note',
      payload: {
        visibility: { rule: 'true', onHide: HiddenValueBehavior.Preserve },
      },
      origin: CommandOrigin.System,
    });
    expect(patchCs.changes).toEqual({});
    expect(patchCs.visibilityChanges).toEqual({ note: true });
    expect(engine.isFieldVisible('note')).toBe(true);
    expect(received).toHaveLength(2);

    engine.destroy();
  });

  it('reports Omit and Reset visibility flips including cascading resets', () => {
    const engine = new WtEngine();
    engine.compile({
      tier: { value: 'pro' },
      omittedBonus: {
        value: 50,
        visibility: { rule: "tier == 'pro'", onHide: HiddenValueBehavior.Omit },
      },
      total: { rule: 'COALESCE(omittedBonus, 0) + 10' },
      resetChild: {
        value: 100,
        visibility: { rule: "tier == 'pro'", onHide: HiddenValueBehavior.Reset },
      },
      grandchild: {
        value: 'active',
        visibility: { rule: 'resetChild == 100', onHide: HiddenValueBehavior.Preserve },
      },
    });

    expect(engine.isFieldVisible('omittedBonus')).toBe(true);
    expect(engine.isFieldVisible('resetChild')).toBe(true);
    expect(engine.isFieldVisible('grandchild')).toBe(true);

    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'tier',
      payload: 'basic',
      origin: CommandOrigin.User,
    });

    expect(cs.changes['total']).toBe(10);
    expect(cs.changes['resetChild']).toBe(null);
    expect(cs.visibilityChanges).toEqual({
      omittedBonus: false,
      resetChild: false,
      grandchild: false,
    });
    expect(engine.isFieldVisible('omittedBonus')).toBe(false);
    expect(engine.isFieldVisible('resetChild')).toBe(false);
    expect(engine.isFieldVisible('grandchild')).toBe(false);

    engine.destroy();
  });

  it('omits net-unchanged visibility toggles inside a batch and restores visibilityCache on nested rollback', () => {
    const engine = new WtEngine();
    engine.compile({
      flag: { value: true },
      other: { value: 1 },
      panel: {
        value: 'hello',
        visibility: { rule: 'flag == true', onHide: HiddenValueBehavior.Preserve },
      },
    });

    const netNoOp = engine.batch((dispatch) => {
      dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: false,
        origin: CommandOrigin.User,
      });
      dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: true,
        origin: CommandOrigin.User,
      });
    });
    expect(netNoOp.visibilityChanges).toEqual({});
    expect(engine.isFieldVisible('panel')).toBe(true);

    const outerCs = engine.batch((dispatch) => {
      dispatch({
        type: CommandType.SetValue,
        path: 'other',
        payload: 2,
        origin: CommandOrigin.User,
      });
      expect(() => {
        engine.batch((innerDispatch) => {
          innerDispatch({
            type: CommandType.SetValue,
            path: 'flag',
            payload: false,
            origin: CommandOrigin.User,
          });
          throw new Error('abort inner');
        });
      }).toThrow('abort inner');
    });

    expect(outerCs.changes).toEqual({ other: 2 });
    expect(outerCs.visibilityChanges).toEqual({});
    expect(engine.isFieldVisible('panel')).toBe(true);

    engine.destroy();
  });

  it('keeps visibilityCache synchronized across AppendItem, RemoveItem, and importState', () => {
    const engine = new WtEngine();
    engine.compile({
      showNotes: { value: false },
      hasItems: {
        value: 'banner',
        visibility: { rule: 'COUNT(items[*].qty) > 0', onHide: HiddenValueBehavior.Preserve },
      },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 1 },
            note: {
              value: '',
              visibility: { rule: 'showNotes == true', onHide: HiddenValueBehavior.Preserve },
            },
          },
        },
      },
    });

    expect(engine.isFieldVisible('hasItems')).toBe(false);
    const snapshotBefore = engine.exportState();

    const appendCs = engine.appendItem('items', { qty: 2 });
    expect(appendCs.visibilityChanges).toEqual({
      hasItems: true,
      'items[0].note': false,
    });
    expect(engine.isFieldVisible('hasItems')).toBe(true);
    expect(engine.isFieldVisible('items[0].note')).toBe(false);

    const showCs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'showNotes',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(showCs.visibilityChanges).toEqual({ 'items[0].note': true });
    expect(engine.isFieldVisible('items[0].note')).toBe(true);

    const removeCs = engine.removeItem('items', 0);
    expect(removeCs.visibilityChanges).toEqual({ hasItems: false });
    expect(engine.isFieldVisible('hasItems')).toBe(false);

    // Import restores earlier state and updates visibilityCache cleanly
    const importCs = engine.importState(snapshotBefore);
    expect(importCs.visibilityChanges).toEqual({});
    expect(engine.isFieldVisible('hasItems')).toBe(false);

    engine.destroy();
  });

  it('evaluates only affected visibility rules in O(|affected|) time', () => {
    const evalSpy = vi.fn((args: readonly unknown[]) => ({
      ok: true as const,
      value: Boolean(args[0]),
    }));

    const engine = new WtEngine();
    engine.registerFunction('TRACK_VIS', { kind: ArityKind.Exact, count: 1 }, evalSpy);

    const schema: WtSchema = {
      targetFlag: { value: true },
      unrelatedFlag: { value: true },
      targetField: {
        value: 'a',
        visibility: { rule: 'TRACK_VIS(targetFlag)', onHide: HiddenValueBehavior.Preserve },
      },
    };
    for (let i = 0; i < 100; i++) {
      schema[`unrelated_${i}`] = {
        value: i,
        visibility: { rule: 'TRACK_VIS(unrelatedFlag)', onHide: HiddenValueBehavior.Preserve },
      };
    }

    engine.compile(schema);
    expect(evalSpy).toHaveBeenCalledTimes(101);
    evalSpy.mockClear();

    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'targetFlag',
      payload: false,
      origin: CommandOrigin.User,
    });

    expect(cs.visibilityChanges).toEqual({ targetField: false });
    expect(evalSpy).toHaveBeenCalledTimes(1);

    // Reading cached visibility outside a transaction performs zero additional evaluations
    expect(engine.isFieldVisible('targetField')).toBe(false);
    expect(engine.isFieldVisible('unrelated_50')).toBe(true);
    expect(evalSpy).toHaveBeenCalledTimes(1);

    engine.destroy();
  });

  it('converges 10-field hidden reset cascades and rejects 11-field cascades atomically', () => {
    const buildChain = (count: number, startHidden: boolean): WtSchema => {
      const schema: WtSchema = {
        trigger: { value: startHidden ? 0 : 1 },
      };
      // Reverse declaration order so each pass resets at most one step of the cascade.
      for (let i = count; i >= 1; i -= 1) {
        const prev = i === 1 ? 'trigger' : `f${i - 1}`;
        schema[`f${i}`] = {
          value: 2,
          visibility: {
            rule: i === 1 ? `${prev} == 1` : `COALESCE(${prev}, 0) >= 2`,
            onHide: HiddenValueBehavior.Reset,
          },
        };
      }
      return schema;
    };

    const runReverseReset = (engine: WtEngine, count: number) => {
      engine.batch((send) => {
        for (let i = count; i >= 1; i -= 1) {
          send({ type: CommandType.SetValue, path: `f${i}`, payload: 3 });
        }
        send({ type: CommandType.SetValue, path: 'trigger', payload: 0 });
      });
    };

    const engine10 = new WtEngine();
    engine10.compile(buildChain(10, false));
    runReverseReset(engine10, 10);
    expect(engine10.isFieldVisible('f10')).toBe(false);
    expect(engine10.getBlackboard().get('f10')).toEqual({ kind: 'value', value: null });
    engine10.destroy();

    const engine11 = new WtEngine();
    engine11.compile(buildChain(11, false));
    expect(() => runReverseReset(engine11, 11)).toThrow(
      expect.objectContaining({ code: ErrorCode.MaxHiddenResetPassesExceeded }),
    );
    expect(engine11.isFieldVisible('f11')).toBe(true);
    expect(engine11.getBlackboard().get('f11')).toEqual({ kind: 'value', value: 2 });

    expect(() => engine11.compile(buildChain(11, true))).toThrow(
      expect.objectContaining({ code: ErrorCode.MaxHiddenResetPassesExceeded }),
    );
    expect(engine11.getBlackboard().get('f11')).toEqual({ kind: 'value', value: 2 });
    engine11.destroy();
  });
});
