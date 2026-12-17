import { describe, expect, it, vi } from 'vitest';

import {
  ArityKind,
  CommandType,
  DependencyGraph,
  ErrorCode,
  FieldMetadataKey,
  FunctionMode,
  FunctionRegistry,
  HiddenValueBehavior,
  WtEngine,
  WtValidation,
} from '../src';

describe('compiled dependencies', () => {
  it('traverses the dependents once per dirty path while the visibility cache is empty', () => {
    const engine = new WtEngine();
    engine.compile({ input: { value: 1 }, total: { rule: 'input * 2' } });
    const lookup = vi.spyOn(DependencyGraph.prototype, 'getDependents');
    try {
      engine.dispatch({ type: CommandType.SetValue, path: 'input', payload: 2 });
      expect(lookup.mock.calls).toEqual([['input'], ['total']]);
    } finally {
      lookup.mockRestore();
      engine.destroy();
    }
  });

  it('keeps partial and full wildcard subscribers independent across clones and resets', () => {
    const graph = new DependencyGraph();
    const column = 'groups[*].items[*].amount';
    const partial = 'groups[2].items[*].amount';
    const path = 'groups[2].items[4].amount';
    const other = 'groups[3].items[4].amount';
    graph.register('local', [partial]);
    graph.addWildcardEdge(column, path);
    const saved = graph.clone();
    graph.register('all', [column]);
    graph.replaceWildcardEdges(column, [path, other]);
    expect(graph.getDependents(path).sort()).toEqual(['all', 'local']);
    expect(graph.getDependents(other)).toEqual(['all']);
    graph.clearDynamicEdgesForPrefix('groups[');
    graph.unregister('local');
    expect(graph.getExecutionPlan([path])).toEqual([path]);
    expect(graph.getDependents(path)).toEqual(['all']);
    graph.unregister('all');
    expect(graph.getDependents(path)).toEqual([]);

    expect(saved.getExecutionPlan([path])).toEqual([path, 'local']);
    saved.resetDynamic();
    expect(saved.getExecutionPlan([path])).toEqual([path]);
    expect(saved.getDependents(path)).toEqual(['local']);
    expect(saved.getDependents(other)).toEqual([]);
  });

  it('preserves implicit row aliases for lazy functions that inspect their scope', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    registry.register({
      name: 'ROW_NUMBER',
      arity: { kind: ArityKind.Exact, count: 0 },
      mode: FunctionMode.Lazy,
      evaluate: (_, ctx) => {
        const index = ctx.scope['$index'];
        return { ok: true, value: index?.kind === 'value' ? index.value : -1 };
      },
    });
    const engine = new WtEngine({ registry });
    engine.compile({ rows: { collection: { itemSchema: { idx: { rule: 'ROW_NUMBER()' } } } } });
    engine.appendItem('rows');
    expect(engine.explain('rows[0].idx').value).toBe(0);
    engine.destroy();
  });

  it('rebinds a shadowed price and restores rule and visibility bindings on rollback', () => {
    const engine = new WtEngine();
    engine.compile({
      price: { value: 4 },
      rows: {
        collection: {
          itemSchema: {
            total: {
              rule: 'price + $index',
              visibility: { rule: 'price > 0', onHide: HiddenValueBehavior.Preserve },
            },
            copy: {
              rule: 'price',
              visibility: { rule: 'price > $item.index', onHide: HiddenValueBehavior.Preserve },
            },
          },
        },
      },
    });
    engine.appendItem('rows');
    engine.appendItem('rows');
    const patch = {
      type: CommandType.PatchMetadata,
      path: 'rows[1].price',
      payload: { value: -2 },
    } as const;
    const total = 'rows[1].total';
    const copy = 'rows[1].copy';
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(patch);
        expect(engine.explain(total)).toMatchObject({
          dependencies: [patch.path],
          value: -1,
          visible: false,
        });
        expect(engine.isFieldVisible(copy)).toBe(false);
        dispatch({ type: CommandType.SetValue, path: patch.path, payload: 3 });
        expect(engine.isFieldVisible(copy)).toBe(true);
        throw new Error('roll back shadow');
      }),
    ).toThrow('roll back shadow');

    engine.dispatch({ type: CommandType.SetValue, path: 'price', payload: 1 });
    expect(engine.explain(total)).toMatchObject({
      dependencies: ['price'],
      value: 2,
      visible: true,
    });
    expect(engine.explain(copy)).toMatchObject({ value: 1, visible: false });
    engine.dispatch(patch);
    engine.dispatch({ type: CommandType.SetValue, path: 'price', payload: 10 });
    expect(engine.explain(total)).toMatchObject({ value: -1, visible: false });
    expect(engine.explain('rows[0].total').value).toBe(10);
    engine.destroy();
  });
});

describe('relative indexed bindings across sparse structural edits', () => {
  const total = 'orders[0].total';
  const check = 'orders[0].check';
  const lines = { collection: { itemSchema: { price: { value: 0 } } } };

  function createOrder(expression: string) {
    return {
      [total]: {
        rule: expression,
        visibility: { rule: expression + ' > 20', onHide: HiddenValueBehavior.Preserve },
      },
      [check]: {
        value: true,
        validations: [{ rule: expression + ' > 20', message: 'Small order' }],
      },
    };
  }

  function expectFresh(
    engine: WtEngine,
    validation: WtValidation,
    value: number,
    dependency: string,
  ) {
    // Recompile declarations with the committed inputs, without importing derived values.
    const schema = engine.getSchema();
    for (const [path, input] of Object.entries(engine.exportState().values)) {
      const field = schema[path];
      if (field && !field.rule) field.value = input;
    }
    const fresh = new WtEngine();
    const reference = new WtValidation(fresh);
    fresh.compile(schema);
    const expected = { value, dependencies: [dependency], visible: value > 20 };
    expect(fresh.explain(total)).toMatchObject(expected);
    expect(engine.explain(total)).toMatchObject(expected);
    expect(validation.getValidationStatus().errorsByPath).toEqual(
      reference.getValidationStatus().errorsByPath,
    );
    expect(validation.getValidationStatus().ready).toBe(value > 20);
    fresh.destroy();
  }

  it('switches a concrete reference between the root and an implicit local parent, including rollback', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const groups = { collection: { itemSchema: { lines } } };
    const root = 'groups[0].lines[0].price';
    const collection = 'orders[0].groups[0].lines';
    const local = collection + '[0].price';
    engine.compile({
      groups,
      'groups[0].lines': lines,
      [root]: { value: 50 },
      orders: { collection: { itemSchema: { groups } } },
      [collection]: lines,
      [local]: { value: 10 },
      ...createOrder(root + ' + 1'),
    });
    expectFresh(engine, validation, 11, local);
    const remove = { type: CommandType.RemoveItem, path: collection, index: 0 } as const;
    const append = {
      type: CommandType.AppendItem,
      path: collection,
      payload: { price: 12 },
    } as const;
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(remove);
        expect(engine.explain(total)).toMatchObject({
          value: 51,
          visible: true,
          dependencies: [root],
        });
        throw new Error('undo removal');
      }),
    ).toThrow('undo removal');
    expectFresh(engine, validation, 11, local);
    engine.dispatch(remove);
    expectFresh(engine, validation, 51, root);
    engine.dispatch({ type: CommandType.SetValue, path: root, payload: 14 });
    expectFresh(engine, validation, 15, root);
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(append);
        expect(engine.explain(total)).toMatchObject({ value: 13, dependencies: [local] });
        throw new Error('undo append');
      }),
    ).toThrow('undo append');
    expectFresh(engine, validation, 15, root);
    engine.dispatch(append);
    engine.dispatch({ type: CommandType.SetValue, path: root, payload: 90 });
    expectFresh(engine, validation, 13, local);
    engine.dispatch({ type: CommandType.SetValue, path: local, payload: 30 });
    expectFresh(engine, validation, 31, local);
    engine.destroy();
  });

  it('retains independent rule, visibility and validation readers across patch and row rollback', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const collection = 'orders[0].groups[0].lines';
    const first = 'groups[0].lines[0].price';
    const second = 'groups[0].lines[1].price';
    const shown = 'orders[0].shown';
    const visible = (name: string) => ({
      rule: name + ' > 20',
      onHide: HiddenValueBehavior.Preserve,
    });
    const valid = (name: string) => [{ rule: name + ' > 20', message: 'Too low' }];
    engine.compile({
      orders: { collection: { itemSchema: {} } },
      [collection]: lines,
      [first]: { value: 50 },
      [second]: { value: 60 },
      [total]: { rule: first },
      [shown]: { value: true, visibility: visible(second) },
      [check]: { value: true, validations: valid(second) },
    });
    const patch = {
      type: CommandType.PatchMetadata,
      path: total,
      payload: { rule: second },
    } as const;
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(patch);
        dispatch({
          type: CommandType.PatchMetadata,
          path: check,
          payload: { validations: valid(first) },
        });
        expect(engine.explain(total).value).toBe(60);
        throw new Error('rollback patch');
      }),
    ).toThrow('rollback patch');
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({ type: CommandType.RemoveItem, path: 'orders', index: 0 });
        expect(engine.getSchema()[total]).toBeUndefined();
        throw new Error('rollback order');
      }),
    ).toThrow('rollback order');
    engine.appendItem(collection, { price: 10 });
    expect(engine.explain(total).value).toBe(10);
    expect(engine.isFieldVisible(shown)).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(true);
    engine.dispatch(patch);
    expect(engine.explain(total).value).toBe(60);
    engine.appendItem(collection, { price: 12 });
    expect(engine.explain(total).value).toBe(12);
    expect(engine.isFieldVisible(shown)).toBe(false);
    expect(validation.getValidationStatus().ready).toBe(false);
    engine.removeItem(collection, 1);
    expect(engine.explain(total).value).toBe(60);
    expect(engine.isFieldVisible(shown)).toBe(true);
    expect(validation.getValidationStatus().ready).toBe(true);
    engine.destroy();
  });

  it('rejects a rebound wildcard cycle during dispatch and restores the root binding', () => {
    const engine = new WtEngine();
    const root = 'groups[0].lines[0].price';
    const collection = 'orders[0].groups[0].lines';
    const local = collection + '[0].price';
    engine.compile({
      orders: { collection: { itemSchema: { total: { value: 5 } } } },
      [root]: { value: 5 },
      [collection]: { collection: { itemSchema: { price: { rule: 'SUM(orders[*].total)' } } } },
      [total]: { rule: root + ' + 1' },
    });
    const before = engine.exportState();
    const afterAppend = vi.fn();
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({ type: CommandType.AppendItem, path: collection });
        afterAppend();
      }),
    ).toThrow(
      expect.objectContaining({
        code: ErrorCode.CompileCycleDetected,
        message: expect.stringContaining(`${total} -> ${local}`),
      }),
    );
    expect(afterAppend).not.toHaveBeenCalled();
    expect(engine.exportState()).toEqual(before);
    engine.dispatch({ type: CommandType.SetValue, path: root, payload: 10 });
    expect(engine.explain(total)).toMatchObject({ value: 11, dependencies: [root] });
    engine.destroy();
  });

  it('checks a new row formula for cycles even when a different field rebinds', () => {
    const engine = new WtEngine();
    const root = 'groups[0].lines[0].price';
    const collection = 'orders[0].groups[0].lines';
    const line = collection + '[0].line';
    engine.compile({
      extra: { value: 5 },
      [root]: { value: 50 },
      [collection]: {
        collection: { itemSchema: { price: { value: 1 }, line: { rule: 'extra' } } },
      },
      [total]: { rule: root + ' + 1' },
    });
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'extra', payload: { rule: line } });
    const before = engine.exportState();
    expect(() => engine.appendItem(collection)).toThrow(
      expect.objectContaining({
        code: ErrorCode.CompileCycleDetected,
        message: expect.stringContaining(`${line} -> extra`),
      }),
    );
    expect(engine.exportState()).toEqual(before);
    expect(engine.explain(total)).toMatchObject({ value: 51, dependencies: [root] });
    engine.destroy();
  });

  it('rolls back a removal that would make the root fallback cyclic', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const root = 'groups[0].lines[0].price';
    const collection = 'orders[0].groups[0].lines';
    const local = collection + '[0].price';
    engine.compile({
      'groups[0].lines': lines,
      [root]: { rule: total + ' * 2' },
      [collection]: lines,
      [local]: { value: 10 },
      ...createOrder(root + ' + 1'),
    });
    const before = engine.exportState();
    expect(() => engine.removeItem(collection, 0)).toThrow(ErrorCode.CompileCycleDetected);
    expect(engine.exportState()).toEqual(before);
    expectFresh(engine, validation, 11, local);
    engine.dispatch({ type: CommandType.SetValue, path: local, payload: 25 });
    expectFresh(engine, validation, 26, local);
    engine.destroy();
  });

  it('rebinds wildcard rules when patching an existing leaf creates its collection', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const root = 'lines[0].price';
    const local = 'orders[0].lines[0].price';
    const binding = 'orders[0].lines[*].price';
    engine.compile({
      lines,
      [root]: { value: 50 },
      orders: { collection: { itemSchema: { lines } } },
      [local]: { value: 10 },
      ...createOrder('SUM(lines[*].price)'),
    });
    expectFresh(engine, validation, 50, 'lines[*].price');
    const patch = { type: CommandType.PatchMetadata, path: local, payload: { value: 12 } } as const;
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(patch);
        expect(engine.explain(total)).toMatchObject({
          value: 12,
          visible: false,
          dependencies: [binding],
        });
        throw new Error('undo declaration');
      }),
    ).toThrow('undo declaration');
    expectFresh(engine, validation, 50, 'lines[*].price');
    engine.dispatch(patch);
    expectFresh(engine, validation, 12, binding);
    engine.dispatch({ type: CommandType.SetValue, path: root, payload: 52 });
    expectFresh(engine, validation, 12, binding);
    engine.dispatch({ type: CommandType.SetValue, path: local, payload: 26 });
    expectFresh(engine, validation, 26, binding);
    engine.destroy();
  });
});
describe('incremental declaration rebinding', () => {
  const declare = (path: string, value: number) =>
    ({
      type: CommandType.PatchMetadata,
      path,
      payload: { value },
    }) as const;

  it('follows an unresolved name through a new root and a shadowing implicit sibling', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const total = 'items[7].total';
    const check = 'items[7].check';
    const local = 'items[7].price';
    engine.compile(
      {
        [total]: {
          rule: 'price',
          visibility: { rule: 'price > 0', onHide: HiddenValueBehavior.Preserve },
        },
        [check]: { value: true, validations: [{ rule: 'price > 0', message: 'Price' }] },
      },
      { allowUnresolvedDependencies: true, positionBindings: true },
    );
    expect(engine.explain(total).dependencies).toEqual([local, 'items']);
    engine.dispatch(declare('price', 3));
    expect(engine.explain(total)).toMatchObject({
      dependencies: ['price'],
      value: 3,
      visible: true,
    });
    expect(validation.validateField(check).valid).toBe(true);
    engine.withPreview([declare(local, -2)], (view) => {
      expect(view.explain(total)).toMatchObject({
        dependencies: [local],
        value: -2,
        visible: false,
      });
    });
    expect(engine.explain(total).dependencies).toEqual(['price']);
    engine.dispatch(declare(local, -1));
    expect(engine.explain(total)).toMatchObject({
      dependencies: [local],
      value: -1,
      visible: false,
    });
    expect(validation.validateField(check).valid).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: local, payload: 1 });
    expect(validation.validateField(check).valid).toBe(true);
    validation.destroy();
    engine.destroy();
  });

  it('rebinds value aliases when root and sibling declarations create real fields', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const input = { value: 1, validations: [{ rule: 'value > 0', message: 'Value' }] };
    const child = 'items[4].check';
    engine.compile({ check: input, [child]: input });
    const validity = () => ['check', child].map((path) => validation.validateField(path).valid);
    expect(validity()).toEqual([true, true]);
    engine.dispatch(declare(FieldMetadataKey.Value, -1));
    expect(validity()).toEqual([false, false]);
    engine.dispatch(declare('items[4].value', 2));
    expect(validity()).toEqual([false, true]);
    engine.dispatch({ type: CommandType.SetValue, path: FieldMetadataKey.Value, payload: 3 });
    expect(validity()).toEqual([true, true]);
    validation.destroy();
    engine.destroy();
  });
});
