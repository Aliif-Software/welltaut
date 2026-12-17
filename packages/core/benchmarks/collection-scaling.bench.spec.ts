import { describe, expect, it } from 'vitest';

import {
  CommandType,
  WtEngine,
  WtValidation,
  type ExportedEngineState,
  type WtSchema,
} from '../src';

// Count iterator advances during the synchronous operation so scheduler noise and GC
// cannot mask a scan of every existing row on each insertion.
function iteratorSteps(iterator: Iterator<unknown>, run: () => void): number {
  const next = iterator.next;
  let steps = 0;
  iterator.next = function () {
    steps++;
    return next.call(this);
  };
  try {
    run();
    return steps;
  } finally {
    iterator.next = next;
  }
}

function mapSteps(run: () => void): number {
  return iteratorSteps(Object.getPrototypeOf(new Map().entries()), run);
}

function setSteps(run: () => void): number {
  return iteratorSteps(Object.getPrototypeOf(new Set().values()), run);
}

function work(operation: 'append' | 'import', size: number): number {
  const engine = new WtEngine();
  engine.compile({
    items: { collection: { itemSchema: { p: { value: 1 } } } },
    total: { rule: 'SUM(items[*].p)' },
  });
  const rows = Array.from({ length: size }, (_, index) => ({ key: `saved-${index}`, index }));
  const state: ExportedEngineState = {
    version: 1,
    values: Object.fromEntries(rows.map(({ index }) => [`items[${index}].p`, 2])),
    errors: {},
    rowKeys: { items: rows },
  };
  const steps = mapSteps(() => {
    if (operation === 'import') {
      engine.importState(state);
    } else {
      engine.batch((dispatch) => {
        for (let i = 0; i < size; i++) {
          dispatch({ type: CommandType.AppendItem, path: 'items', payload: { p: 2 } });
        }
      });
    }
  });
  expect(engine.explain('total').value).toBe(size * 2);
  expect(engine.getCollectionRows('items')).toHaveLength(size);
  if (operation === 'import') {
    expect(engine.getCollectionRowKey('items', size - 1)).toBe(`saved-${size - 1}`);
  }
  return steps;
}

function implicitAppend(size: number, withBindings: boolean): number {
  const engine = new WtEngine();
  const validation = withBindings ? new WtValidation(engine) : undefined;
  const path = 'orders[0].groups[0].lines';
  const price = 'groups[0].lines[0].price';
  const positive = { rule: 'value > 0', message: 'Positive price required' };
  engine.compile({
    orders: { collection: { itemSchema: {} } },
    [path]: {
      collection: {
        itemSchema: {
          price: withBindings ? { value: 1, validations: [positive] } : { value: 1 },
          line: { rule: 'price + 1' },
        },
      },
    },
    ...(withBindings
      ? {
          [price]: { value: 50 },
          'orders[0].total': { rule: price + ' + 1' },
          'orders[0].check': {
            value: true,
            validations: [{ rule: price + ' < 10', message: 'Too high' }],
          },
        }
      : {}),
  });
  if (validation) expect(validation.getValidationStatus().ready).toBe(false);
  const steps = mapSteps(() => {
    engine.batch((dispatch) => {
      for (let i = 0; i < size; i++) {
        dispatch({ type: CommandType.AppendItem, path, payload: { price: 2 } });
      }
    });
  });
  expect(engine.getCollectionRows(path)).toHaveLength(size);
  expect(engine.explain(path + '[' + (size - 1) + '].line').value).toBe(3);
  if (validation) {
    expect(engine.explain('orders[0].total').value).toBe(3);
    expect(validation.getValidationStatus().ready).toBe(true);
  }
  engine.destroy();
  return steps;
}

const Layout = {
  Single: 'one order',
  Multiple: 'many orders',
  Aggregate: 'many orders with a shared total',
} as const;

function appendWithRebinding(size: number, layout: (typeof Layout)[keyof typeof Layout]): number {
  const engine = new WtEngine();
  const schema: WtSchema = { orders: { collection: { itemSchema: { total: { value: 0 } } } } };
  if (layout === Layout.Aggregate) schema['sum'] = { rule: 'SUM(orders[*].total)' };
  const lines = { collection: { itemSchema: { price: { value: 1 } } } };
  const appends = Array.from({ length: size }, (_, index) => {
    const order = layout === Layout.Single ? 0 : index;
    const line = layout === Layout.Single ? index : 0;
    const path = `orders[${order}].groups[0].lines`;
    const price = `groups[0].lines[${line}].price`;
    const total = layout === Layout.Single ? `orders[0].total${line}` : `orders[${order}].total`;
    schema[path] = lines;
    schema[price] = { value: 50 };
    schema[total] = { rule: price + ' + 1' };
    return { path, total };
  });
  engine.compile(schema);
  // Wildcard members live in sets. A map counter alone misses repeated column scans.
  const count = layout === Layout.Aggregate ? setSteps : mapSteps;
  const steps = count(() => {
    engine.batch((dispatch) => {
      for (const { path } of appends) {
        dispatch({ type: CommandType.AppendItem, path, payload: { price: 2 } });
      }
    });
  });
  for (const { total } of appends) expect(engine.explain(total).value).toBe(3);
  if (layout === Layout.Aggregate) expect(engine.explain('sum').value).toBe(3 * size);
  engine.destroy();
  return steps;
}

describe('collection scaling', () => {
  it.each(['append', 'import'] as const)(
    'bounds %s map traversal at four times the rows',
    (operation) => {
      const small = work(operation, 256);
      expect(small).toBeGreaterThan(0);
      expect(work(operation, 1024)).toBeLessThanOrEqual(5 * small);
    },
  );

  it.each([false, true])(
    'bounds append traversal under an implicit ancestor (relative bindings: %s)',
    (withBindings) => {
      const small = implicitAppend(256, withBindings);
      expect(small).toBeGreaterThan(0);
      expect(implicitAppend(1024, withBindings)).toBeLessThanOrEqual(5 * small);
    },
  );

  it.each(Object.values(Layout))(
    'bounds traversal when every append rebinds a reader in %s',
    (layout) => {
      const small = appendWithRebinding(256, layout);
      expect(small).toBeGreaterThan(0);
      expect(appendWithRebinding(1024, layout)).toBeLessThanOrEqual(5 * small);
    },
  );
});
