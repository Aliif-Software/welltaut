import { describe, expect, it } from 'vitest';

import {
  ArityKind,
  CommandOrigin,
  CommandType,
  HiddenValueBehavior,
  PrecisionMode,
  WtEngine,
  WtValidation,
  lintSchema,
} from '../src';

describe('nested rule scope', () => {
  it('strips outer $item.index inside PrecisionMode.Decimal SUM_IF()', () => {
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            nums: { value: [10, 20] },
            total: { rule: 'SUM_IF(nums, $item.index == 0, $item)' },
          },
        },
      },
    };
    const standard = new WtEngine({ defaultPrecision: PrecisionMode.Standard });
    standard.compile(schema);
    standard.appendItem('groups');

    const decimal = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    decimal.compile(schema);
    decimal.appendItem('groups');

    const stdNode = standard.getBlackboard().get('groups[0].total');
    const decNode = decimal.getBlackboard().get('groups[0].total');
    expect(stdNode?.kind).toBe('error');
    expect(decNode?.kind).toBe('error');
    if (stdNode?.kind === 'error' && decNode?.kind === 'error') {
      expect(stdNode.error.code).toBe('EVAL_NULL_ACCESS');
      expect(decNode.error.code).toBe(stdNode.error.code);
    }
  });

  it('evaluates $parent wildcards and relative nested itemSchema wildcards accurately', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  amount: { value: 0 },
                  groupTotal: { rule: 'SUM($parent.items[*].amount)' },
                },
              },
            },
            subtotal: { rule: 'SUM(items[*].amount)' },
          },
        },
      },
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[0].items', { amount: 10 });
    engine.appendItem('groups[0].items', { amount: 25 });
    engine.appendItem('groups[1].items', { amount: 100 });

    expect(engine.getBlackboard().get('groups[0].subtotal')).toEqual({ kind: 'value', value: 35 });
    expect(engine.getBlackboard().get('groups[0].items[0].groupTotal')).toEqual({
      kind: 'value',
      value: 35,
    });
    expect(engine.getBlackboard().get('groups[0].items[1].groupTotal')).toEqual({
      kind: 'value',
      value: 35,
    });
    expect(engine.getBlackboard().get('groups[1].subtotal')).toEqual({ kind: 'value', value: 100 });
    expect(engine.getBlackboard().get('groups[1].items[0].groupTotal')).toEqual({
      kind: 'value',
      value: 100,
    });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'groups[0].items[0].amount',
      payload: 15,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('groups[0].subtotal')).toEqual({ kind: 'value', value: 40 });
    expect(engine.getBlackboard().get('groups[0].items[1].groupTotal')).toEqual({
      kind: 'value',
      value: 40,
    });
  });

  it('wires indexed array visibility deps, preserves sibling value fields, extracts call/conditional index deps, and lints materialized nested $parent refs', () => {
    const engine = new WtEngine({ logger: {} });
    engine.registerFunction('MAKE_ARR', { kind: ArityKind.Exact, count: 1 }, ([v]) => [v ?? null, 0]);
    const validation = new WtValidation(engine);
    engine.compile({
      tags: { value: ['x', 'y'] },
      note: {
        value: 'shown',
        visibility: { rule: 'tags[0] == "x"', onHide: HiddenValueBehavior.Preserve },
      },
      seed: { value: 10 },
      fromCall: { rule: 'MAKE_ARR(seed)[0]' },
      items: {
        collection: {
          itemSchema: {
            value: { value: 100 },
            discount: {
              value: 200,
              validations: [{ rule: 'discount <= value', message: 'too high' }],
            },
          },
        },
      },
    });
    engine.appendItem('items');

    expect(engine.isFieldVisible('note')).toBe(true);
    const visCs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'tags',
      payload: ['z', 'y'],
      origin: CommandOrigin.User,
    });
    expect(visCs.visibilityChanges).toEqual({ note: false });
    expect(engine.isFieldVisible('note')).toBe(false);

    expect(engine.explain('fromCall').dependencies).toEqual(['seed']);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'seed',
      payload: 42,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('fromCall')).toEqual({ kind: 'value', value: 42 });

    expect(validation.validateField('items[0].discount').valid).toBe(false);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].value',
      payload: 250,
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('items[0].discount').valid).toBe(true);

    const nestedItemSchema = {
      price: { value: 10 },
      net: { rule: 'price * (1 - $parent.discount)' },
    };
    const lintRes = lintSchema({
      groups: {
        collection: {
          itemSchema: {
            discount: { value: 0.1 },
            items: { collection: { itemSchema: nestedItemSchema } },
          },
        },
      },
      'groups[0].items': { collection: { itemSchema: nestedItemSchema } },
    });
    expect(lintRes.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
  });
});
