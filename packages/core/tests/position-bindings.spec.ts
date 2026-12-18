import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  SchemaLintCode,
  WtEngine,
  WtValidation,
  lintSchema,
  type PatchMetadataCommand,
  type WtField,
  type WtSchema,
} from '../src';

const options = { positionBindings: true, allowUnresolvedDependencies: true };
const rows = (itemSchema: WtSchema): WtField => ({ collection: { itemSchema } });
const show = (rule: string) => ({ rule, onHide: HiddenValueBehavior.Preserve });
const patch = (path: string, payload: PatchMetadataCommand['payload']): PatchMetadataCommand => ({
  type: CommandType.PatchMetadata,
  path,
  payload,
});

function positionError(path: string, name: string, reason: 'positionCollision' | 'positionScope') {
  return expect.objectContaining({
    code: ErrorCode.CompileInvalidMetadata,
    details: { operation: CommandType.PatchMetadata, reason, path },
    message:
      reason === 'positionCollision'
        ? `Position binding "${name}" at "${path}" would shadow an existing field.`
        : `Position binding "${name}" is out of scope at "${path}".`,
  });
}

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
        expect(() => engine.dispatch(patch(path, field))).toThrowError(
          positionError(path, dep, 'positionScope'),
        );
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

describe('incremental position declaration checks', () => {
  it('checks dormant template readers without waiting for child rows', () => {
    const engine = new WtEngine();
    engine.compile(
      { items: rows({ children: rows({ rank: { rule: '$parent.position' } }) }) },
      options,
    );
    engine.appendItem('items');
    engine.dispatch(patch('items', { visibility: show('1 == 1') }));
    const before = engine.exportState();
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'items[0].position',
        payload: { value: 1 },
      }),
    ).toThrowError(
      expect.objectContaining({
        code: ErrorCode.CompileInvalidMetadata,
        details: expect.objectContaining({
          reason: 'positionCollision',
          path: 'items[*].children[*].rank',
        }),
      }),
    );
    expect(engine.exportState()).toEqual(before);
    engine.appendItem('items[0].children');
    expect(engine.explain('items[0].children[0].rank').value).toBe(0);
  });

  it('uses schema order when concrete and dormant readers compete', () => {
    const engine = new WtEngine();
    const first = 'items[0].children[0].a';
    engine.compile(
      {
        [first]: { rule: '$parent.position' },
        items: rows({ children: rows({ b: { rule: '$parent.position' } }) }),
      },
      options,
    );
    expect(() => engine.dispatch(patch('items[0].position', { value: 1 }))).toThrowError(
      positionError(first, '$parent.position', 'positionCollision'),
    );
  });

  it('keeps the first declaration when readers are patched in reverse order or restored', () => {
    const engine = new WtEngine();
    engine.compile({ items: rows({ children: rows({ a: {}, b: {} }) }) }, options);
    engine.appendItem('items');
    engine.appendItem('items[0].children');
    const first = 'items[0].children[0].a';
    engine.dispatch(patch('items[0].children[0].b', { rule: '$parent.position' }));
    engine.dispatch(patch(first, { visibility: show('$parent.position == 0') }));
    const conflict = () => engine.dispatch(patch('items[0].position', { value: 2 }));
    const diagnostic = positionError(first, '$parent.position', 'positionCollision');
    expect(conflict).toThrowError(diagnostic);
    expect(conflict).toThrowError(diagnostic);
    engine.dispatch(patch(first, { visibility: undefined }));
    expect(conflict).toThrowError(
      positionError('items[0].children[0].b', '$parent.position', 'positionCollision'),
    );
  });

  it('keeps the first $position reader on a value patch and releases it on removal', () => {
    const engine = new WtEngine();
    const path = 'items[0].a';
    engine.compile(
      {
        items: rows({}),
        [path]: { value: 1, validations: [{ rule: '$position == 0', message: 'Rank' }] },
        'items[0].b': { rule: '$position' },
      },
      options,
    );
    engine.dispatch(patch(path, { value: 2 }));
    const declaration = patch('$position', { value: 4 });
    expect(() => engine.dispatch(declaration)).toThrowError(
      positionError(path, '$position', 'positionCollision'),
    );
    engine.removeItem('items', 0);
    engine.dispatch(declaration);
    expect(engine.explain('$position').value).toBe(4);
  });

  it.each([
    { rule: '$parent2.position' },
    { visibility: show('$parent2.position == 0') },
    { validations: [{ rule: '$parent2.position == 0', message: 'Rank' }] },
  ])('rejects an ancestor template collision on a sparse patch of %o', (payload) => {
    const engine = new WtEngine();
    engine.compile(
      { items: rows({ position: {}, children: rows({ lines: rows({ input: {} }) }) }) },
      options,
    );
    const before = engine.exportState();
    const path = 'items[7].children[3].lines[1].input';
    expect(() => engine.dispatch(patch(path, payload))).toThrowError(
      positionError(path, '$parent2.position', 'positionCollision'),
    );
    expect(engine.exportState()).toEqual(before);
    expect(engine.getCollectionRows('items')).toHaveLength(0);
  });

  it('rolls back failed checks in either preview and in nested batches', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile(
      { keep: { value: 0 }, items: rows({ children: rows({ input: { value: 1 } }) }) },
      options,
    );
    engine.appendItem('items');
    engine.appendItem('items[0].children');
    const path = 'items[0].children[0].input';
    const reader = patch(path, {
      validations: [{ rule: '$parent.position > 0', message: 'Rank' }],
    });
    const declaration = patch('items[0].position', { value: 7 });
    const before = engine.exportState();
    const schema = engine.getSchema();
    const revision = engine.getSchemaRevision();
    const rowsBefore = engine.getPresentationRows('items');
    const result = validation.getFieldSlice(path);
    const events = vi.fn();
    const project = vi.fn();
    engine.subscribe(events);
    for (const [invalid, error] of [
      [declaration, positionError(path, '$parent.position', 'positionCollision')],
      [
        patch(path, { rule: '$parent2.position' }),
        positionError(path, '$parent2.position', 'positionScope'),
      ],
    ] as const) {
      expect(() => engine.preview([reader, invalid])).toThrowError(error);
      expect(() => engine.withPreview([reader, invalid], project)).toThrowError(error);
      expect(() =>
        engine.batch((send) => {
          send(reader);
          engine.batch((nested) => nested(invalid));
        }),
      ).toThrowError(error);
      expect(engine.getSchemaRevision()).toBe(revision);
      expect(engine.getSchema()).toEqual(schema);
      expect(engine.exportState()).toEqual(before);
      expect(engine.getPresentationRows('items')).toBe(rowsBefore);
      expect(validation.getFieldSlice(path)).toBe(result);
    }
    expect(project).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
    engine.batch((send) => {
      send({ type: CommandType.SetValue, path: 'keep', payload: 2 });
      expect(() =>
        engine.batch((inner) => {
          inner(reader);
          inner(declaration);
        }),
      ).toThrowError(positionError(path, '$parent.position', 'positionCollision'));
      send(declaration);
    });
    expect(engine.explain('keep').value).toBe(2);
    expect(engine.explain(declaration.path).value).toBe(7);
    expect(validation.getValidationStatus().issues).toEqual([]);
    validation.destroy();
    engine.destroy();
  });

  it('indexes concrete-only readers, retires them and restores them after rollback', () => {
    const engine = new WtEngine();
    engine.compile({ items: rows({ children: rows({ rank: {} }) }) }, options);
    engine.appendItem('items');
    engine.appendItem('items');
    engine.appendItem('items[0].children');
    const rank = 'items[0].children[0].rank';
    const reader = {
      type: CommandType.PatchMetadata,
      path: rank,
      payload: { rule: '$parent.position' },
    } as const;
    const retire = {
      type: CommandType.PatchMetadata,
      path: rank,
      payload: { rule: undefined },
    } as const;
    const declaration = {
      type: CommandType.PatchMetadata,
      path: 'items[0].position',
      payload: { value: 1 },
    } as const;
    const collision = expect.objectContaining({
      code: ErrorCode.CompileInvalidMetadata,
      details: expect.objectContaining({ reason: 'positionCollision', path: rank }),
    });
    const beforeReader = engine.exportState();
    engine.preview([reader]);
    expect(engine.exportState()).toEqual(beforeReader);
    // A previewed reference must not survive as a committed reader.
    engine.withPreview([declaration], (view) => {
      expect(view.explain(declaration.path).value).toBe(1);
    });
    engine.dispatch(reader);
    // A concrete-only reader does not reserve the same field on a different row.
    engine.dispatch({ ...declaration, path: 'items[1].position' });
    const before = engine.exportState();
    expect(() => engine.dispatch(declaration)).toThrowError(collision);
    engine.batch(() => {
      expect(() =>
        engine.batch((send) => {
          send(retire);
          send(declaration);
          throw new Error('abort');
        }),
      ).toThrow('abort');
      expect(engine.exportState()).toEqual(before);
    });
    expect(() => engine.dispatch(declaration)).toThrowError(collision);
    engine.withPreview([retire, declaration], (view) => {
      expect(view.explain(declaration.path).value).toBe(1);
    });
    expect(() => engine.dispatch(declaration)).toThrowError(collision);
    engine.dispatch(retire);
    engine.dispatch(declaration);
    expect(engine.explain(declaration.path).value).toBe(1);
    expect(() => engine.dispatch(reader)).toThrowError(collision);
  });

  it('rejects malformed parent position aliases in PatchMetadata and preserves reader order across RemoveItem preview', () => {
    const engine = new WtEngine();
    engine.compile(
      {
        root: { value: 1 },
        items: {
          collection: {
            itemSchema: {
              a: { value: 0 },
            },
          },
        },
      },
      { positionBindings: true },
    );
    engine.appendItem('items');
    engine.appendItem('items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].a',
      payload: { rule: '$position' },
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[1].a',
      payload: { rule: '$position' },
    });
    for (const rule of ['$parent0.foo.position', '$parent1.foo.position', '$parent.foo.position']) {
      expect(() =>
        engine.dispatch({
          type: CommandType.PatchMetadata,
          path: 'root',
          payload: { rule },
        }),
      ).toThrow(ErrorCode.CompileUndefinedIdentifier);
    }

    const collide = {
      type: CommandType.PatchMetadata,
      path: '$position',
      payload: { value: 1 },
    } as const;
    const expected = expect.objectContaining({
      code: ErrorCode.CompileInvalidMetadata,
      details: expect.objectContaining({ reason: 'positionCollision', path: 'items[0].a' }),
    });
    expect(() => engine.dispatch(collide)).toThrowError(expected);
    engine.preview([{ type: CommandType.RemoveItem, path: 'items', index: 0 }]);
    expect(() => engine.dispatch(collide)).toThrowError(expected);
    engine.destroy();
  });
});
