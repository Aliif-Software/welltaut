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
      const engine = new WtEngine(
        supplied ? { registry: FunctionRegistry.createWithBuiltins() } : {},
      );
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
    expect(() => engine.compile(schema)).toThrow(
      expect.objectContaining({ code: ErrorCode.CompileCycleDetected }),
    );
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
    const keys = [
      engine.getCollectionRowKey('groups[0].items', 3),
      engine.getCollectionRowKey('groups[1].items', 0),
    ];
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

  it.each([
    '$parent0.index',
    '$parent1.index',
    '$parent0.price',
    '$parent1.price',
    '$parent01.price',
  ])('rejects %s during compilation and runtime patching', (rule) => {
    const engine = new WtEngine();
    const price = { value: 1 };
    expect(() =>
      engine.compile({ rows: { collection: { itemSchema: { price, bad: { rule } } } } }),
    ).toThrow(ErrorCode.CompileUndefinedIdentifier);
    engine.compile({ rows: { collection: { itemSchema: { price } } } });
    engine.appendItem('rows');
    for (const payload of [
      { rule },
      { visibility: { rule, onHide: HiddenValueBehavior.Preserve } },
      { validations: [{ rule, message: 'Invalid alias' }] },
    ]) {
      expect(() =>
        engine.dispatch({ type: CommandType.PatchMetadata, path: 'rows[0].price', payload }),
      ).toThrow(ErrorCode.CompileUndefinedIdentifier);
    }
    expect(engine.exportState().values['rows[0].price']).toBe(1);
    engine.destroy();
  });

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
      expect(engine.getCollectionRows('groups')).toEqual(
        path === items ? [] : [expect.objectContaining({ index: 0 })],
      );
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

  it('wires $parent2 dependencies across three collection levels', () => {
    const engine = new WtEngine();
    engine.compile({
      regions: {
        collection: {
          itemSchema: {
            label: { value: 'R' },
            groups: {
              collection: {
                itemSchema: {
                  items: {
                    collection: {
                      itemSchema: {
                        amount: { value: 0 },
                        regionLabel: { rule: '$parent2.label' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    engine.appendItem('regions');
    engine.appendItem('regions[0].groups');
    engine.appendItem('regions[0].groups[0].items', { amount: 1 });
    expect(engine.getBlackboard().get('regions[0].groups[0].items[0].regionLabel')).toMatchObject({
      kind: 'value',
      value: 'R',
    });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'regions[0].label',
      payload: 'S',
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('regions[0].groups[0].items[0].regionLabel')).toMatchObject({
      kind: 'value',
      value: 'S',
    });

    engine.destroy();
  });

  it('wires nested object dependencies inside collection items', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            'meta.sku': { value: 'A' },
            display: { rule: 'meta.sku' },
          },
        },
      },
    });
    engine.appendItem('items', { 'meta.sku': 'B' });
    expect(engine.getBlackboard().get('items[0].display')).toMatchObject({
      kind: 'value',
      value: 'B',
    });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].meta.sku',
      payload: 'C',
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].display')).toMatchObject({
      kind: 'value',
      value: 'C',
    });

    engine.destroy();
  });

  it('preserves wildcard edges for sibling groups', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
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
    });

    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[0].items', { amount: 10 });
    engine.appendItem('groups[1].items', { amount: 20 });

    const graph = getDependencyGraph(engine);
    const edges: string[] = graph.getDependencies('groupTotal');
    expect(edges).toContain('groups[0].items[0].amount');
    expect(edges).toContain('groups[1].items[0].amount');

    engine.removeItem('groups[0].items', 0);
    const after: string[] = graph.getDependencies('groupTotal');
    expect(after).not.toContain('groups[0].items[0].amount');
    expect(after).toContain('groups[1].items[0].amount');

    engine.destroy();
  });

  it('recomputes every row when a root scalar changes', () => {
    const engine = new WtEngine();
    engine.compile({
      goldSpotPrice: { value: 10 },
      items: {
        collection: {
          itemSchema: {
            grams: { value: 0 },
            value: { rule: 'grams * goldSpotPrice' },
          },
        },
      },
      total: { rule: 'SUM(items[*].value)' },
    });

    engine.appendItem('items', { grams: 2 });
    engine.appendItem('items', { grams: 3 });
    expect(engine.getBlackboard().get('items[0].value')).toMatchObject({ value: 20 });
    expect(engine.getBlackboard().get('items[1].value')).toMatchObject({ value: 30 });
    expect(engine.getBlackboard().get('total')).toMatchObject({ value: 50 });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'goldSpotPrice',
      payload: 20,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].value')).toMatchObject({ value: 40 });
    expect(engine.getBlackboard().get('items[1].value')).toMatchObject({ value: 60 });
    expect(engine.getBlackboard().get('total')).toMatchObject({ value: 100 });

    engine.destroy();
  });

  it('updates row visibility and omitted totals when a root scalar changes', () => {
    const engine = new WtEngine();
    engine.compile({
      madhhab: { value: 'shafi' },
      items: {
        collection: {
          itemSchema: {
            amount: {
              value: 10,
              visibility: {
                rule: "madhhab == 'hanafi'",
                onHide: HiddenValueBehavior.Omit,
              },
            },
          },
        },
      },
      total: { rule: 'SUM(items[*].amount)' },
    });

    engine.appendItem('items');
    expect(engine.isFieldVisible('items[0].amount')).toBe(false);
    expect(engine.getBlackboard().get('total')).toMatchObject({ value: 0 });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'madhhab',
      payload: 'hanafi',
      origin: CommandOrigin.User,
    });
    expect(engine.isFieldVisible('items[0].amount')).toBe(true);
    expect(engine.getBlackboard().get('total')).toMatchObject({ value: 10 });

    engine.destroy();
  });

  it('keeps a local sibling field shadowing a root field of the same name', () => {
    const engine = new WtEngine();
    engine.compile({
      rate: { value: 10 },
      items: {
        collection: {
          itemSchema: {
            rate: { value: 2 },
            value: { rule: 'rate * 3' },
          },
        },
      },
    });

    engine.appendItem('items');
    expect(engine.getBlackboard().get('items[0].value')).toMatchObject({ value: 6 });

    engine.destroy();
  });

  it('preserves stable rowKey invariants across sparse deletion, nested recalculation, and export/import', () => {
    const engine = new WtEngine();
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            factor: { value: 1 },
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                  total: { rule: 'qty * $parent.factor' },
                },
              },
            },
          },
        },
      },
      grandTotal: { rule: 'SUM(groups[*].items[*].total)' },
    };

    engine.compile(schema, { schemaVersion: '1.0' });
    engine.appendItem('groups', { factor: 2 });
    engine.appendItem('groups', { factor: 3 });

    const groupRows = engine.getCollectionRows('groups');
    expect(groupRows).toHaveLength(2);
    const group0Key = groupRows[0]?.key ?? '';
    const group1Key = groupRows[1]?.key ?? '';

    engine.appendItem('groups[0].items', { qty: 4 });
    engine.appendItem('groups[0].items', { qty: 5 });
    engine.appendItem('groups[0].items', { qty: 6 });
    engine.appendItem('groups[1].items', { qty: 10 });

    const g0Before = engine.getCollectionRows('groups[0].items');
    expect(g0Before).toHaveLength(3);
    const firstItemKey = g0Before[0]?.key ?? '';
    const middleItemKey = g0Before[1]?.key ?? '';
    const lastItemKey = g0Before[2]?.key ?? '';

    // Sparse deletion of middle child row by stable rowKey
    engine.removeItemByKey('groups[0].items', middleItemKey);
    expect(engine.getCollectionRows('groups[0].items')).toEqual([
      { key: firstItemKey, index: 0 },
      { key: lastItemKey, index: 2 },
    ]);
    expect(engine.resolveCollectionPath('groups[0].items', middleItemKey, 'qty')).toBe('');
    expect(engine.resolveCollectionPath('groups[0].items', lastItemKey, 'qty')).toBe(
      'groups[0].items[2].qty',
    );
    // (4 + 6) * 2 + 10 * 3 = 50
    expect(engine.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 50 });

    // Parent update recomputes surviving sparse child rows only
    engine.dispatch({
      type: CommandType.SetValue,
      path: engine.resolveCollectionPath('groups', group0Key, 'factor'),
      payload: 4,
      origin: CommandOrigin.User,
    });
    // (4 + 6) * 4 + 10 * 3 = 70
    expect(engine.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 70 });

    // Round-trip through exportState() / importState() into a fresh engine preserves exact rowKeys
    const snapshot = engine.exportState();
    const rehydrated = new WtEngine();
    rehydrated.compile(schema, { schemaVersion: '1.0' });
    rehydrated.importState(snapshot);

    expect(rehydrated.getCollectionRows('groups')).toEqual([
      { key: group0Key, index: 0 },
      { key: group1Key, index: 1 },
    ]);
    expect(rehydrated.getCollectionRows('groups[0].items')).toEqual([
      { key: firstItemKey, index: 0 },
      { key: lastItemKey, index: 2 },
    ]);
    expect(rehydrated.resolveCollectionPath('groups[0].items', lastItemKey, 'total')).toBe(
      'groups[0].items[2].total',
    );
    expect(rehydrated.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 70 });

    // Appending after rehydration mints a strictly fresh key without colliding with restored keys
    rehydrated.appendItem('groups[0].items', { qty: 1 });
    const g0After = rehydrated.getCollectionRows('groups[0].items');
    expect(g0After).toHaveLength(3);
    const newestKey = g0After[2]?.key ?? '';
    expect(newestKey).not.toBe(firstItemKey);
    expect(newestKey).not.toBe(middleItemKey);
    expect(newestKey).not.toBe(lastItemKey);
    expect(g0After[2]?.index).toBe(3);

    rehydrated.destroy();
    engine.destroy();
  });

  it('evaluates and incrementally updates partially concrete wildcards like SUM(groups[0].items[*].total)', () => {
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            label: { value: '' },
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                  price: { value: 0 },
                  total: { rule: 'qty * price' },
                },
              },
            },
          },
        },
      },
      firstGroupTotal: { rule: 'SUM(groups[0].items[*].total)' },
      allGroupsTotal: { rule: 'SUM(groups[*].items[*].total)' },
    };

    const engine = new WtEngine();
    engine.compile(schema, { schemaVersion: '1.0' });
    expect(engine.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 0 });

    engine.appendItem('groups', { label: 'G0' });
    engine.appendItem('groups', { label: 'G1' });

    engine.appendItem('groups[0].items', { qty: 2, price: 10 });
    engine.appendItem('groups[0].items', { qty: 3, price: 20 });
    engine.appendItem('groups[1].items', { qty: 5, price: 100 });

    expect(engine.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 80 });
    expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 580 });

    // Editing a group 0 item updates both sums
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'groups[0].items[0].price',
      payload: 25,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 110 });
    expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 610 });

    // Editing a group 1 item updates allGroupsTotal without changing firstGroupTotal
    const g1Edit = engine.dispatch({
      type: CommandType.SetValue,
      path: 'groups[1].items[0].price',
      payload: 40,
      origin: CommandOrigin.User,
    });
    expect(g1Edit.changes['firstGroupTotal']).toBeUndefined();
    expect(engine.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 110 });
    expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 310 });

    // Removing an item from group 0 recomputes firstGroupTotal accurately
    engine.removeItem('groups[0].items', 1);
    expect(engine.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 50 });
    expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 250 });

    // Round-trip via exportState() / importState() keeps partially concrete wildcard totals intact
    const snapshot = engine.exportState();
    const rehydrated = new WtEngine();
    rehydrated.compile(schema, { schemaVersion: '1.0' });
    rehydrated.importState(snapshot);
    expect(rehydrated.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 50 });
    expect(rehydrated.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 250 });

    rehydrated.destroy();
    engine.destroy();
  });

  it('recursively removes nested descendants on parent removal, rolls back cleanly, and round-trips state', () => {
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            label: { value: '' },
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                  price: { value: 0 },
                  total: { rule: 'qty * price' },
                },
              },
            },
          },
        },
      },
      firstGroupTotal: { rule: 'SUM(groups[0].items[*].total)' },
      allGroupsTotal: { rule: 'SUM(groups[*].items[*].total)' },
    };

    const engine = new WtEngine();
    engine.compile(schema, { schemaVersion: '1.0' });
    engine.appendItem('groups', { label: 'G0' });
    engine.appendItem('groups', { label: 'G1' });
    engine.appendItem('groups[0].items', { qty: 2, price: 15 });
    engine.appendItem('groups[0].items', { qty: 1, price: 20 });
    engine.appendItem('groups[1].items', { qty: 4, price: 25 });

    const preRollbackNestedRows = engine.getCollectionRows('groups[0].items');
    expect(preRollbackNestedRows).toHaveLength(2);

    // Atomic rollback restores parent row, nested descendants, nested row keys, and totals
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'groups',
          index: 0,
          origin: CommandOrigin.User,
        });
        throw new Error('force rollback');
      }),
    ).toThrow('force rollback');

    expect(engine.getCollectionRows('groups')).toHaveLength(2);
    expect(engine.getCollectionRows('groups[0].items')).toEqual(preRollbackNestedRows);
    expect(engine.getSchema()['groups[0].items[0].total']).toBeDefined();
    expect(engine.getSchema()['groups[0].items[1].price']).toBeDefined();
    expect(engine.getBlackboard().get('groups[0].items[0].total')).toEqual({
      kind: 'value',
      value: 30,
    });
    expect(engine.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 50 });
    expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 150 });

    // Forward parent removal clears parent and all nested descendant paths/rows
    const removeCs = engine.removeItem('groups', 0);
    expect(removeCs.deletedPaths).toContain('groups[0].label');
    expect(removeCs.deletedPaths).toContain('groups[0].items[0].qty');
    expect(removeCs.deletedPaths).toContain('groups[0].items[0].total');
    expect(removeCs.deletedPaths).toContain('groups[0].items[1].total');

    const schemaAfterRemove = engine.getSchema();
    expect(Object.keys(schemaAfterRemove).some((p) => p.startsWith('groups[0].'))).toBe(false);
    expect(engine.getCollectionRows('groups[0].items')).toEqual([]);
    expect(engine.getBlackboard().get('groups[0].items[0].total')).toBeUndefined();
    expect(engine.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 0 });
    expect(engine.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 100 });

    // Round-trip via exportState() / importState() has no orphaned descendants
    const exported = engine.exportState();
    expect(Object.keys(exported.values).some((p) => p.startsWith('groups[0].'))).toBe(false);
    expect(exported.rowKeys?.['groups[0].items']).toBeUndefined();

    const rehydrated = new WtEngine();
    rehydrated.compile(schema, { schemaVersion: '1.0' });
    rehydrated.importState(exported);
    expect(Object.keys(rehydrated.getSchema()).some((p) => p.startsWith('groups[0].'))).toBe(false);
    expect(rehydrated.getCollectionRows('groups[0].items')).toEqual([]);
    expect(rehydrated.getCollectionRows('groups[1].items')).toHaveLength(1);
    expect(rehydrated.getBlackboard().get('firstGroupTotal')).toEqual({ kind: 'value', value: 0 });
    expect(rehydrated.getBlackboard().get('allGroupsTotal')).toEqual({ kind: 'value', value: 100 });

    rehydrated.destroy();
    engine.destroy();
  });

  it('restores wildcard dynamic edges when nested dependents follow source items during RemoveItem rollback', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                  price: { value: 0 },
                  total: { rule: 'qty * price' },
                },
              },
            },
            // Declared after items so groups[0].items[0].total precedes groups[0].summaries[0].groupSum in removedEntries
            summaries: {
              collection: {
                itemSchema: {
                  groupSum: { value: 0 },
                },
              },
            },
          },
        },
      },
    });

    engine.appendItem('groups');
    engine.appendItem('groups[0].items', { qty: 2, price: 15 });
    engine.appendItem('groups[0].summaries');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].summaries[0].groupSum',
      payload: { rule: 'SUM(groups[0].items[*].total)' },
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('groups[0].summaries[0].groupSum')).toEqual({
      kind: 'value',
      value: 30,
    });

    expect(() =>
      engine.batch((dispatch) => {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'groups',
          index: 0,
          origin: CommandOrigin.User,
        });
        throw new Error('rollback group removal');
      }),
    ).toThrow('rollback group removal');

    // Pass 2 must restore the dynamic wildcard edge into groups[0].summaries[0].groupSum
    const graph = (
      engine as unknown as { dependencyGraph: { getDependencies(p: string): string[] } }
    ).dependencyGraph;
    expect(graph.getDependencies('groups[0].summaries[0].groupSum')).toContain(
      'groups[0].items[0].total',
    );
    expect(engine.explain('groups[0].summaries[0].groupSum').dependencies).toEqual([
      'groups[0].items[*].total',
    ]);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'groups[0].items[0].price',
      payload: 25,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('groups[0].summaries[0].groupSum')).toEqual({
      kind: 'value',
      value: 50,
    });

    engine.destroy();
  });
});
