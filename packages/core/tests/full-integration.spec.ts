import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { WtEngine, WtSchema } from '../src';
import { HiddenValueBehavior } from '../src/core/model';

describe('Full Feature Integration', () => {
  let engine: WtEngine;

  beforeEach(() => {
    engine = new WtEngine();
  });

  afterEach(() => {
    engine.destroy();
  });

  describe('Invoice Schema End-to-End', () => {
    const createInvoiceSchema = (): WtSchema => ({
      customerName: { value: 'Acme Corp' },
      items: {
        collection: {
          itemSchema: {
            description: { value: '' },
            quantity: { value: 1 },
            unitPrice: { value: 0 },
            lineTotal: { rule: 'quantity * unitPrice' },
          },
        },
      },
      itemCount: { rule: 'COUNT(items[*].lineTotal)' },
      subtotal: { rule: 'SUM(items[*].lineTotal)' },
      discountRate: {
        value: 0,
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'subtotal > 1000' },
      },
      discountAmount: {
        rule: 'IF(subtotal > 1000, subtotal * discountRate, 0)',
      },
      taxableAmount: {
        rule: 'subtotal - discountAmount',
      },
      taxRate: { value: 0.08 },
      taxAmount: {
        rule: 'taxableAmount * taxRate',
      },
      total: {
        rule: 'taxableAmount + taxAmount',
      },
    });

    it('should compute invoice totals with single item', () => {
      const schema = createInvoiceSchema();
      engine.compile(schema);

      // Add one item: 5 widgets at $100 each
      engine.appendItem('items', { description: 'Widgets', quantity: 5, unitPrice: 100 });

      expect(engine.getBlackboard().get('items[0].lineTotal')).toEqual({
        kind: 'value',
        value: 500,
      });
      expect(engine.getBlackboard().get('subtotal')).toEqual({ kind: 'value', value: 500 });
      expect(engine.getBlackboard().get('discountAmount')).toEqual({ kind: 'value', value: 0 });
      expect(engine.getBlackboard().get('taxableAmount')).toEqual({ kind: 'value', value: 500 });
      expect(engine.getBlackboard().get('taxAmount')).toEqual({ kind: 'value', value: 40 });
      expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 540 });
    });

    it('should recompute item formulas when sibling item values change', () => {
      const schema = createInvoiceSchema();
      engine.compile(schema);
      engine.appendItem('items', { description: 'Widgets', quantity: 1, unitPrice: 100 });

      const changeSet = engine.batch((dispatch) => {
        dispatch({ path: 'items[0].quantity', type: 'SET_VALUE', payload: 2 });
        dispatch({ path: 'items[0].unitPrice', type: 'SET_VALUE', payload: 100 });
      });

      expect(changeSet.changes['items[0].lineTotal']).toBe(200);
      expect(changeSet.changes['subtotal']).toBe(200);
      expect(engine.getBlackboard().get('items[0].lineTotal')).toEqual({
        kind: 'value',
        value: 200,
      });
    });

    it('should apply discount when subtotal exceeds threshold', () => {
      const schema = createInvoiceSchema();
      engine.compile(schema);

      // Add items totaling $1500
      engine.appendItem('items', { description: 'Premium Widgets', quantity: 10, unitPrice: 150 });

      expect(engine.getBlackboard().get('subtotal')).toEqual({ kind: 'value', value: 1500 });

      // Set discount rate to 10%
      engine.dispatch({ path: 'discountRate', type: 'SET_VALUE', payload: 0.1 });

      expect(engine.getBlackboard().get('discountAmount')).toEqual({ kind: 'value', value: 150 });
      expect(engine.getBlackboard().get('taxableAmount')).toEqual({ kind: 'value', value: 1350 });
      expect(engine.getBlackboard().get('taxAmount')).toEqual({ kind: 'value', value: 108 });
      expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 1458 });
    });

    it('should update visibility when subtotal changes', () => {
      const schema = createInvoiceSchema();
      engine.compile(schema);

      // Initially no items, subtotal is 0
      let visibility = engine.evaluateVisibility();
      expect(visibility['discountRate']).toBe(false);

      // Add expensive item
      engine.appendItem('items', { description: 'Gold Widgets', quantity: 10, unitPrice: 200 });

      visibility = engine.evaluateVisibility();
      expect(visibility['discountRate']).toBe(true);
    });

    it('should handle multiple items and removals', () => {
      const schema = createInvoiceSchema();
      engine.compile(schema);

      // Add three items
      engine.appendItem('items', { description: 'A', quantity: 2, unitPrice: 100 });
      engine.appendItem('items', { description: 'B', quantity: 3, unitPrice: 50 });
      engine.appendItem('items', { description: 'C', quantity: 1, unitPrice: 200 });

      expect(engine.getBlackboard().get('subtotal')).toEqual({ kind: 'value', value: 550 });
      expect(engine.getBlackboard().get('itemCount')).toEqual({ kind: 'value', value: 3 });

      // Remove middle item
      engine.removeItem('items', 1);

      // After removal: 2*100 + 1*200 = 400
      expect(engine.getBlackboard().get('subtotal')).toEqual({ kind: 'value', value: 400 });
    });

    it('should handle ternary operator in rules', () => {
      const schema: WtSchema = {
        price: { value: 200 },
        threshold: { value: 100 },
        result: { rule: 'price > threshold ? price * 0.9 : price' },
      };

      engine.compile(schema);

      expect(engine.getBlackboard().get('result')).toEqual({ kind: 'value', value: 180 });

      // Change price below threshold
      engine.dispatch({ path: 'price', type: 'SET_VALUE', payload: 50 });

      expect(engine.getBlackboard().get('result')).toEqual({ kind: 'value', value: 50 });
    });

    it('should handle nested ternary operators', () => {
      const schema: WtSchema = {
        a: { value: 5 },
        b: { value: 10 },
        result: {
          rule: 'a > 3 ? b > 8 ? 100 : 50 : 25',
        },
      };

      engine.compile(schema);

      expect(engine.getBlackboard().get('result')).toEqual({ kind: 'value', value: 100 });

      // Change b to be <= 8
      engine.dispatch({ path: 'b', type: 'SET_VALUE', payload: 5 });
      expect(engine.getBlackboard().get('result')).toEqual({ kind: 'value', value: 50 });

      // Change a to be <= 3
      engine.dispatch({ path: 'a', type: 'SET_VALUE', payload: 2 });
      expect(engine.getBlackboard().get('result')).toEqual({ kind: 'value', value: 25 });
    });
  });

  describe('Built-in Functions Integration', () => {
    it('should use COUNT with wildcards', () => {
      const schema: WtSchema = {
        items: {
          collection: {
            itemSchema: {
              value: { value: 0 },
            },
          },
        },
        count: { rule: 'COUNT(items[*].value)' },
      };

      engine.compile(schema);
      engine.appendItem('items', { value: 10 });
      engine.appendItem('items', { value: 20 });
      engine.appendItem('items', { value: 30 });

      expect(engine.getBlackboard().get('count')).toEqual({ kind: 'value', value: 3 });
    });

    it('should use AVG with wildcards', () => {
      const schema: WtSchema = {
        scores: {
          collection: {
            itemSchema: {
              value: { value: 0 },
            },
          },
        },
        average: { rule: 'AVG(scores[*].value)' },
      };

      engine.compile(schema);
      engine.appendItem('scores', { value: 80 });
      engine.appendItem('scores', { value: 90 });
      engine.appendItem('scores', { value: 100 });

      expect(engine.getBlackboard().get('average')).toEqual({ kind: 'value', value: 90 });
    });

    it('should use IF function for conditional logic', () => {
      const schema: WtSchema = {
        score: { value: 75 },
        result: { rule: 'IF(score >= 60, "Pass", "Fail")' },
      };

      engine.compile(schema);

      expect(engine.getBlackboard().get('result')).toEqual({ kind: 'value', value: 'Pass' });

      engine.dispatch({ path: 'score', type: 'SET_VALUE', payload: 45 });
      expect(engine.getBlackboard().get('result')).toEqual({ kind: 'value', value: 'Fail' });
    });

    it('should combine SUM, COUNT, and AVG', () => {
      const schema: WtSchema = {
        values: {
          collection: {
            itemSchema: {
              amount: { value: 0 },
            },
          },
        },
        total: { rule: 'SUM(values[*].amount)' },
        count: { rule: 'COUNT(values[*].amount)' },
        average: { rule: 'AVG(values[*].amount)' },
      };

      engine.compile(schema);
      engine.appendItem('values', { amount: 10 });
      engine.appendItem('values', { amount: 20 });
      engine.appendItem('values', { amount: 30 });

      expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 60 });
      expect(engine.getBlackboard().get('count')).toEqual({ kind: 'value', value: 3 });
      expect(engine.getBlackboard().get('average')).toEqual({ kind: 'value', value: 20 });
    });
  });

  describe('Complex Visibility Scenarios', () => {
    it('should handle multiple visibility rules', () => {
      const schema: WtSchema = {
        price: { value: 100 },
        quantity: { value: 5 },
        bulkDiscount: {
          value: 0,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'quantity >= 10' },
        },
        premiumDiscount: {
          value: 0,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'price > 500' },
        },
        total: { rule: 'price * quantity' },
      };

      engine.compile(schema);

      let visibility = engine.evaluateVisibility();
      expect(visibility['bulkDiscount']).toBe(false);
      expect(visibility['premiumDiscount']).toBe(false);

      // Increase quantity to trigger bulk discount
      engine.dispatch({ path: 'quantity', type: 'SET_VALUE', payload: 15 });
      visibility = engine.evaluateVisibility();
      expect(visibility['bulkDiscount']).toBe(true);
      expect(visibility['premiumDiscount']).toBe(false);

      // Increase price to trigger premium discount
      engine.dispatch({ path: 'price', type: 'SET_VALUE', payload: 600 });
      visibility = engine.evaluateVisibility();
      expect(visibility['bulkDiscount']).toBe(true);
      expect(visibility['premiumDiscount']).toBe(true);
    });

    it('should handle visibility with ternary expressions', () => {
      const schema: WtSchema = {
        tier: { value: 'basic' },
        advancedFeature: {
          value: false,
          visibility: {
            onHide: HiddenValueBehavior.Preserve,
            rule: 'tier == "premium" ? true : false',
          },
        },
      };

      engine.compile(schema);

      let visibility = engine.evaluateVisibility();
      expect(visibility['advancedFeature']).toBe(false);

      engine.dispatch({ path: 'tier', type: 'SET_VALUE', payload: 'premium' });
      visibility = engine.evaluateVisibility();
      expect(visibility['advancedFeature']).toBe(true);
    });
  });

  describe('Error Handling and Edge Cases', () => {
    it('should handle division by zero gracefully', () => {
      const schema: WtSchema = {
        numerator: { value: 10 },
        denominator: { value: 0 },
        result: { rule: 'numerator / denominator' },
      };

      engine.compile(schema);

      expect(engine.getBlackboard().get('result')?.kind).toBe('error');
    });

    it('should handle undefined identifiers in computed fields', () => {
      const schema: WtSchema = {
        a: { value: 10 },
        result: { rule: 'a + b' },
      };

      expect(() => engine.compile(schema)).toThrow('COMPILE_UNDEFINED_IDENTIFIER');
    });

    it('should handle empty collections in aggregates', () => {
      const schema: WtSchema = {
        items: {
          collection: {
            itemSchema: {
              value: { value: 0 },
            },
          },
        },
        total: { rule: 'SUM(items[*].value)' },
      };

      engine.compile(schema);

      // No items appended - SUM of empty set should be 0
      expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 0 });
    });

    it('should reject missing collection roots in wildcard dependencies', () => {
      const schema: WtSchema = {
        total: { rule: 'SUM(items[*].value)' },
      };

      expect(() => engine.compile(schema)).toThrow('COMPILE_UNDEFINED_IDENTIFIER');
    });
  });
});
