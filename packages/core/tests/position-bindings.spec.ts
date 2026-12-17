import { describe, expect, it } from 'vitest';

import {
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  SchemaLintCode,
  WtEngine,
  WtValidation,
  lintSchema,
  type WtField,
  type WtSchema,
} from '../src';

const options = { positionBindings: true, allowUnresolvedDependencies: true };
const rows = (itemSchema: WtSchema): WtField => ({ collection: { itemSchema } });
const show = (rule: string) => ({ rule, onHide: HiddenValueBehavior.Preserve });
const key = (engine: WtEngine, path: string, index: number) => {
  const id = engine.getCollectionRowKey(path, index);
  if (!id) throw new Error('Expected a row');
  return id;
};

describe('position bindings', () => {
  it('preserves the legacy parent field and diagnoses shadowing including later patches', () => {
    const engine = new WtEngine();
    const children = rows({ rank: { rule: '$parent.position' } });
    const schema = { items: rows({ position: { value: 21 }, children }) };
    engine.compile(schema);
    engine.appendItem('items');
    engine.appendItem('items[0].children');
    const rank = 'items[0].children[0].rank';
    expect(engine.explain(rank).value).toBe(21);
    const collision = expect.objectContaining({
      code: ErrorCode.CompileInvalidMetadata,
      details: expect.objectContaining({ reason: 'positionCollision' }),
    });
    expect(() => engine.compile(schema, options)).toThrowError(collision);
    expect(lintSchema(schema, options).issues).toContainEqual(
      expect.objectContaining({ code: SchemaLintCode.InvalidFieldMetadata }),
    );
    expect(engine.explain(rank).value).toBe(21);
    engine.compile({ items: rows({ children }) }, options);
    engine.appendItem('items');
    const before = engine.exportState();
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'items[0].position',
        payload: { value: 7 },
      }),
    ).toThrowError(collision);
    expect(engine.exportState()).toEqual(before);
    engine.appendItem('items[0].children');
    expect(engine.explain(rank).value).toBe(0);
  });

  it('rejects invalid scope in compile, lint and patches even with late resolution', () => {
    const engine = new WtEngine();
    engine.compile({ top: {}, items: rows({ x: {} }) }, options);
    engine.appendItem('items');
    for (const dep of [
      '$position',
      '$parent.position',
      '$parent0.position',
      '$parent1.position',
      '$parent02.position',
      '$parent2.position',
      '$item.position',
    ]) {
      const path = dep === '$position' ? 'top' : 'items[0].x';
      for (const field of [
        { rule: dep },
        { visibility: show(dep) },
        { validations: [{ rule: dep, message: 'invalid' }] },
      ]) {
        const schema = path === 'top' ? { top: field } : { items: rows({ x: field }) };
        const invalid = expect.objectContaining({
          code: ErrorCode.CompileInvalidMetadata,
          details: expect.objectContaining({ reason: 'positionScope' }),
        });
        expect(() => engine.compile(schema, options)).toThrowError(invalid);
        expect(() =>
          engine.dispatch({ type: CommandType.PatchMetadata, path, payload: field }),
        ).toThrowError(invalid);
        expect(lintSchema(schema, options).issues).toContainEqual(
          expect.objectContaining({ code: SchemaLintCode.InvalidFieldMetadata }),
        );
      }
    }
  });

  it('propagates effective changes only, retaining dirty neighbours across staged reads', () => {
    const evaluated: string[] = [];
    const engine = new WtEngine({ onTrace: (trace) => evaluated.push(...trace.evaluatedPaths) });
    engine.compile(
      {
        items: rows({
          first: { rule: 'IF($position == 0, 1, 0)' },
          chained: { rule: 'first + 1' },
          omitted: {
            value: 1,
            visibility: { rule: '$position == 0', onHide: HiddenValueBehavior.Omit },
          },
          rank: { rule: '$position' },
          input: { value: 3 },
          both: { rule: 'chained + input' },
        }),
        count: { rule: 'SUM(items[*].chained)' },
        total: { rule: 'SUM(items[*].omitted)' },
      },
      options,
    );
    for (let i = 0; i < 3; i++) engine.appendItem('items');
    const last = key(engine, 'items', 2);
    evaluated.length = 0;
    engine.moveItemByKey('items', last, 1);
    expect(evaluated.sort()).toEqual([
      'items[1].first',
      'items[1].rank',
      'items[2].first',
      'items[2].rank',
    ]);
    evaluated.length = 0;
    engine.batch((dispatch) => {
      engine.moveItemByKey('items', last, 0);
      expect(engine.explain('items[0].rank').value).toBe(1);
      expect(engine.explain('items[2].chained').value).toBe(2);
      expect(engine.explain('total').value).toBe(1);
      dispatch({ type: CommandType.SetValue, path: 'items[0].input', payload: 8 });
      expect(engine.explain('items[0].both').value).toBe(9);
      expect(engine.explain('items[2].rank').value).toBe(0);
      expect(engine.explain('count').value).toBe(4);
    });
    expect(evaluated.filter((path) => path === 'count')).toHaveLength(1);
    expect(evaluated).not.toContain('items[1].chained');
    engine.batch(() => {
      engine.moveItemByKey('items', last, 1);
      expect(engine.explain('total').value).toBe(1);
      engine.moveItemByKey('items', last, 0);
      expect(engine.explain('total').value).toBe(1);
    });
  });

  it('keeps ancestor positions out of field dependencies and closes only the affected gaps', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile(
      {
        items: rows({
          children: rows({
            lines: rows({
              rank: { rule: '100 * $parent2.position + 10 * $parent.position + $position' },
              slot: { rule: '100 * $parent2.index + 10 * $parent.index + $index' },
              input: {
                value: 1,
                validations: [{ rule: '$parent2.position == 0', message: 'first' }],
              },
              badge: { visibility: show('$parent.position == 0') },
            }),
          }),
        }),
      },
      options,
    );
    for (const path of ['items', 'items[1].children', 'items[1].children[1].lines']) {
      engine.appendItem(path);
      engine.appendItem(path);
    }
    const prefix = 'items[1].children[1].lines[1].';
    const rank = () => engine.explain(prefix + 'rank').value;
    expect(rank()).toBe(111);
    expect(engine.explain(prefix + 'rank').dependencies).toEqual([]);
    expect(validation.getValidationStatus().issues).toHaveLength(2);
    engine.batch(() => {
      engine.moveItemByKey('items', key(engine, 'items', 1), 0);
      expect(rank()).toBe(11);
      engine.moveItemByKey('items[1].children', key(engine, 'items[1].children', 1), 0);
      expect(rank()).toBe(1);
      expect(engine.isFieldVisible(prefix + 'badge')).toBe(true);
      engine.moveItemByKey(
        'items[1].children[1].lines',
        key(engine, 'items[1].children[1].lines', 1),
        0,
      );
      expect(rank()).toBe(0);
    });
    expect(engine.explain(prefix + 'slot').value).toBe(111);
    expect(validation.getValidationStatus().issues).toEqual([]);
  });
});
