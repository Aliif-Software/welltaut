import { readFileSync } from 'node:fs';
import path from 'node:path';

import '@angular/compiler';
import { DestroyRef, WritableSignal, runInInjectionContext, signal } from '@angular/core';
import { ErrorCode, PrecisionMode, WtProtocolError } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import {
  WtCollectionComponent,
  type WtCollectionOrder,
} from '../../src/components/wt-collection.component';
import { WtFieldType } from '../../src/constants';
import { NgWtSchema, SchemaTransformOptions } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFormService } from '../../src/services/wt-form.service';
import { WtHistoryService } from '../../src/services/wt-history.service';
import { bindInput } from '../helpers/bind-input';
import { createChildInjector, createFormScope } from '../helpers/form-scope';

function createCollectionTestHarness(
  schema: NgWtSchema,
  collectionPath: string,
  options?: { order?: WtCollectionOrder; transformOptions?: SchemaTransformOptions },
) {
  const scope = createFormScope();
  const { injector, engineService, formService, destroyRef } = scope;

  if (options?.transformOptions) {
    formService.setTransformOptions(options.transformOptions);
  }
  formService.createForm(schema);

  const childInjector = createChildInjector(injector, [
    { provide: WtEngineService, useValue: engineService },
    { provide: WtFormService, useValue: formService },
    { provide: DestroyRef, useValue: destroyRef },
  ]);

  const component = runInInjectionContext(childInjector, () => new WtCollectionComponent());
  const pathSignal: WritableSignal<string> = signal(collectionPath);
  const orderSignal: WritableSignal<WtCollectionOrder> = signal(options?.order ?? 'presentation');

  bindInput(component, 'collectionPath', pathSignal);
  bindInput(component, 'order', orderSignal);

  const historyService = injector.get(WtHistoryService);

  return {
    component,
    engineService,
    formService,
    historyService,
    pathSignal,
    orderSignal,
    destroy: scope.destroy,
  };
}

const inlineSchema: NgWtSchema = {
  version: '2.0',
  fields: {
    unrelated: { type: WtFieldType.Text, value: 'a' },
    items: {
      type: WtFieldType.Collection,
      collection: {
        itemSchema: {
          version: '2.0',
          fields: {
            name: { type: WtFieldType.Text, value: 'Item', ui: { label: 'Item Name' } },
            qty: { type: WtFieldType.Number, value: 1, ui: { label: 'Quantity' } },
          },
        },
      },
    },
  },
};

describe('WtCollectionComponent (headless)', () => {
  it('ships no table markup or opinionated collection layout CSS in the package', () => {
    const source = readFileSync(
      path.join(__dirname, '../../src/components/wt-collection.component.ts'),
      'utf8',
    );
    const styles = readFileSync(path.join(__dirname, '../../styles.css'), 'utf8');
    expect(source).not.toMatch(/<table|<thead|<tbody|<tfoot|<button/i);
    expect(source).toContain('ng-template[wtCollectionTemplate]');
    expect(styles).not.toMatch(/\.wt-collection-/);
    expect(styles).not.toMatch(/\.wt-btn-add|\.wt-btn-clear|\.wt-page-btn/);
  });

  it('starts empty and applies only declared defaults on append', () => {
    const harness = createCollectionTestHarness(
      {
        version: '1',
        fields: {
          items: {
            type: WtFieldType.Collection,
            collection: {
              itemSchema: {
                version: '1',
                fields: {
                  note: { type: WtFieldType.Text },
                  count: { type: WtFieldType.Number },
                  checked: { type: WtFieldType.Checkbox },
                  rate: { type: WtFieldType.Select, precision: PrecisionMode.Decimal },
                  fee: { type: WtFieldType.Radio, precision: PrecisionMode.Decimal },
                  amount: { type: WtFieldType.Text, precision: PrecisionMode.Decimal },
                  price: {
                    type: WtFieldType.Number,
                    precision: PrecisionMode.Decimal,
                    value: '1.20',
                  },
                  accepted: { type: WtFieldType.Checkbox, value: false },
                },
              },
            },
          },
        },
      },
      'items',
    );
    try {
      expect(harness.component.rows()).toEqual([]);
      expect(harness.component.count()).toBe(0);
      harness.component.append();
      expect(harness.engineService.exportState()?.values).toEqual({
        'items[0].price': '1.2',
        'items[0].accepted': false,
      });
      expect(harness.formService.hasField('items[0].amount')).toBe(true);
    } finally {
      harness.destroy();
    }
  });

  it('blocks append, removeByKey, moveByKey, and clear when readonly or disabled', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    const { component, formService, engineService } = harness;
    try {
      component.append({ name: 'A' });
      component.append({ name: 'B' });
      const first = component.rows()[0];
      if (!first) throw new Error('Expected initial row');
      const snapshot = engineService.exportState();
      for (const mode of ['setReadonly', 'setDisabled'] as const) {
        formService[mode](true);
        expect(component.context().disabled).toBe(true);
        component.append({ name: 'C' });
        component.moveByKey(first.key, 1);
        component.removeByKey(first.key);
        component.clear();
        expect(engineService.exportState()).toEqual(snapshot);
        formService[mode](false);
      }
      component.clear();
      expect(component.rows()).toEqual([]);
      expect(component.count()).toBe(0);
    } finally {
      harness.destroy();
    }
  });

  it('exposes frozen presentation-ordered rows with stable keys, sparse indices, positions, and paths', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    try {
      harness.component.append({ name: 'A' });
      harness.component.append({ name: 'B' });
      harness.component.append({ name: 'C' });
      const initial = harness.component.rows();
      expect(Object.isFrozen(initial)).toBe(true);
      expect(Object.isFrozen(harness.component.context())).toBe(true);
      const [rowA, rowB, rowC] = initial;
      if (!rowA || !rowB || !rowC) throw new Error('Expected three rows');
      expect(Object.isFrozen(rowA)).toBe(true);
      expect(initial).toEqual([
        { key: rowA.key, index: 0, position: 0, path: 'items[0]' },
        { key: rowB.key, index: 1, position: 1, path: 'items[1]' },
        { key: rowC.key, index: 2, position: 2, path: 'items[2]' },
      ]);

      // Removing the middle row leaves sparse indices 0 and 2 intact.
      harness.component.removeByKey(rowB.key);
      expect(harness.component.resolveFieldPath(rowB.key, 'name')).toBe('');
      expect(harness.component.resolveFieldPath(rowC.key, 'name')).toBe('items[2].name');
      expect(harness.component.rows()).toEqual([
        { key: rowA.key, index: 0, position: 0, path: 'items[0]' },
        { key: rowC.key, index: 2, position: 1, path: 'items[2]' },
      ]);

      // Moving uses zero-based presentation position, never concrete sparse index 2.
      harness.component.moveByKey(rowC.key, 0);
      expect(harness.component.rows()).toEqual([
        { key: rowC.key, index: 2, position: 0, path: 'items[2]' },
        { key: rowA.key, index: 0, position: 1, path: 'items[0]' },
      ]);

      // Numeric order keeps concrete slots 0 then 2 while reporting updated presentation positions.
      harness.orderSignal.set('numeric');
      expect(harness.component.rows()).toEqual([
        { key: rowA.key, index: 0, position: 1, path: 'items[0]' },
        { key: rowC.key, index: 2, position: 0, path: 'items[2]' },
      ]);
    } finally {
      harness.destroy();
    }
  });

  it('rejects out-of-range moves and invalid row keys via Core', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    try {
      harness.component.append({ name: 'A' });
      harness.component.append({ name: 'B' });
      const first = harness.component.rows()[0];
      if (!first) throw new Error('Expected row');
      expect(() => harness.component.moveByKey(first.key, -1)).toThrow(WtProtocolError);
      expect(() => harness.component.moveByKey(first.key, 2)).toThrow(WtProtocolError);
      try {
        harness.component.moveByKey('missing-key', 0);
        throw new Error('Expected invalid key error');
      } catch (error) {
        expect(error).toBeInstanceOf(WtProtocolError);
        expect((error as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      }
      expect(harness.component.resolveFieldPath('missing-key', 'name')).toBe('');
    } finally {
      harness.destroy();
    }
  });

  it('keeps row array and row object references stable across unrelated scalar edits and preserves unchanged rows on append', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    try {
      harness.component.append({ name: 'A' });
      const before = harness.component.rows();
      const beforeCtx = harness.component.context();
      const rowA = before[0];
      harness.engineService.setValue('unrelated', 'updated');
      harness.engineService.setValue('items[0].name', 'A2');
      expect(harness.component.rows()).toBe(before);
      expect(harness.component.context()).toBe(beforeCtx);

      harness.component.append({ name: 'B' });
      const after = harness.component.rows();
      expect(after[0]).toBe(rowA);
      expect(after).toHaveLength(2);
    } finally {
      harness.destroy();
    }
  });

  it('supports named collection item schemas and nested collections', () => {
    const lineItem: NgWtSchema = {
      version: '2.0',
      fields: {
        sku: { type: WtFieldType.Text, value: 'SKU-1' },
        price: { type: WtFieldType.Number, value: 10 },
      },
    };
    const harness = createCollectionTestHarness(
      {
        version: '2.0',
        fields: {
          items: { type: WtFieldType.Collection, collection: { itemSchema: 'LineItem' } },
        },
      },
      'items',
      { transformOptions: { schemaRegistry: { LineItem: lineItem } } },
    );
    try {
      harness.component.append();
      expect(harness.engineService.getValue('items[0].sku')).toBe('SKU-1');
    } finally {
      harness.destroy();
    }

    const nestedHarness = createCollectionTestHarness(
      {
        version: '2.0',
        fields: {
          orders: {
            type: WtFieldType.Collection,
            collection: {
              itemSchema: {
                version: '2.0',
                fields: {
                  title: { type: WtFieldType.Text, value: 'Order' },
                  lines: {
                    type: WtFieldType.Collection,
                    collection: {
                      itemSchema: {
                        version: '2.0',
                        fields: {
                          sku: { type: WtFieldType.Text, value: 'SKU-1' },
                          qty: { type: WtFieldType.Number, value: 2 },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      'orders',
    );
    try {
      nestedHarness.component.append();
      const orderRow = nestedHarness.component.rows()[0];
      if (!orderRow) throw new Error('Expected order row');
      const linesPath = nestedHarness.component.resolveFieldPath(orderRow.key, 'lines');
      expect(linesPath).toBe('orders[0].lines');
      expect(
        nestedHarness.engineService.getEngine()?.getBlackboard().get(linesPath),
      ).toBeUndefined();
      nestedHarness.engineService.appendItem(linesPath, { sku: 'ABC', qty: 3 });
      expect(nestedHarness.engineService.getValue('orders[0].lines[0].sku')).toBe('ABC');
    } finally {
      nestedHarness.destroy();
    }
  });

  it('preserves row identity and presentation order across removeByKey, undo, and redo', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    try {
      harness.component.append({ name: 'A' });
      harness.component.append({ name: 'B' });
      harness.component.append({ name: 'C' });
      const [rowA, rowB, rowC] = harness.component.rows();
      if (!rowA || !rowB || !rowC) throw new Error('Expected three rows');

      harness.component.moveByKey(rowC.key, 0);
      harness.component.removeByKey(rowA.key);
      expect(harness.component.rows()).toEqual([
        { key: rowC.key, index: 2, position: 0, path: 'items[2]' },
        { key: rowB.key, index: 1, position: 1, path: 'items[1]' },
      ]);

      harness.historyService.undo();
      expect(harness.component.rows()).toEqual([
        { key: rowC.key, index: 2, position: 0, path: 'items[2]' },
        { key: rowA.key, index: 0, position: 1, path: 'items[0]' },
        { key: rowB.key, index: 1, position: 2, path: 'items[1]' },
      ]);

      harness.historyService.redo();
      expect(harness.component.rows()).toEqual([
        { key: rowC.key, index: 2, position: 0, path: 'items[2]' },
        { key: rowB.key, index: 1, position: 1, path: 'items[1]' },
      ]);
    } finally {
      harness.destroy();
    }
  });
});
