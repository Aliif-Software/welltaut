import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { HiddenValueBehavior, PrecisionMode, type WtSchema } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import type { DependencyGraph } from '../src/graph/dependency-graph';
import { WtValidation } from '../src/validation/wt-validation';

interface EngineGraphProbe {
  readonly dependencyGraph: DependencyGraph;
}

function getDependencyGraph(engine: WtEngine): DependencyGraph {
  return (engine as unknown as EngineGraphProbe).dependencyGraph;
}

describe('nested collections', () => {
  it.each([false, true])(
    'preserves wildcard columns in sparse, mixed and relative scopes with a supplied registry %s',
    (supplied) => {
      const engine = new WtEngine(supplied ? { registry: FunctionRegistry.createWithBuiltins() } : {});
      engine.compile({
        groups: {
          collection: {
            itemSchema: {
              items: { collection: { itemSchema: { amount: {}, extra: { value: 1 } } } },
              relative: { rule: 'SUM(items[*].amount)' },
            },
          },
        },
        all: { rule: 'groups[*].items[*].amount' },
        mixed: { rule: 'SUM(groups[*].items[*].amount) + SUM(groups[*].items[*].extra)' },
        partial: { rule: 'groups[*].items[2].amount' },
        repeated: { rule: 'SUM(groups[*].items[*].amount) + COUNT(groups[*].items[*].amount)' },
      });
      engine.importState({
        version: 1,
        values: {
          'groups[3].items[10].amount': 10,
          'groups[3].items[2].amount': 2,
          'groups[8].items[2].amount': 30,
        },
        errors: {},
        rowKeys: {
          groups: [
            { key: 'g', index: 3 },
            { key: 'h', index: 8 },
          ],
          'groups[3].items': [
            { key: 'a', index: 2 },
            { key: 'b', index: 10 },
          ],
          'groups[8].items': [
            { key: 'c', index: 2 },
            { key: 'd', index: 4 },
          ],
        },
      });
      const expected = {
        all: [2, 10, 30],
        partial: [2, 30],
        mixed: 46,
        repeated: 45,
        'groups[3].relative': 12,
        'groups[8].relative': 30,
      };
      expect(engine.exportState().values).toMatchObject(expected);
      engine.moveItemByKey('groups', 'h', 0);
      expect(engine.exportState().values).toMatchObject(expected);
      const edit = {
        type: CommandType.SetValue,
        path: 'groups[8].items[4].amount',
        payload: 7,
      } as const;
      engine.withPreview([edit], (view) => {
        expect(view.explain('all').value).toEqual([2, 10, 30, 7]);
        expect(view.explain('partial').value).toEqual([2, 30]);
        expect(view.explain('mixed').value).toBe(53);
      });
      expect(engine.exportState().values).toMatchObject(expected);
      engine.dispatch(edit);
      expect(engine.exportState().values).toMatchObject({
        all: [2, 10, 30, 7],
        partial: [2, 30],
        mixed: 53,
        repeated: 53,
      });
      engine.destroy();
    },
  );

  it('rejects a cycle through a relative aggregate and a concrete nested price before append', () => {
    const itemSchema = {
      items: { collection: { itemSchema: { price: { value: 1 } } } },
      total: { rule: 'SUM(items[*].price)' },
    };
    const schema = {
      groups: { collection: { itemSchema } },
      'groups[0].items[0].price': { rule: 'groups[0].total + 1' },
    };
    const engine = new WtEngine();
    expect(() => engine.compile(schema)).toThrow(expect.objectContaining({ code: ErrorCode.CompileCycleDetected }));
    engine.compile({ ...schema, 'groups[0].total': { value: 2 } });
    engine.destroy();
  });

  it.each([PrecisionMode.Standard, PrecisionMode.Decimal])(
    'counts rows separately from non-null values in %s mode',
    (precision) => {
      const engine = new WtEngine();
      const count = (n: number) => (precision === PrecisionMode.Decimal ? String(n) : n);
      engine.compile({
        items: { collection: { itemSchema: { price: { value: null } } } },
        extra: { value: ['literal'] },
        rows: { rule: 'COUNT(items[*])', precision },
        priced: { rule: 'COUNT(items[*].price)', precision },
        scalar: { rule: 'COUNT(null, 1)', precision },
        both: { rule: 'COUNT(items[*], extra[0])', precision },
      });
      engine.appendItem('items', { price: 0 });
      engine.appendItem('items');
      expect(engine.exportState().values).toMatchObject({
        rows: count(2),
        priced: count(1),
        scalar: count(1),
        both: count(3),
      });
      engine.removeItem('items', 0);
      expect(engine.exportState().values).toMatchObject({ rows: count(1), priced: count(0) });
      engine.destroy();
    },
  );

  it('uses row keys for empty templates, validation, visibility and checkpoint replay', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const rule = 'COUNT(items[*]) > 0';
    engine.compile({
      items: { collection: { itemSchema: {} } },
      keys: { rule: 'items[*]' },
      checked: { value: true, validations: [{ rule, message: 'No rows' }] },
      shown: { visibility: { rule, onHide: HiddenValueBehavior.Preserve } },
    });
    const history = new EngineHistory(engine);
    history.attach();
    const check = (keys: string[]) => {
      expect(engine.exportState().values.keys).toEqual(keys);
      expect(validation.getValidationStatus().ready).toBe(keys.length > 0);
      expect(engine.isFieldVisible('shown')).toBe(keys.length > 0);
    };
    check([]);
    engine.appendItem('items');
    const saved = engine.exportState();
    const keys = engine.getCollectionRows('items').map((row) => row.key);
    expect(keys).toHaveLength(1);
    check(keys);
    engine.removeItem('items', 0);
    check([]);
    expect(history.undo()).toBe(true);
    check(keys);
    expect(history.redo()).toBe(true);
    check([]);
    engine.importState(saved);
    check(keys);
    history.detach();
    engine.destroy();
  });

  it('refreshes a validation-only row count on empty row commits and isolates previews', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      rows: { collection: { itemSchema: {} } },
      checked: { value: true, validations: [{ rule: 'COUNT(rows[*]) > 0', message: 'Empty' }] },
    });
    const ready = () => validation.getValidationStatus().ready;
    expect(ready()).toBe(false);
    engine.preview([{ type: CommandType.AppendItem, path: 'rows' }]);
    expect(ready()).toBe(false);
    expect(engine.getCollectionRows('rows')).toHaveLength(0);
    engine.appendItem('rows');
    expect(ready()).toBe(true);
    engine.removeItem('rows', 0);
    expect(ready()).toBe(false);
    engine.destroy();
  });

  it('keeps scoped and nested row wildcards in sparse index order', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { price: {} } } },
            size: { rule: 'COUNT(items[*])' },
          },
        },
      },
      keys: { rule: 'groups[*].items[*]' },
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[1].items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].items[3].price',
      payload: { value: 4 },
    });
    const keys = [engine.getCollectionRowKey('groups[0].items', 3), engine.getCollectionRowKey('groups[1].items', 0)];
    expect(engine.exportState().values).toMatchObject({
      keys,
      'groups[0].size': 1,
      'groups[1].size': 1,
    });
    engine.removeItem('groups', 0);
    expect(engine.exportState().values.keys).toEqual(keys.slice(1));
    engine.destroy();
  });

  it('updates scoped and global row counts when a patch adds an ad hoc nested field', () => {
    const evaluated: string[] = [];
    const engine = new WtEngine({ onTrace: (trace) => evaluated.push(...trace.evaluatedPaths) });
    const items = { collection: { itemSchema: { qty: { value: 0 } } } };
    engine.compile({
      groups: { collection: { itemSchema: { items } } },
      firstGroupCount: { rule: 'COUNT(groups[0].items[*])' },
      secondGroupCount: { rule: 'COUNT(groups[1].items[*])' },
      rowCount: { rule: 'COUNT(groups[*].items[*])' },
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    expect(engine.exportState().values).toMatchObject({ firstGroupCount: 0, rowCount: 0 });
    evaluated.length = 0;
    const change = engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].items[0].note',
      payload: { value: 'New' },
    });
    expect(change.changes).toMatchObject({ firstGroupCount: 1, rowCount: 1 });
    expect(evaluated.sort()).toEqual(['firstGroupCount', 'rowCount']);
    expect(engine.exportState().values).toMatchObject({
      firstGroupCount: 1,
      secondGroupCount: 0,
      rowCount: 1,
    });
    engine.destroy();
  });

  it('updates partially scoped counts on nested append and ancestor removal', () => {
    const engine = new WtEngine();
    const items = { collection: { itemSchema: {} } };
    const groups = { collection: { itemSchema: { items } } };
    engine.compile({
      regions: { collection: { itemSchema: { groups } } },
      groupSize: { rule: 'COUNT(regions[0].groups[0].items[*])' },
      regionSize: { rule: 'COUNT(regions[0].groups[*].items[*])' },
    });
    engine.appendItem('regions');
    engine.appendItem('regions[0].groups');
    engine.appendItem('regions[0].groups[0].items');
    expect(engine.exportState().values).toMatchObject({ groupSize: 1, regionSize: 1 });
    engine.removeItem('regions', 0);
    expect(engine.exportState().values).toMatchObject({ groupSize: 0, regionSize: 0 });
    engine.destroy();
  });

  it.each([
    ['$index', 0],
    ['$item.index', 0],
    ['$parent.index', 1],
    ['$parent2.index', 2],
  ] as const)('rejects out-of-scope %s in schemas and metadata patches', (binding, depth) => {
    const engine = new WtEngine();
    const rule = `${binding} > 0`;
    for (const payload of [
      { rule },
      { visibility: { rule, onHide: HiddenValueBehavior.Preserve } },
      { validations: [{ rule, message: 'Index' }] },
    ]) {
      let schema: WtSchema = { x: payload };
      for (let i = 0; i < depth; i += 1) schema = { rows: { collection: { itemSchema: schema } } };
      expect(() => engine.compile(schema)).toThrow(ErrorCode.CompileUndefinedIdentifier);
      expect(() => engine.compile(schema, { allowUnresolvedDependencies: true })).toThrow(
        ErrorCode.CompileUndefinedIdentifier,
      );
      const path = 'rows[0].'.repeat(depth) + 'x';
      engine.compile({ [path]: { value: 1 } });
      expect(() => engine.dispatch({ type: CommandType.PatchMetadata, path, payload })).toThrow(
        ErrorCode.CompileUndefinedIdentifier,
      );
      expect(engine.exportState().values[path]).toBe(1);
    }
    engine.destroy();
  });

  it('resolves row indices at their minimum depths and parent field reads at the root', () => {
    const engine = new WtEngine();
    const third = { x: { rule: '$parent2.index + 3' } };
    const second = {
      x: { rule: '$parent.index + 2' },
      rows: { collection: { itemSchema: third } },
    };
    const first = {
      x: { rule: '$index + $item.index + $parent.base' },
      rows: { collection: { itemSchema: second } },
    };
    engine.compile({ base: { value: 1 }, rows: { collection: { itemSchema: first } } });
    engine.appendItem('rows');
    engine.appendItem('rows[0].rows');
    engine.appendItem('rows[0].rows[0].rows');
    expect(engine.exportState().values).toMatchObject({
      'rows[0].x': 1,
      'rows[0].rows[0].x': 2,
      'rows[0].rows[0].rows[0].x': 3,
    });
    engine.destroy();
  });

  it.each(['$parent0.index', '$parent1.index', '$parent0.price', '$parent1.price', '$parent01.price'])(
    'rejects %s during compilation and runtime patching',
    (rule) => {
      const engine = new WtEngine();
      const price = { value: 1 };
      expect(() => engine.compile({ rows: { collection: { itemSchema: { price, bad: { rule } } } } })).toThrow(
        ErrorCode.CompileUndefinedIdentifier,
      );
      engine.compile({ rows: { collection: { itemSchema: { price } } } });
      engine.appendItem('rows');
      for (const payload of [
        { rule },
        { visibility: { rule, onHide: HiddenValueBehavior.Preserve } },
        { validations: [{ rule, message: 'Invalid alias' }] },
      ]) {
        expect(() => engine.dispatch({ type: CommandType.PatchMetadata, path: 'rows[0].price', payload })).toThrow(
          ErrorCode.CompileUndefinedIdentifier,
        );
      }
      expect(engine.exportState().values['rows[0].price']).toBe(1);
      engine.destroy();
    },
  );

  it.each(['$parent.base', '$parent2.base'])(
    'rejects root-level %s during compile and metadata patching while keeping depth >= 1 valid',
    (dep) => {
      const engine = new WtEngine();
      const rule = `${dep} > 0`;
      for (const payload of [
        { rule },
        { visibility: { rule, onHide: HiddenValueBehavior.Preserve } },
        { validations: [{ rule, message: 'Parent required' }] },
      ]) {
        const rootSchema: WtSchema = { base: { value: 1 }, bad: payload };
        expect(() => engine.compile(rootSchema)).toThrow(ErrorCode.CompileUndefinedIdentifier);
        expect(() => engine.compile(rootSchema, { allowUnresolvedDependencies: true })).toThrow(
          ErrorCode.CompileUndefinedIdentifier,
        );
        engine.compile({ base: { value: 1 }, target: { value: 1 } });
        expect(() =>
          engine.dispatch({
            type: CommandType.PatchMetadata,
            path: 'target',
            payload,
            origin: CommandOrigin.User,
          }),
        ).toThrow(ErrorCode.CompileUndefinedIdentifier);
      }

      engine.compile({
        base: { value: 3 },
        rows: { collection: { itemSchema: { fromRoot: { rule: '$parent.base * 2' } } } },
      });
      engine.appendItem('rows');
      expect(engine.exportState().values['rows[0].fromRoot']).toBe(6);
      engine.destroy();
    },
  );

  it.each(['items', 'meta'])('materializes siblings before patching the %s container', (name) => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            rate: { value: 3 },
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 4 },
                  total: { rule: 'qty * $parent.rate' },
                },
              },
            },
            meta: { group: true },
          },
        },
      },
    });
    const history = new EngineHistory(engine);
    history.attach();
    const path = `groups[0].${name}`;
    for (const payload of [{ value: 1 }, { rule: '2 + 2' }]) {
      expect(() => engine.dispatch({ type: CommandType.PatchMetadata, path, payload })).toThrow(
        expect.objectContaining({ code: ErrorCode.InvalidCommand }),
      );
      expect(engine.getCollectionRows('groups')).toEqual([]);
    }
    const patch = {
      type: CommandType.PatchMetadata,
      path,
      payload: { visibility: { rule: 'rate > 0', onHide: HiddenValueBehavior.Preserve } },
    } as const;
    engine.dispatch(patch);
    expect(engine.exportState().values['groups[0].rate']).toBe(3);
    expect(engine.getVisibilityError(path)).toBeUndefined();
    expect(engine.isFieldVisible(path)).toBe(true);
    engine.appendItem('groups[0].items');
    expect(engine.exportState().values['groups[0].items[0].total']).toBe(12);
    expect(history.undo()).toBe(true);
    expect(history.undo()).toBe(true);
    expect(engine.getCollectionRows('groups')).toEqual([]);
    expect(engine.getSchema()['groups[0].rate']).toBeUndefined();
    expect(engine.exportState().values).toEqual({});

    engine.appendItem('groups', { rate: 0 });
    const rows = engine.getCollectionRows('groups');
    engine.dispatch(patch);
    expect(engine.getCollectionRows('groups')).toEqual(rows);
    expect(engine.exportState().values['groups[0].rate']).toBe(0);
    expect(engine.isFieldVisible(path)).toBe(false);
    history.detach();
    engine.destroy();
  });

  it('keeps unmaterialized collection and group declarations when patching their metadata', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { name: { value: 'New' } } } },
            info: { group: true },
          },
        },
      },
    });
    const items = 'groups[0].items';
    const group = 'groups[0].info';
    for (const path of [items, group]) {
      for (const payload of [{ value: 1 }, { rule: '2 + 2' }]) {
        expect(() => engine.dispatch({ type: CommandType.PatchMetadata, path, payload })).toThrow(
          expect.objectContaining({ code: ErrorCode.InvalidCommand }),
        );
      }
      expect(engine.getCollectionRows('groups')).toEqual(path === items ? [] : [expect.objectContaining({ index: 0 })]);
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path,
        payload: { visibility: { rule: 'true', onHide: HiddenValueBehavior.Preserve } },
      });
    }
    expect(engine.getSchema()[group]?.group).toBe(true);
    engine.appendItem(items);
    expect(engine.exportState().values['groups[0].items[0].name']).toBe('New');
    engine.destroy();
  });

  it('recomputes aggregates after nested item mutations', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            label: { value: '' },
            items: {
              collection: {
                itemSchema: {
                  amount: { value: 0 },
                },
              },
            },
          },
        },
      },
      groupTotal: { rule: 'SUM(groups[*].items[*].amount)' },
      grandTotal: { rule: 'groupTotal * 2' },
    });

    engine.appendItem('groups', { label: 'A' });
    engine.appendItem('groups[0].items', { amount: 10 });
    expect(engine.getBlackboard().get('groupTotal')).toMatchObject({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('grandTotal')).toMatchObject({ kind: 'value', value: 20 });

    engine.appendItem('groups[0].items', { amount: 20 });
    expect(engine.getBlackboard().get('groupTotal')).toMatchObject({ kind: 'value', value: 30 });

    const graph = getDependencyGraph(engine);
    expect(graph.getDependencies('groupTotal')).toContain('groups[*].items[*].amount');

    engine.removeItem('groups[0].items', 0);
    expect(engine.getBlackboard().get('groupTotal')).toMatchObject({ kind: 'value', value: 20 });

    engine.destroy();
  });

  it('recomputes child rules that read $parent fields', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            label: { value: 'A' },
            items: {
              collection: {
                itemSchema: {
                  amount: { value: 0 },
                  parentLabel: { rule: '$parent.label' },
                },
              },
            },
          },
        },
      },
    });

    engine.appendItem('groups');
    engine.appendItem('groups[0].items', { amount: 1 });
    expect(engine.getBlackboard().get('groups[0].items[0].parentLabel')).toMatchObject({
      kind: 'value',
      value: 'A',
    });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'groups[0].label',
      payload: 'B',
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('groups[0].items[0].parentLabel')).toMatchObject({
      kind: 'value',
      value: 'B',
    });

    engine.destroy();
  });
});
