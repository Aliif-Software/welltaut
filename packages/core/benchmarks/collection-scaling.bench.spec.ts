import { describe, expect, it } from 'vitest';

import { CommandType, WtEngine, type ExportedEngineState } from '../src';

// Count iterator advances during the synchronous operation so scheduler noise and GC
// cannot mask a scan of every existing row on each insertion.
function mapSteps(run: () => void): number {
  const iterator: MapIterator<unknown> = Object.getPrototypeOf(new Map().entries());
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

describe('collection scaling', () => {
  it.each(['append', 'import'] as const)(
    'bounds %s map traversal at four times the rows',
    (operation) => {
      const small = work(operation, 256);
      expect(small).toBeGreaterThan(0);
      expect(work(operation, 1024)).toBeLessThanOrEqual(5 * small);
    },
  );
});
