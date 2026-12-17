import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  WtEngine,
  WtValidation,
  type MoveItemCommand,
  type PreviewView,
} from '../src';

const move = (rowKey: string, toPosition: number, path = 'items'): MoveItemCommand => ({
  type: CommandType.MoveItem,
  path,
  rowKey,
  toPosition,
});

function sparseEngine() {
  const engine = new WtEngine();
  engine.compile({
    items: { collection: { itemSchema: {} } },
    other: { collection: { itemSchema: {} } },
    field: {},
  });
  engine.importState({
    version: 1,
    values: {},
    errors: {},
    rowKeys: {
      items: [
        { key: 'C', index: 8 },
        { key: 'A', index: 0 },
        { key: 'B', index: 3 },
      ],
    },
  });
  return engine;
}

function display(engine: Pick<PreviewView, 'getPresentationRows'>, path = 'items') {
  return engine.getPresentationRows(path).map((row) => row.key);
}

describe('presentation order', () => {
  it('exports detached numeric rows across sparse word boundaries in any display order', () => {
    const engine = new WtEngine({ maxCollectionIndex: Number.MAX_SAFE_INTEGER });
    engine.compile({ items: { collection: { itemSchema: {} } } });
    const slots = [
      0,
      1,
      30,
      31,
      32,
      33,
      63,
      1023,
      1024,
      32767,
      32768,
      2 ** 32 - 1,
      2 ** 32,
      2 ** 50,
      Number.MAX_SAFE_INTEGER,
    ];
    const rows = slots.map((index) => ({ key: String(index), index }));
    const reversed = rows.map(({ key }) => key).reverse();
    engine.importState({
      version: 2,
      values: {},
      errors: {},
      rowKeys: { items: rows },
      order: { items: reversed },
      presentContainers: ['items'],
    });
    const detached = engine.exportState();
    expect(detached.rowKeys.items).toEqual(rows);
    expect(detached.order.items).toEqual(reversed);
    const snapshot = engine.getCollectionRows('items');
    expect(snapshot).toEqual(rows);
    expect(snapshot.every(Object.isFrozen)).toBe(true);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(detached.rowKeys.items?.[0]).not.toBe(snapshot[0]);
    expect(engine.exportCollectionRows().items?.[0]).not.toBe(snapshot[0]);
    expect(engine.getCollectionRows('items')).toBe(snapshot);

    for (const { key } of rows.slice().reverse()) {
      engine.removeItemByKey('items', key);
      rows.pop();
      expect(engine.exportCollectionRows().items ?? []).toEqual(rows);
      expect(engine.getCollectionRows('items')).toEqual(rows);
    }
    expect(detached.rowKeys.items).toHaveLength(slots.length);
    engine.destroy();
  });

  it('moves sparse keys to a final rank, retaining numeric rows and the schema revision', () => {
    const engine = sparseEngine();
    const numeric = engine.getCollectionRows('items');
    const before = engine.getPresentationRows('items');
    const revision = engine.getSchemaRevision();
    const listener = vi.fn();
    engine.subscribe(listener);
    expect(display(engine)).toEqual(['A', 'B', 'C']);
    expect(display(engine, 'other')).toEqual([]);
    const change = engine.moveItemByKey('items', 'A', 2);
    expect(change).toMatchObject({
      changes: {},
      errors: {},
      deletedPaths: [],
      orderChangedPaths: ['items'],
    });
    expect(listener).toHaveBeenCalledExactlyOnceWith(change);
    expect(Object.isFrozen(change.orderChangedPaths)).toBe(true);
    expect(Object.isFrozen(before)).toBe(true);
    expect(before.every(Object.isFrozen)).toBe(true);
    expect(before).toEqual(numeric);
    expect(engine.getCollectionRows('items')).toBe(numeric);
    expect(engine.getSchemaRevision()).toBe(revision);
    expect(display(engine)).toEqual(['B', 'C', 'A']);
    expect(engine.resolveCollectionPath('items', 'A', 'x')).toBe('items[0].x');
    engine.appendItem('items');
    expect(engine.getPresentationRows('items').map((row) => row.index)).toEqual([3, 8, 0, 9]);
    engine.removeItemByKey('items', 'C');
    expect(engine.getPresentationRows('items').map((row) => row.index)).toEqual([3, 0, 9]);
  });

  it('rolls back a snapshot first read inside a successful nested batch', () => {
    const engine = sparseEngine();
    const numeric = engine.getCollectionRows('items');
    const stageRead = () =>
      engine.batch(() => {
        engine.batch(() => {
          expect(display(engine)).toEqual(['C', 'A', 'B']);
        });
      });
    expect(() =>
      engine.batch((send) => {
        send(move('C', 0));
        stageRead();
        throw new Error('outer');
      }),
    ).toThrow('outer');
    expect(engine.getCollectionRows('items')).toBe(numeric);
    expect(display(engine)).toEqual(['A', 'B', 'C']);
    expect(engine.exportState().order.items).toEqual(display(engine));

    // A later inner rollback must leave the outer staged order intact.
    engine.moveItemByKey('items', 'A', 2);
    engine.batch(() => {
      expect(() =>
        engine.batch((send) => {
          send(move('A', 0));
          send(move('C', 0));
          stageRead();
          throw new Error('middle');
        }),
      ).toThrow('middle');
      expect(display(engine)).toEqual(['B', 'C', 'A']);
    });
    expect(engine.getCollectionRows('items')).toBe(numeric);
    engine.destroy();
  });

  it('keeps numeric and presentation snapshots stable across savepoints and inverse moves', () => {
    const engine = sparseEngine();
    const read = () => engine.getPresentationRows('items');
    const committed = read();
    const numeric = engine.getCollectionRows('items');
    const sibling = engine.getPresentationRows('other');
    const stable = () => {
      expect(read()).toBe(committed);
      expect(engine.getCollectionRows('items')).toBe(numeric);
      expect(engine.getPresentationRows('other')).toBe(sibling);
    };
    stable();
    engine.moveItemByKey('items', 'C', 2);
    stable();
    engine.batch((dispatch) => {
      dispatch(move('C', 0));
      const staged = read();
      expect(staged).not.toBe(committed);
      expect(read()).toBe(staged);
      expect(() =>
        engine.batch(() => {
          engine.removeItem('items', 3);
          expect(read()).toHaveLength(2);
          expect(engine.getCollectionRows('items')).toHaveLength(2);
          throw new Error('nested');
        }),
      ).toThrow('nested');
      expect(read()).toBe(staged);
      expect(engine.getCollectionRows('items')).toBe(numeric);
      engine.batch((inner) => inner(move('C', 2)));
      expect(read()).toEqual(committed);
    });
    stable();
    let expired: PreviewView | undefined;
    const preview = engine.withPreview([move('B', 0)], (view) => {
      expired = view;
      expect(view.getPresentationRows('items')).toBe(read());
      return read();
    });
    expect(() => expired?.getPresentationRows('items')).toThrowError(
      expect.objectContaining({ code: ErrorCode.NoActiveTransaction }),
    );
    expect(preview).not.toBe(committed);
    stable();
    expect(() =>
      engine.withPreview([move('A', 2)], () => {
        expect(read()).not.toBe(committed);
        throw new Error('project');
      }),
    ).toThrow('project');
    stable();
    engine.dispatch({ type: CommandType.SetValue, path: 'field', payload: 12 });
    engine.importState(engine.exportState());
    stable();
    engine.moveItemByKey('items', 'B', 0);
    expect(read()).not.toBe(committed);
    expect(read()).not.toBe(preview);
    expect(read()).toEqual(preview);
    expect(engine.getCollectionRows('items')).toBe(numeric);
    expect(engine.getPresentationRows('other')).toBe(sibling);
  });

  it('emits net order only, including previews and individual removed descendants', () => {
    const engine = sparseEngine();
    const listener = vi.fn();
    engine.subscribe(listener);
    expect(engine.preview([move('C', 0)]).orderChangedPaths).toEqual(['items']);
    expect(engine.withPreview([move('C', 0)], (view) => display(view))).toEqual(['C', 'A', 'B']);
    expect(display(engine)).toEqual(['A', 'B', 'C']);
    expect(engine.execute([move('C', 0), move('C', 2)]).orderChangedPaths).toBeUndefined();
    expect(engine.dispatch(move('B', 1)).orderChangedPaths).toBeUndefined();
    expect(listener).not.toHaveBeenCalled();
    const change = engine.batch((dispatch) => {
      dispatch(move('A', 1));
      engine.appendItem('other');
      dispatch(move('C', 0));
    });
    expect(change.orderChangedPaths).toEqual(['items', 'other']);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('checks the collection, local key and final position in the active frame', () => {
    const engine = sparseEngine();
    const before = engine.exportState();
    for (const [command, reason] of [
      [move('A', 0, 'bad'), 'collection'],
      [move('A', 0, 'field'), 'collection'],
      [move('A', 0, 'other'), 'rowKey'],
      [move(' ', 0), 'rowKey'],
      [move(' A', 0), 'rowKey'],
      [move('A', -1), 'position'],
      [move('A', 0.5), 'position'],
      [move('A', NaN), 'position'],
      [move('B', Infinity), 'position'],
      [move('A', 3), 'position'],
    ] as const) {
      expect(() => engine.execute([move('A', 1), command])).toThrowError(
        expect.objectContaining({
          code: ErrorCode.InvalidCommand,
          details: expect.objectContaining({ reason }),
        }),
      );
      expect(engine.exportState()).toEqual(before);
    }
    expect(() =>
      engine.batch((dispatch) => {
        engine.removeItemByKey('items', 'B');
        dispatch(move('B', 0));
      }),
    ).toThrowError();
    expect(display(engine)).toEqual(['A', 'B', 'C']);
    expect(() => engine.getPresentationRows('field')).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
  });

  it('recalculates the whole shifted interval and dependent children without visiting the raw sum', () => {
    const evaluations: string[] = [];
    const engine = new WtEngine({ onTrace: (event) => evaluations.push(...event.evaluatedPaths) });
    const validation = new WtValidation(engine);
    const visible = (rule: string) => ({ rule, onHide: HiddenValueBehavior.Preserve });
    engine.compile(
      {
        items: {
          collection: {
            itemSchema: {
              price: { validations: [{ rule: '$position < 2', message: 'Position' }] },
              weighted: { rule: 'price * ($position + 1)' },
              note: { value: '', visibility: visible('$position == 0') },
              lines: {
                collection: {
                  itemSchema: {
                    rank: { rule: '$parent.position' },
                    badge: { value: '', visibility: visible('rank == 0') },
                  },
                },
              },
            },
          },
        },
        sum: {
          rule: 'SUM(items[*].weighted)',
          validations: [{ rule: 'value <= 150', message: 'Sum' }],
        },
        raw: { rule: 'SUM(items[*].price)' },
      },
      { positionBindings: true },
    );
    engine.importState({
      version: 1,
      values: { 'items[0].price': 10, 'items[3].price': 20, 'items[8].price': 40 },
      errors: {},
      rowKeys: {
        items: [
          { key: 'A', index: 0 },
          { key: 'B', index: 3 },
          { key: 'C', index: 8 },
        ],
        'items[0].lines': [{ key: 'LA', index: 2 }],
        'items[3].lines': [{ key: 'LB', index: 2 }],
        'items[8].lines': [{ key: 'LC', index: 2 }],
      },
    });
    const history = new EngineHistory(engine);
    history.attach();
    function check(keys: string[], total: number, ranks: number[], issues: string[]) {
      expect(display(engine)).toEqual(keys);
      expect(engine.explain('sum').value).toBe(total);
      expect(engine.explain('raw').value).toBe(keys.length === 3 ? 70 : 60);
      expect(
        validation
          .getValidationStatus()
          .issues.map((issue) => issue.path)
          .sort(),
      ).toEqual(issues);
      const rows = engine.getCollectionRows('items');
      expect(rows.map(({ index }) => engine.explain(`items[${index}].weighted`).value)).toEqual(
        total === 170 ? [10, 40, 120] : total === 120 ? [20, 60, 40] : [40, 40],
      );
      expect(
        rows.map(({ index }) => engine.getCollectionRowKey(`items[${index}].lines`, 2)),
      ).toEqual(rows.map(({ key }) => 'L' + key));
      expect(
        rows.map(({ index }) => engine.explain(`items[${index}].lines[2].rank`).value),
      ).toEqual(ranks);
      for (const name of ['note', 'lines[2].badge']) {
        expect(
          rows
            .filter(({ index }) => engine.isFieldVisible(`items[${index}].${name}`))
            .map((row) => row.key),
        ).toEqual([keys[0]]);
      }
    }
    const initial = () => check(['A', 'B', 'C'], 170, [0, 1, 2], ['items[8].price', 'sum']);
    const moved = () => check(['C', 'A', 'B'], 120, [1, 2, 0], ['items[3].price']);
    const removed = () => check(['C', 'B'], 80, [1, 0], []);
    initial();
    const draft = { text: '20.', message: 'Complete the price' };
    validation.setDraft('items[3].price', draft);
    expect(engine.preview([move('C', 0)]).orderChangedPaths).toEqual(['items']);
    expect(
      engine.withPreview([move('C', 0)], (view) => [display(view), view.explain('sum').value]),
    ).toEqual([['C', 'A', 'B'], 120]);
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(move('C', 0));
        expect(() =>
          engine.batch(() => {
            engine.removeItem('items', 0);
            expect(engine.explain('sum').value).toBe(80);
            throw new Error('inner');
          }),
        ).toThrow('inner');
        expect(engine.explain('sum').value).toBe(120);
        throw new Error('outer');
      }),
    ).toThrow('outer');
    expect(validation.getDrafts().get('items[3].price')).toEqual(draft);
    validation.setDraft('items[3].price', undefined);
    initial();
    expect(history.depth()).toEqual({ undo: 0, redo: 0 });
    evaluations.length = 0;
    engine.moveItemByKey('items', 'C', 0);
    moved();
    expect(evaluations).not.toContain('raw');
    expect(evaluations.filter((path) => path === 'sum')).toHaveLength(1);
    expect(engine.removeItem('items', 0).orderChangedPaths).toEqual(['items', 'items[0].lines']);
    removed();
    history.undo();
    moved();
    history.undo();
    initial();
    history.redo();
    moved();
    history.redo();
    removed();
  });
});
