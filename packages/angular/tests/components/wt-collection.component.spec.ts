import { readFileSync } from 'node:fs';
import path from 'node:path';

import '@angular/compiler';
import { DestroyRef, WritableSignal, runInInjectionContext, signal } from '@angular/core';
import { PrecisionMode } from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { WtCollectionComponent } from '../../src/components/wt-collection.component';
import { WtFieldType } from '../../src/constants';
import { NgWtField, NgWtSchema, SchemaTransformOptions } from '../../src/schema-transform';
import { WtEngineService } from '../../src/services/wt-engine.service';
import { WtFormService } from '../../src/services/wt-form.service';
import { WtHistoryService } from '../../src/services/wt-history.service';
import { createChildInjector, createFormScope } from '../helpers/form-scope';

function createCollectionTestHarness(
  schema: NgWtSchema,
  collectionPath: string,
  transformOptions?: SchemaTransformOptions,
) {
  const scope = createFormScope();
  const { injector, engineService, formService, destroyRef } = scope;

  if (transformOptions) {
    formService.setTransformOptions(transformOptions);
  }
  formService.createForm(schema);

  const childInjector = createChildInjector(injector, [
    { provide: WtEngineService, useValue: engineService },
    { provide: WtFormService, useValue: formService },
    { provide: DestroyRef, useValue: destroyRef },
  ]);

  const component = runInInjectionContext(childInjector, () => new WtCollectionComponent());
  const fieldSignal: WritableSignal<NgWtField | undefined> = signal(schema.fields[collectionPath]);
  const pathSignal: WritableSignal<string> = signal(collectionPath);

  Object.assign(component, {
    field: fieldSignal,
    collectionPath: pathSignal,
  });

  const historyService = injector.get(WtHistoryService);

  return {
    component,
    engineService,
    formService,
    historyService,
    fieldSignal,
    destroy: scope.destroy,
  };
}

describe('WtCollectionComponent', () => {
  it('leaves missing inputs unset and applies only declared defaults when adding a row', () => {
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
      harness.component.addItem();
      expect(harness.engineService.exportState()?.values).toEqual({
        'items[0].price': '1.2',
        'items[0].accepted': false,
      });
      expect(harness.formService.hasField('items[0].amount')).toBe(true);
    } finally {
      harness.destroy();
    }
  });

  const inlineSchema: NgWtSchema = {
    version: '2.0',
    fields: {
      items: {
        type: 'collection',
        collection: {
          itemSchema: {
            version: '2.0',
            fields: {
              name: { type: 'text', value: 'Item', ui: { label: 'Item Name' } },
              qty: { type: 'number', value: 1, ui: { label: 'Quantity' } },
            },
          },
        },
      },
    },
  };

  it('blocks every row mutation while the form is readonly or disabled', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    const { component, formService, engineService } = harness;
    try {
      component.addItem();
      const row = component.items()[0];
      if (row === undefined) throw new Error('Expected an initial row');
      const original = engineService.exportState();
      for (const mode of ['setReadonly', 'setDisabled'] as const) {
        formService[mode](true);
        component.addItem();
        expect(engineService.exportState()).toEqual(original);
        component.removeItem(row.engineIndex);
        expect(engineService.exportState()).toEqual(original);
        component.removeByKey(row.key);
        expect(engineService.exportState()).toEqual(original);
        component.clearAll();
        expect(engineService.exportState()).toEqual(original);
        formService[mode](false);
      }
      component.clearAll();
      expect(component.items()).toEqual([]);
    } finally {
      harness.destroy();
    }
  });

  it('should extract itemFieldKeys, getItemField, and build canonical item field paths', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');

    expect(harness.component.itemFieldKeys()).toEqual(['name', 'qty']);
    expect(harness.component.getItemField('name')?.ui?.label).toBe('Item Name');
    expect(harness.component.getItemFieldPath(0, 'name')).toBe('items[0].name');
    expect(harness.component.getItemFieldPath(3, 'qty')).toBe('items[3].qty');

    harness.destroy();
  });

  it('should resolve an omitted [field] input from the form schema', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');

    harness.fieldSignal.set(undefined);
    expect(harness.component.itemFieldKeys()).toEqual(['name', 'qty']);

    harness.destroy();
  });

  it('should support named collection $ref via formService.getUiSchema() fallback', () => {
    const lineItem: NgWtSchema = {
      version: '2.0',
      fields: {
        sku: { type: 'text', value: 'SKU-1', ui: { label: 'SKU' } },
        price: { type: 'number', value: 10, ui: { label: 'Price' } },
      },
    };
    const refSchema: NgWtSchema = {
      version: '2.0',
      fields: {
        items: {
          type: 'collection',
          collection: { itemSchema: 'LineItem' },
        },
      },
    };

    const harness = createCollectionTestHarness(refSchema, 'items', {
      schemaRegistry: { LineItem: lineItem },
    });

    // Even when the raw authoring field input has itemSchema: 'LineItem', component resolves via formService
    expect(harness.component.itemFieldKeys()).toEqual(['sku', 'price']);
    expect(harness.component.getItemField('sku')?.ui?.label).toBe('SKU');

    harness.component.addItem();
    expect(harness.component.items().map((item) => item.engineIndex)).toEqual([0]);
    expect(harness.engineService.getValue('items[0].sku')).toBe('SKU-1');
    expect(harness.engineService.getValue('items[0].price')).toBe(10);

    harness.destroy();
  });

  it('should track rows by stable keys and return an empty path for a deleted row key', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    harness.component.addItem();
    harness.component.addItem();
    harness.component.addItem();

    const rows = harness.component.items();
    expect(rows.map((row) => row.key)).toEqual([
      harness.engineService.rowKeyAt('items', 0),
      harness.engineService.rowKeyAt('items', 1),
      harness.engineService.rowKeyAt('items', 2),
    ]);

    const firstKey = rows[0]?.key ?? '';
    const secondKey = rows[1]?.key ?? '';
    const thirdKey = rows[2]?.key ?? '';
    expect(harness.component.getRowFieldPath(firstKey, 'name')).toBe('items[0].name');

    harness.component.removeItem(0);
    expect(harness.component.getRowFieldPath(firstKey, 'name')).toBe('');
    expect(harness.component.getRowFieldPath(secondKey, 'name')).toBe('items[1].name');
    expect(harness.component.getRowFieldPath(thirdKey, 'name')).toBe('items[2].name');
    expect(harness.component.items()).toEqual([
      { engineIndex: 1, key: secondKey },
      { engineIndex: 2, key: thirdKey },
    ]);

    harness.destroy();
  });

  it('should clamp currentPage when removing the last item on page 2 and reset on clearAll', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');

    // Add 6 items (pageSize is 5 -> 2 pages)
    for (let i = 0; i < 6; i++) {
      harness.component.addItem();
    }

    expect(harness.component.items().length).toBe(6);
    expect(harness.component.totalPages()).toBe(2);
    expect(harness.component.currentPage()).toBe(0);
    expect(harness.component.paginatedItems().length).toBe(5);

    // Navigate to page 2 (index 1)
    harness.component.nextPage();
    expect(harness.component.currentPage()).toBe(1);
    expect(harness.component.paginatedItems().length).toBe(1);

    // Remove the single item on page 2 -> currentPage must clamp back to page 1 (index 0)
    const itemOnPage2 = harness.component.paginatedItems()[0];
    if (!itemOnPage2) throw new Error('Expected item on page 2');
    harness.component.removeItem(itemOnPage2.engineIndex);

    expect(harness.component.items().length).toBe(5);
    expect(harness.component.totalPages()).toBe(1);
    expect(harness.component.currentPage()).toBe(0);
    expect(harness.component.paginatedItems().length).toBe(5);

    // Clear all items -> currentPage is 0 and items is empty
    harness.component.clearAll();
    expect(harness.component.items().length).toBe(0);
    expect(harness.component.currentPage()).toBe(0);

    harness.destroy();
  });

  it('gives every button including the empty-state Add button type="button" and uses semantic data-wt attributes without demo Tailwind tokens', () => {
    const sourcePath = path.join(__dirname, '../../src/components/wt-collection.component.ts');
    const source = readFileSync(sourcePath, 'utf8');
    const buttonTags = source.match(/<button[\s\S]*?>/g) ?? [];
    expect(buttonTags.length).toBeGreaterThanOrEqual(5);
    for (const tag of buttonTags) {
      expect(tag).toContain('type="button"');
      if (tag.includes('-item')) expect(tag).toContain('[disabled]="mutationDisabled()"');
    }
    expect(source).toContain('data-wt-action="add-item"');
    expect(source).toContain('data-wt-action="add-first-item"');
    expect(source).not.toContain('data-cy');
    expect(source).not.toMatch(/\b(bg-brand|border-line|bg-page|text-muted|bg-danger-soft)\b/);
  });

  it('skips nested collection fields during addItem() so nested collections are never initialized as empty strings', () => {
    const nestedSchema: NgWtSchema = {
      version: '2.0',
      fields: {
        orders: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '2.0',
              fields: {
                title: { type: 'text', value: 'Order' },
                lines: {
                  type: 'collection',
                  collection: {
                    itemSchema: {
                      version: '2.0',
                      fields: {
                        sku: { type: 'text', value: 'SKU-1' },
                        qty: { type: 'number', value: 2 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const harness = createCollectionTestHarness(nestedSchema, 'orders');
    harness.component.addItem();

    const engine = harness.engineService.getEngine();
    expect(harness.engineService.getValue('orders[0].title')).toBe('Order');
    expect(engine?.getBlackboard().get('orders[0].lines')).toBeUndefined();

    harness.engineService.appendItem('orders[0].lines', { sku: 'ABC', qty: 3 });
    expect(harness.engineService.getValue('orders[0].lines[0].sku')).toBe('ABC');
    expect(harness.engineService.getValue('orders[0].lines[0].qty')).toBe(3);

    harness.destroy();
  });

  it('clamps pagination reactively across Undo, Redo, and importState() without leaving empty out-of-range pages', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');

    harness.component.addItem();
    harness.component.addItem();
    const twoItemSnapshot = harness.engineService.exportState();
    expect(twoItemSnapshot).toBeDefined();

    for (let i = 0; i < 3; i++) {
      harness.component.addItem();
    }

    harness.component.addItem();
    expect(harness.component.items().length).toBe(6);
    expect(harness.component.totalPages()).toBe(2);

    harness.component.nextPage();
    expect(harness.component.currentPage()).toBe(1);
    expect(harness.component.paginatedItems().length).toBe(1);

    // Undo shrinks count back to 5 -> currentPage immediately clamps from 1 to 0
    harness.historyService.undo();
    expect(harness.component.items().length).toBe(5);
    expect(harness.component.totalPages()).toBe(1);
    expect(harness.component.currentPage()).toBe(0);
    expect(harness.component.paginatedItems().length).toBe(5);

    // Redo restores 6 items and importState shrinks back cleanly
    harness.historyService.redo();
    expect(harness.component.items().length).toBe(6);
    expect(harness.component.totalPages()).toBe(2);

    harness.component.nextPage();
    expect(harness.component.currentPage()).toBe(1);
    if (!twoItemSnapshot) throw new Error('Expected exported snapshot');
    harness.engineService.importState(twoItemSnapshot);
    expect(harness.component.items().length).toBe(2);
    expect(harness.component.totalPages()).toBe(1);
    expect(harness.component.currentPage()).toBe(0);
    expect(harness.component.paginatedItems().length).toBe(2);

    harness.destroy();
  });

  it('preserves stable row keys across item removal, undo, and redo', () => {
    const harness = createCollectionTestHarness(inlineSchema, 'items');
    harness.component.addItem();
    harness.component.addItem();
    harness.component.addItem();

    const initialRows = harness.component.items();
    const firstKey = initialRows[0]?.key ?? '';
    const secondKey = initialRows[1]?.key ?? '';
    const thirdKey = initialRows[2]?.key ?? '';
    expect(firstKey).not.toBe('');
    expect(secondKey).not.toBe('');
    expect(thirdKey).not.toBe('');

    harness.component.removeByKey(firstKey);
    expect(harness.component.items()).toEqual([
      { engineIndex: 1, key: secondKey },
      { engineIndex: 2, key: thirdKey },
    ]);
    expect(harness.component.getRowFieldPath(firstKey, 'name')).toBe('');
    expect(harness.component.getRowFieldPath(secondKey, 'name')).toBe('items[1].name');

    harness.historyService.undo();
    expect(harness.component.items()).toEqual([
      { engineIndex: 0, key: firstKey },
      { engineIndex: 1, key: secondKey },
      { engineIndex: 2, key: thirdKey },
    ]);
    expect(harness.component.getRowFieldPath(firstKey, 'name')).toBe('items[0].name');

    harness.historyService.redo();
    expect(harness.component.items()).toEqual([
      { engineIndex: 1, key: secondKey },
      { engineIndex: 2, key: thirdKey },
    ]);
    expect(harness.component.getRowFieldPath(firstKey, 'name')).toBe('');
    expect(harness.component.getRowFieldPath(thirdKey, 'name')).toBe('items[2].name');

    harness.destroy();
  });
});
