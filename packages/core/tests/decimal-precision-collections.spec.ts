import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { PrecisionMode } from '../src/core/model';

describe('decimal-precision', () => {
  it('restores divergent column membership and decimal cache after preview() and rolled-back batch()', () => {
    const engine = new WtEngine();
    try {
      engine.compile({
        items: { collection: { itemSchema: { amount: { value: 0 } } } },
        total: { rule: 'SUM(items[*].amount)' },
      });
      engine.appendItem('items', { amount: 0.1 });
      engine.appendItem('items', { amount: 0.2 });

      expect(engine.getBlackboard().get('total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      const readOverrideCount = () => {
        const overrides = Reflect.get(Reflect.get(engine, 'model'), 'divergent');
        return overrides instanceof Map ? overrides.size : -1;
      };
      expect(readOverrideCount()).toBe(0);

      const previewCs = engine.preview([
        {
          type: CommandType.PatchMetadata,
          path: 'items[0].amount',
          payload: { precision: PrecisionMode.Decimal, value: '0.1' },
          origin: CommandOrigin.User,
        },
      ]);
      expect(previewCs.changes['total']).toBe('0.3');
      expect(readOverrideCount()).toBe(0);
      expect(engine.getBlackboard().get('total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      expect(() =>
        engine.batch((dispatch) => {
          dispatch({
            type: CommandType.PatchMetadata,
            path: 'items[0].amount',
            payload: { precision: PrecisionMode.Decimal, value: '0.1' },
            origin: CommandOrigin.User,
          });
          throw new Error('force rollback');
        }),
      ).toThrow('force rollback');

      expect(readOverrideCount()).toBe(0);
      expect(engine.getBlackboard().get('total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      // Trigger real recomputation after rollback to confirm cache stayed clean.
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'items[1].amount',
        payload: 0.3,
        origin: CommandOrigin.User,
      });
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'items[1].amount',
        payload: 0.2,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
    } finally {
      engine.destroy();
    }
  });

  it('produces identical decimal-promoted wildcard aggregates regardless of row declaration order', () => {
    const buildNestedSchema = (decimalFirst: boolean) => {
      const childSchema = {
        collection: {
          itemSchema: {
            qty: { value: 1 },
            amount: { rule: 'qty * $parent.rate' },
          },
        },
      };
      const decimalEntries = decimalFirst
        ? {
            'groups[0].rate': { value: '1', precision: PrecisionMode.Decimal },
            'groups[0].items': childSchema,
            'groups[0].items[0].qty': { value: 0.1 },
            'groups[0].items[0].amount': { rule: 'qty * $parent.rate' },
            'groups[1].rate': { value: 1 },
            'groups[1].items': childSchema,
            'groups[1].items[0].qty': { value: 0.2 },
            'groups[1].items[0].amount': { rule: 'qty * $parent.rate' },
            'groups[1].items[1].qty': { value: 0.3 },
            'groups[1].items[1].amount': { rule: 'qty * $parent.rate' },
          }
        : {
            'groups[0].rate': { value: 1 },
            'groups[0].items': childSchema,
            'groups[0].items[0].qty': { value: 0.2 },
            'groups[0].items[0].amount': { rule: 'qty * $parent.rate' },
            'groups[0].items[1].qty': { value: 0.3 },
            'groups[0].items[1].amount': { rule: 'qty * $parent.rate' },
            'groups[1].rate': { value: '1', precision: PrecisionMode.Decimal },
            'groups[1].items': childSchema,
            'groups[1].items[0].qty': { value: 0.1 },
            'groups[1].items[0].amount': { rule: 'qty * $parent.rate' },
          };
      return {
        groups: {
          collection: {
            itemSchema: {
              rate: { value: 1 },
              items: childSchema,
            },
          },
        },
        ...decimalEntries,
        allTotal: { rule: 'SUM(groups[*].items[*].amount)' },
      };
    };

    const standardFirst = new WtEngine();
    const decimalFirst = new WtEngine();
    try {
      standardFirst.compile(buildNestedSchema(false));
      decimalFirst.compile(buildNestedSchema(true));

      expect(standardFirst.getBlackboard().get('allTotal')).toMatchObject({
        kind: 'value',
        value: '0.6',
      });
      expect(decimalFirst.getBlackboard().get('allTotal')).toMatchObject({
        kind: 'value',
        value: '0.6',
      });
    } finally {
      standardFirst.destroy();
      decimalFirst.destroy();
    }

    // Sibling-shadowing rows sharing the exact same unannotated template rule (`qty * factor`)
    // also produce 0.6 regardless of whether the standard or decimal row is declared first.
    const buildShadowSchema = (decimalFirstRow: boolean) => ({
      factor: { value: '1', precision: PrecisionMode.Decimal },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 0 },
            line: { rule: 'qty * factor' },
          },
        },
      },
      ...(decimalFirstRow
        ? {
            'items[0].qty': { value: 0.1 },
            'items[0].line': { rule: 'qty * factor' },
            'items[1].qty': { value: 0.2 },
            'items[1].factor': { value: 1, precision: PrecisionMode.Standard },
            'items[1].line': { rule: 'qty * factor' },
            'items[2].qty': { value: 0.3 },
            'items[2].factor': { value: 1, precision: PrecisionMode.Standard },
            'items[2].line': { rule: 'qty * factor' },
          }
        : {
            'items[0].qty': { value: 0.2 },
            'items[0].factor': { value: 1, precision: PrecisionMode.Standard },
            'items[0].line': { rule: 'qty * factor' },
            'items[1].qty': { value: 0.3 },
            'items[1].factor': { value: 1, precision: PrecisionMode.Standard },
            'items[1].line': { rule: 'qty * factor' },
            'items[2].qty': { value: 0.1 },
            'items[2].line': { rule: 'qty * factor' },
          }),
      total: { rule: 'SUM(items[*].line)' },
    });

    const shadowStdFirst = new WtEngine();
    const shadowDecFirst = new WtEngine();
    try {
      shadowStdFirst.compile(buildShadowSchema(false));
      shadowDecFirst.compile(buildShadowSchema(true));
      expect(shadowStdFirst.getBlackboard().get('total')).toMatchObject({
        kind: 'value',
        value: '0.6',
      });
      expect(shadowDecFirst.getBlackboard().get('total')).toMatchObject({
        kind: 'value',
        value: '0.6',
      });
    } finally {
      shadowStdFirst.destroy();
      shadowDecFirst.destroy();
    }
  });

  it('keeps empty-collection decimal precision uniform even without other decimal fields or after patching unrelated collections', () => {
    const engine = new WtEngine();
    try {
      engine.compile({
        decimalItems: {
          collection: {
            itemSchema: { amount: { value: '0', precision: PrecisionMode.Decimal } },
          },
        },
        plainItems: {
          collection: {
            itemSchema: { amount: { value: 0 } },
          },
        },
        other: {
          collection: {
            itemSchema: { x: { value: 0 } },
          },
        },
        decimalEmpty: { rule: 'SUM(decimalItems[*].amount) + 0.1 + 0.2' },
        plainEmpty: { rule: 'SUM(plainItems[*].amount) + 0.1 + 0.2' },
      });

      // Empty decimal template initializes decimalEvaluator and evaluates to exact 0.3 immediately.
      expect(engine.getBlackboard().get('decimalEmpty')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('plainEmpty')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      // Patching an unrelated collection must not alter empty-collection precision.
      engine.appendItem('other', { x: 1 });
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'other[0].x',
        payload: { precision: PrecisionMode.Decimal, value: '0.1' },
        origin: CommandOrigin.User,
      });
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'decimalEmpty',
        payload: { rule: 'SUM(decimalItems[*].amount) + 0.1 + 0.2' },
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('decimalEmpty')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('plainEmpty')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      // Appending, overriding to Standard, then removing the only row returns to template precision (0.3).
      engine.appendItem('decimalItems', { amount: '0' });
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'decimalItems[0].amount',
        payload: { precision: PrecisionMode.Standard, value: 0 },
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('decimalEmpty')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
      engine.removeItem('decimalItems', 0);
      expect(engine.getBlackboard().get('decimalEmpty')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
    } finally {
      engine.destroy();
    }
  });

  it('resolves the nearest concrete nested collection itemSchema before falling back to the root template when empty', () => {
    const engine = new WtEngine();
    try {
      engine.compile({
        groups: {
          collection: {
            itemSchema: {
              items: {
                collection: {
                  itemSchema: { amount: { value: 0 } },
                },
              },
            },
          },
        },
        'groups[0].items': {
          collection: {
            itemSchema: { amount: { value: '0', precision: PrecisionMode.Decimal } },
          },
        },
        'groups[1].items': {
          collection: {
            itemSchema: { amount: { value: 0 } },
          },
        },
        group0Total: { rule: 'SUM(groups[0].items[*].amount) + 0.1 + 0.2' },
        group1Total: { rule: 'SUM(groups[1].items[*].amount) + 0.1 + 0.2' },
        allGroupsTotal: { rule: 'SUM(groups[*].items[*].amount) + 0.1 + 0.2' },
      });

      // Empty concrete nested decimal collection must already resolve to 0.3 while sibling uses root template.
      expect(engine.getBlackboard().get('group0Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('group1Total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
      expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      // Appending a zero-valued row keeps group0Total at 0.3 and promotes allGroupsTotal via root override detection.
      engine.appendItem('groups[0].items', { amount: '0' });
      expect(engine.getBlackboard().get('group0Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('allGroupsTotal')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });

      // Removing that row must keep group0Total at 0.3 instead of falling back to the non-decimal root template.
      engine.removeItem('groups[0].items', 0);
      expect(engine.getBlackboard().get('group0Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('group1Total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      // Patching a concrete row to Standard overrides while present, then reverts to groups[0].items template on removal.
      engine.appendItem('groups[0].items', { amount: '0' });
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'groups[0].items[0].amount',
        payload: { precision: PrecisionMode.Standard, value: 0 },
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('group0Total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
      engine.removeItem('groups[0].items', 0);
      expect(engine.getBlackboard().get('group0Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
    } finally {
      engine.destroy();
    }

    // Reverse direction (Decimal root template, unannotated concrete nested collection) and 3-level intermediate override.
    const nestedEngine = new WtEngine();
    try {
      nestedEngine.compile({
        regions: {
          collection: {
            itemSchema: {
              groups: {
                collection: {
                  itemSchema: {
                    items: {
                      collection: {
                        itemSchema: { amount: { value: '0', precision: PrecisionMode.Decimal } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        'regions[0].groups': {
          collection: {
            itemSchema: {
              items: {
                collection: {
                  itemSchema: { amount: { value: 0 } },
                },
              },
            },
          },
        },
        'regions[0].groups[1].items': {
          collection: {
            itemSchema: { amount: { value: '0', precision: PrecisionMode.Decimal } },
          },
        },
        region0Group0Total: { rule: 'SUM(regions[0].groups[0].items[*].amount) + 0.1 + 0.2' },
        region0Group1Total: { rule: 'SUM(regions[0].groups[1].items[*].amount) + 0.1 + 0.2' },
        region1Group0Total: { rule: 'SUM(regions[1].groups[0].items[*].amount) + 0.1 + 0.2' },
        region0AllTotal: { rule: 'SUM(regions[0].groups[*].items[*].amount) + 0.1 + 0.2' },
      });

      expect(nestedEngine.getBlackboard().get('region0Group0Total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
      expect(nestedEngine.getBlackboard().get('region0Group1Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(nestedEngine.getBlackboard().get('region1Group0Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(nestedEngine.getBlackboard().get('region0AllTotal')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      nestedEngine.appendItem('regions[0].groups[1].items', { amount: '0' });
      expect(nestedEngine.getBlackboard().get('region0AllTotal')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      nestedEngine.removeItem('regions[0].groups[1].items', 0);
      expect(nestedEngine.getBlackboard().get('region0Group1Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
    } finally {
      nestedEngine.destroy();
    }
  });
});
