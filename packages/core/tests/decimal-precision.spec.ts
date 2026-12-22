import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType, EngineLimit, RoundingMode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior, PrecisionMode } from '../src/core/model';
import { roundFixed, roundSignificant } from '../src/precision';
import { WtValidation } from '../src/validation/wt-validation';

describe('decimal-precision', () => {
  it('avoids IEEE-754 half-up drift on currency values', () => {
    expect(roundFixed(1.005, 2, RoundingMode.HalfUp)).toBe('1.01');
    expect(roundFixed('35.855', 2, RoundingMode.HalfUp)).toBe('35.86');
    expect(roundFixed('2.5', 0, RoundingMode.HalfEven)).toBe('2');
    expect(roundFixed('3.5', 0, RoundingMode.HalfEven)).toBe('4');
  });

  it('supports shorthand decimals (.5, 5.), signs, floor/ceil, and scientific notation', () => {
    expect(roundFixed('.5', 0, RoundingMode.HalfUp)).toBe('1');
    expect(roundFixed('.5', 2)).toBe('0.50');
    expect(roundFixed('5.', 2)).toBe('5.00');
    expect(roundFixed('-0.001', 2, RoundingMode.Ceil)).toBe('0.00');
    expect(roundFixed('-0.001', 2, RoundingMode.Floor)).toBe('-0.01');
    expect(roundFixed(1e-7, 8)).toBe('0.00000010');
    expect(roundFixed(-0, 2)).toBe('0.00');
  });

  it('computes significant figures accurately including carry overflow', () => {
    expect(roundSignificant('0.004567', 3)).toBe('0.00457');
    expect(roundSignificant('9.996', 3)).toBe('10.0');
    expect(roundSignificant('-9.996', 3)).toBe('-10.0');
    expect(roundSignificant('12345', 3)).toBe('12300');
    expect(roundSignificant(0, 3)).toBe('0.00');
    expect(roundSignificant('.5', 2)).toBe('0.50');
    expect(roundSignificant('5.', 3)).toBe('5.00');
  });

  it('rejects malformed input and out-of-range precision or exponent bounds', () => {
    expect(() => roundFixed('.', 2)).toThrow(RangeError);
    expect(() => roundFixed('', 2)).toThrow(RangeError);
    expect(() => roundFixed(Number.NaN, 2)).toThrow(RangeError);
    expect(() => roundFixed(Number.POSITIVE_INFINITY, 2)).toThrow(RangeError);
    expect(() => roundFixed('1.23', -1)).toThrow(RangeError);
    expect(() => roundFixed('1.23', EngineLimit.MaxDecimalPrecisionDigits + 1)).toThrow(RangeError);
    expect(() => roundSignificant('1.23', 0)).toThrow(RangeError);
    expect(() => roundSignificant('1.23', EngineLimit.MaxDecimalPrecisionDigits + 1)).toThrow(RangeError);
    expect(() => roundFixed(`1e${EngineLimit.MaxDecimalExponentMagnitude + 1}`, 2)).toThrow(RangeError);
    expect(() => roundFixed(`0.${'0'.repeat(EngineLimit.MaxDecimalPrecisionDigits + 1)}1`, 2)).toThrow(RangeError);
    expect(() => roundFixed(0, 2, 'bogus' as never)).toThrow(RangeError);
    expect(() => roundFixed('1.23', 2, 'bogus' as never)).toThrow(RangeError);
    expect(() => roundSignificant(0, 2, 'bogus' as never)).toThrow(RangeError);
    expect(() => roundSignificant('1.23', 2, 'bogus' as never)).toThrow(RangeError);
  });

  it('applies EngineOptions.defaultPrecision across rules, visibility, validations, and collections while honoring field overrides', () => {
    const engine = new WtEngine({
      defaultPrecision: PrecisionMode.Decimal,
    });
    const validation = new WtValidation(engine);
    engine.compile({
      a: { value: '0.1', numericInput: true },
      b: { value: '0.2', numericInput: true },
      sum: { rule: 'a + b' },
      exactVisible: {
        value: 'shown',
        visibility: { rule: 'a + b == 0.3', onHide: HiddenValueBehavior.Preserve },
      },
      checked: {
        value: '0.3',
        numericInput: true,
        validations: [{ rule: 'value >= a + b', message: 'Must reach sum' }],
      },
      standardSum: {
        rule: 'TO_NUMBER(a) + TO_NUMBER(b)',
        precision: PrecisionMode.Standard,
      },
      items: {
        collection: {
          itemSchema: {
            price: { value: '0.1', numericInput: true },
            line: { rule: 'price + 0.2' },
          },
        },
      },
    });
    engine.appendItem('items', { price: '0.1' });

    expect(engine.getBlackboard().get('sum')).toMatchObject({ kind: 'value', value: '0.3' });
    expect(engine.isFieldVisible('exactVisible')).toBe(true);
    expect(validation.validateField('checked').valid).toBe(true);
    expect(engine.getBlackboard().get('items[0].line')).toMatchObject({
      kind: 'value',
      value: '0.3',
    });
    expect(engine.getBlackboard().get('standardSum')).toEqual({
      kind: 'value',
      value: 0.1 + 0.2,
    });

    validation.destroy();
    engine.destroy();
  });

  it('promotes unannotated rule fields to decimal precision when depending directly, transitively, or via wildcard on decimal fields while honoring explicit Standard overrides', () => {
    const engine = new WtEngine();
    try {
      engine.compile({
        unitPrice: { value: '0.1', precision: PrecisionMode.Decimal },
        fee: { value: 0.2 },
        promotedSum: { rule: 'unitPrice + fee' },
        transitiveTotal: { rule: 'promotedSum + 0.3' },
        explicitStandard: { rule: 'TO_NUMBER(unitPrice) + fee', precision: PrecisionMode.Standard },
        afterExplicitStandard: { rule: 'explicitStandard + 0.3' },
        items: {
          collection: {
            itemSchema: {
              amount: { value: '0.1', precision: PrecisionMode.Decimal },
            },
          },
        },
        wildcardSum: { rule: 'SUM(items[*].amount)' },
      });

      engine.appendItem('items', { amount: '0.1' });
      engine.appendItem('items', { amount: '0.2' });

      expect(engine.getBlackboard().get('promotedSum')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('transitiveTotal')).toMatchObject({
        kind: 'value',
        value: '0.6',
      });
      expect(engine.getBlackboard().get('wildcardSum')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('explicitStandard')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
      expect(engine.getBlackboard().get('afterExplicitStandard')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2 + 0.3,
      });
    } finally {
      engine.destroy();
    }
  });

  it('promotes nested partial-wildcard aggregates and handles per-row PatchMetadata precision overrides', () => {
    const engine = new WtEngine();
    try {
      engine.compile({
        groups: {
          collection: {
            itemSchema: {
              items: {
                collection: {
                  itemSchema: {
                    amount: { value: '0', precision: PrecisionMode.Decimal },
                    qty: { value: 1 },
                    computedLine: { rule: 'qty * amount' },
                  },
                },
              },
            },
          },
        },
        firstGroupTotal: { rule: 'SUM(groups[0].items[*].amount)' },
        firstGroupComputedTotal: { rule: 'SUM(groups[0].items[*].computedLine)' },
      });

      engine.appendItem('groups');
      engine.appendItem('groups[0].items', { amount: '0.1', qty: 1 });
      engine.appendItem('groups[0].items', { amount: '0.2', qty: 1 });

      expect(engine.getBlackboard().get('firstGroupTotal')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(engine.getBlackboard().get('firstGroupComputedTotal')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
    } finally {
      engine.destroy();
    }

    const patchedEngine = new WtEngine();
    try {
      patchedEngine.compile({
        groups: {
          collection: {
            itemSchema: {
              items: {
                collection: {
                  itemSchema: {
                    amount: { value: 0 },
                  },
                },
              },
            },
          },
        },
        firstGroupTotal: { rule: 'SUM(groups[0].items[*].amount)' },
        secondGroupTotal: { rule: 'SUM(groups[1].items[*].amount)' },
      });

      patchedEngine.appendItem('groups');
      patchedEngine.appendItem('groups');
      patchedEngine.appendItem('groups[0].items', { amount: 0.1 });
      patchedEngine.appendItem('groups[0].items', { amount: 0.2 });
      patchedEngine.appendItem('groups[1].items', { amount: 0.1 });
      patchedEngine.appendItem('groups[1].items', { amount: 0.2 });

      expect(patchedEngine.getBlackboard().get('firstGroupTotal')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });

      patchedEngine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'groups[0].items[0].amount',
        payload: { precision: PrecisionMode.Decimal, value: '0.1' },
        origin: CommandOrigin.User,
      });

      expect(patchedEngine.getBlackboard().get('firstGroupTotal')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(patchedEngine.getBlackboard().get('secondGroupTotal')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
    } finally {
      patchedEngine.destroy();
    }
  });

  it('memoizes effective decimal resolution linearly across deep unannotated chains and large non-decimal collections', () => {
    const engine = new WtEngine();
    try {
      const schema: Record<
        string,
        {
          value?: number | string;
          rule?: string;
          precision?: PrecisionMode;
          collection?: { itemSchema: Record<string, { value?: number }> };
        }
      > = {
        unrelatedDecimal: { value: '0.1', precision: PrecisionMode.Decimal },
        f0: { value: 1 },
        items: { collection: { itemSchema: { quantity: { value: 1 } } } },
        totalQty: { rule: 'SUM(items[*].quantity)' },
      };
      for (let i = 1; i <= 400; i += 1) {
        schema[`f${i}`] = { rule: `f${i - 1} + 1` };
      }
      engine.compile(schema);
      engine.batch((dispatch) => {
        for (let i = 0; i < 500; i += 1) {
          dispatch({
            type: CommandType.AppendItem,
            path: 'items',
            payload: { quantity: 1 },
            origin: CommandOrigin.System,
          });
        }
      });

      const startMs = performance.now();
      for (let step = 2; step <= 11; step += 1) {
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'f0',
          payload: step,
          origin: CommandOrigin.User,
        });
      }
      const elapsedMs = performance.now() - startMs;

      expect(engine.getBlackboard().get('f400')).toEqual({ kind: 'value', value: 411 });
      expect(engine.getBlackboard().get('totalQty')).toEqual({ kind: 'value', value: 500 });
      expect(elapsedMs).toBeLessThan(1000);
    } finally {
      engine.destroy();
    }
  });

  it('maintains construction parity between pre-materialized decimal rows and PatchMetadata', () => {
    const compiledEngine = new WtEngine();
    const patchedEngine = new WtEngine();
    try {
      compiledEngine.compile({
        items: { collection: { itemSchema: { amount: { value: 0 } } } },
        'items[0].amount': { value: '0.1', precision: PrecisionMode.Decimal },
        'items[1].amount': { value: 0.2 },
        total: { rule: 'SUM(items[*].amount)' },
      });

      patchedEngine.compile({
        items: { collection: { itemSchema: { amount: { value: 0 } } } },
        'items[0].amount': { value: 0.1 },
        'items[1].amount': { value: 0.2 },
        total: { rule: 'SUM(items[*].amount)' },
      });
      patchedEngine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'items[0].amount',
        payload: { precision: PrecisionMode.Decimal, value: '0.1' },
        origin: CommandOrigin.User,
      });

      expect(compiledEngine.getBlackboard().get('total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(compiledEngine.getBlackboard().get('total')).toEqual(patchedEngine.getBlackboard().get('total'));
    } finally {
      compiledEngine.destroy();
      patchedEngine.destroy();
    }
  });

  it('handles pre-materialized rule overrides and Standard overrides on Decimal templates identically to PatchMetadata', () => {
    const ruleEngine = new WtEngine();
    try {
      ruleEngine.compile({
        decimalSeed: { value: '0.1', precision: PrecisionMode.Decimal },
        items: { collection: { itemSchema: { amount: { value: 0 } } } },
        'items[0].amount': { rule: 'decimalSeed' },
        'items[1].amount': { value: 0.2 },
        total: { rule: 'SUM(items[*].amount)' },
      });
      expect(ruleEngine.getBlackboard().get('total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
    } finally {
      ruleEngine.destroy();
    }

    const compiledStandard = new WtEngine();
    const patchedStandard = new WtEngine();
    try {
      compiledStandard.compile({
        items: {
          collection: {
            itemSchema: { amount: { value: '0', precision: PrecisionMode.Decimal } },
          },
        },
        'items[0].amount': { value: 0.1, precision: PrecisionMode.Standard },
        'items[1].amount': { value: 0.2, precision: PrecisionMode.Standard },
        total: { rule: 'SUM(items[*].amount)' },
      });

      patchedStandard.compile({
        items: {
          collection: {
            itemSchema: { amount: { value: '0', precision: PrecisionMode.Decimal } },
          },
        },
        'items[0].amount': { value: '0.1', precision: PrecisionMode.Decimal },
        'items[1].amount': { value: '0.2', precision: PrecisionMode.Decimal },
        total: { rule: 'SUM(items[*].amount)' },
      });
      patchedStandard.batch((dispatch) => {
        dispatch({
          type: CommandType.PatchMetadata,
          path: 'items[0].amount',
          payload: { precision: PrecisionMode.Standard, value: 0.1 },
          origin: CommandOrigin.User,
        });
        dispatch({
          type: CommandType.PatchMetadata,
          path: 'items[1].amount',
          payload: { precision: PrecisionMode.Standard, value: 0.2 },
          origin: CommandOrigin.User,
        });
      });

      expect(compiledStandard.getBlackboard().get('total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
      expect(compiledStandard.getBlackboard().get('total')).toEqual(patchedStandard.getBlackboard().get('total'));
    } finally {
      compiledStandard.destroy();
      patchedStandard.destroy();
    }
  });

  it('isolates partial-wildcard decimal resolution across parent groups', () => {
    const emptyGroupEngine = new WtEngine();
    try {
      emptyGroupEngine.compile({
        groups: {
          collection: {
            itemSchema: {
              rate: { value: '1', precision: PrecisionMode.Decimal },
              items: {
                collection: {
                  itemSchema: {
                    qty: { value: 1 },
                    amount: { rule: 'qty * $parent.rate' },
                  },
                },
              },
            },
          },
        },
        // Even without items, group 0 inherits Decimal from its own parent rate.
        group0Total: { rule: 'SUM(groups[0].items[*].amount) + 0.1 + 0.2' },
        group1Total: { rule: 'SUM(groups[1].items[*].amount)' },
      });

      emptyGroupEngine.appendItem('groups');
      emptyGroupEngine.appendItem('groups');
      emptyGroupEngine.appendItem('groups[1].items', { qty: 0.1 });
      emptyGroupEngine.appendItem('groups[1].items', { qty: 0.2 });

      expect(emptyGroupEngine.getBlackboard().get('group0Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
      expect(emptyGroupEngine.getBlackboard().get('group1Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
    } finally {
      emptyGroupEngine.destroy();
    }

    const mixedParentEngine = new WtEngine();
    try {
      mixedParentEngine.compile({
        groups: {
          collection: {
            itemSchema: {
              rate: { value: 1 },
              items: {
                collection: {
                  itemSchema: {
                    qty: { value: 1 },
                    amount: { rule: 'qty * $parent.rate' },
                  },
                },
              },
            },
          },
        },
        'groups[0].rate': { value: 1 },
        'groups[0].items': {
          collection: {
            itemSchema: {
              qty: { value: 1 },
              amount: { rule: 'qty * $parent.rate' },
            },
          },
        },
        'groups[0].items[0].qty': { value: 0.1 },
        'groups[0].items[0].amount': { rule: 'qty * $parent.rate' },
        'groups[0].items[1].qty': { value: 0.2 },
        'groups[0].items[1].amount': { rule: 'qty * $parent.rate' },
        'groups[1].rate': { value: '1', precision: PrecisionMode.Decimal },
        'groups[1].items': {
          collection: {
            itemSchema: {
              qty: { value: 1 },
              amount: { rule: 'qty * $parent.rate' },
            },
          },
        },
        'groups[1].items[0].qty': { value: 0.1 },
        'groups[1].items[0].amount': { rule: 'qty * $parent.rate' },
        'groups[1].items[1].qty': { value: 0.2 },
        'groups[1].items[1].amount': { rule: 'qty * $parent.rate' },
        group0Total: { rule: 'SUM(groups[0].items[*].amount)' },
        group1Total: { rule: 'SUM(groups[1].items[*].amount)' },
      });

      expect(mixedParentEngine.getBlackboard().get('group0Total')).toEqual({
        kind: 'value',
        value: 0.1 + 0.2,
      });
      expect(mixedParentEngine.getBlackboard().get('group1Total')).toMatchObject({
        kind: 'value',
        value: '0.3',
      });
    } finally {
      mixedParentEngine.destroy();
    }
  });
});
