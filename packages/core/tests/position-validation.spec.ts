import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  EngineHistory,
  WtEngine,
  WtValidation,
  type MoveItemCommand,
} from '../src';

const line = (i: number) => `items[${i}].price`;
const part = (i: number) => `items[${i}].parts[1].cost`;
const position = { rule: '$position < 2', message: 'Outside first two' };
const ancestor = { rule: '$parent.position == 0', message: 'Parent not first' };
const move = (rowKey: string, toPosition: number, path = 'items'): MoveItemCommand => ({
  type: CommandType.MoveItem,
  path,
  rowKey,
  toPosition,
});

function setup() {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  engine.compile(
    {
      items: {
        collection: {
          itemSchema: {
            price: { value: 5, validations: [position] },
            parts: { collection: { itemSchema: { cost: { value: 1, validations: [ancestor] } } } },
          },
        },
      },
      sibling: { collection: { itemSchema: { cost: { value: 1, validations: [position] } } } },
      plain: {
        collection: {
          itemSchema: {
            qty: { value: 1, validations: [{ rule: 'value > 0', message: 'Required' }] },
          },
        },
      },
      total: { value: 0, validations: [{ rule: 'SUM(items[*].price) > 0', message: 'Positive' }] },
    },
    { positionBindings: true },
  );
  const rows = ['A', 'B', 'C', 'D'].map((key, index) => ({ key, index }));
  engine.importState({
    version: 1,
    values: {},
    errors: {},
    rowKeys: {
      items: rows,
      plain: rows,
      sibling: rows,
      ...Object.fromEntries(
        rows.map(({ key, index }) => [`items[${index}].parts`, [{ key: `P${key}`, index: 1 }]]),
      ),
    },
  });
  return { engine, validation };
}

function countSync(validation: WtValidation) {
  return vi.spyOn(
    validation as unknown as { computeSyncValidation(path: string): unknown },
    'computeSyncValidation',
  );
}

describe('position-dependent validation', () => {
  it('publishes exact owner and child changes on a validation-only reorder', () => {
    const { engine, validation } = setup();
    const events = vi.fn();
    const status = vi.fn();
    const results = vi.fn();
    engine.subscribe(events);
    validation.subscribeToValidationStatus(status);
    validation.subscribeToValidations(results);
    const before = validation.getValidationStatusRevision();
    const revision = engine.getSchemaRevision();
    const unaffected = validation.getFieldSlice(line(3));
    const sibling = validation.validateField('sibling[2].cost');
    expect(validation.getFieldSlice(line(2)).isValid).toBe(false);
    expect(validation.getFieldSlice(part(0)).isValid).toBe(true);
    const count = countSync(validation);
    try {
      const change = engine.moveItemByKey('items', 'C', 0);
      expect(change).toMatchObject({
        changes: {},
        errors: {},
        visibilityChanges: {},
        deletedPaths: [],
        orderChangedPaths: ['items'],
      });
      expect(engine.getSchemaRevision()).toBe(revision);
      expect(events).toHaveBeenCalledExactlyOnceWith(change);
      expect(status).toHaveBeenCalledTimes(1);
      expect(results).toHaveBeenCalledTimes(1);
      expect(validation.getValidationStatusRevision()).toBe(before + 1);
      expect(validation.getFieldSlice(line(2)).isValid).toBe(true);
      expect(validation.getFieldSlice(line(1)).isValid).toBe(false);
      expect(validation.getFieldSlice(part(0)).isValid).toBe(false);
      expect(validation.getFieldSlice(part(2)).isValid).toBe(true);
      expect(validation.getFieldSlice(line(3))).toBe(unaffected);
      expect(validation.validateField('sibling[2].cost')).toBe(sibling);
      expect(count.mock.calls.map(([path]) => path).sort()).toEqual(
        [0, 1, 2].flatMap((i) => [line(i), part(i)]).sort(),
      );
      count.mockClear();
      engine.execute([move('A', 0), move('A', 1)]);
      engine.moveItemByKey('items', 'A', 1);
      expect(status).toHaveBeenCalledTimes(1);
      expect(results).toHaveBeenCalledTimes(1);
      engine.moveItemByKey('plain', 'D', 0);
      expect(count).not.toHaveBeenCalled();
      expect(validation.getFieldSlice(line(3))).toBe(unaffected);
    } finally {
      count.mockRestore();
      engine.destroy();
    }
  });

  it('only refreshes owners whose final rank changed across multiple moves and savepoints', () => {
    const { engine, validation } = setup();
    const unchanged = validation.getFieldSlice(line(1));
    const count = countSync(validation);
    try {
      engine.batch((dispatch) => {
        dispatch(move('A', 2));
        engine.batch((nested) => {
          nested(move('D', 0, 'sibling'));
          nested(move('C', 0));
        });
        dispatch(move('D', 3, 'sibling'));
      });
      expect(engine.getPresentationRows('items').map((row) => row.key)).toEqual([
        'C',
        'B',
        'A',
        'D',
      ]);
      expect(validation.getFieldSlice(line(1))).toBe(unchanged);
      expect(validation.getFieldSlice(line(2)).isValid).toBe(true);
      expect(count.mock.calls.map(([path]) => path).sort()).toEqual(
        [0, 2].flatMap((i) => [line(i), part(i)]).sort(),
      );
    } finally {
      count.mockRestore();
      engine.destroy();
    }
  });

  it('preserves committed slices, sync results and revisions after previews and failed savepoints', () => {
    const { engine, validation } = setup();
    const snapshot = engine.exportState();
    const history = new EngineHistory(engine);
    history.attach();
    const initial = validation.getFieldSlice(line(2));
    const sibling = validation.validateField('sibling[2].cost');
    const cached = validation.validateField(line(2));
    const before = validation.getValidationStatusRevision();
    const subscriber = vi.fn();
    validation.subscribeToValidations(subscriber);
    const count = countSync(validation);
    try {
      engine.preview([move('C', 0)]);
      expect(() =>
        engine.withPreview([move('C', 0)], () => {
          throw new Error('preview');
        }),
      ).toThrow('preview');
      expect(() => engine.execute([move('C', 0), move('absent', 0)])).toThrow();
      expect(() =>
        engine.batch((dispatch) => {
          dispatch(move('C', 0));
          expect(() =>
            engine.batch(() => {
              engine.removeItem('items', 2);
              throw new Error('inner');
            }),
          ).toThrow('inner');
          throw new Error('outer');
        }),
      ).toThrow('outer');
      expect(() => engine.importState({ ...snapshot, presentContainers: [] })).toThrow();
      expect(validation.validateField('sibling[2].cost')).toBe(sibling);
      expect(validation.validateField(line(2))).toBe(cached);
      expect(validation.getFieldSlice(line(2))).toBe(initial);
      expect(validation.getValidationStatusRevision()).toBe(before);
      expect(subscriber).not.toHaveBeenCalled();
      expect(count).not.toHaveBeenCalled();
      expect(history.depth()).toEqual({ undo: 0, redo: 0 });
      expect(engine.exportState()).toEqual(snapshot);
    } finally {
      count.mockRestore();
      engine.destroy();
    }
  });

  it('preserves pending requests and rejected text while updating both sync transitions', async () => {
    const { engine, validation } = setup();
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    const target = line(2);
    const text = { text: 'five', message: 'Use digits' };
    validation.setDraft(line(1), text);
    service.registerAsyncValidator(target, async ({ path }) => ({ path, valid: true }));
    service.registerAsyncValidator(line(3), async ({ path }) => ({
      path,
      valid: false,
      message: 'Remote',
    }));
    const request = service.validateAsync(target, 5);
    const other = service.validateAsync(line(3), 5);
    const epoch = service.getPathEpoch(target);
    const otherEpoch = service.getPathEpoch(line(3));
    expect(validation.validateField(target).valid).toBe(false);
    engine.moveItemByKey('items', 'C', 0);
    expect(validation.getDrafts().get(line(1))).toEqual(text);
    expect(validation.getValidationStatus().pendingPaths).toEqual([target, line(3)]);
    expect(service.getPathEpoch(target)).toBe(epoch);
    expect(service.getPathEpoch(line(3))).toBe(otherEpoch);
    expect(validation.getValidationState(target)?.valid).toBe(true);
    expect((await request).valid).toBe(true);
    expect((await other).errors.some((error) => error.message === 'Remote')).toBe(true);
    engine.moveItemByKey('items', 'C', 2);
    expect(validation.getValidationState(target)?.valid).toBe(false);
    expect(
      validation.getValidationState(line(3))?.errors.some((error) => error.message === 'Remote'),
    ).toBe(true);
    expect(validation.getValidationStatus().pendingPaths).toEqual([]);
    expect(service.getPathEpoch(target)).toBe(epoch);
    expect(validation.getDrafts().get(line(1))).toEqual(text);
    engine.destroy();
  });
});
