import fc from 'fast-check';
import { expect, it } from 'vitest';

import {
  CommandType,
  EngineHistory,
  HiddenValueBehavior,
  PrecisionMode,
  type WtSchema,
  WtEngine,
  WtValidation,
} from '../src';
import { CollectionRowRegistry } from '../src/core/collection-runtime';
import { EngineSchema } from '../src/core/engine-schema';
import { IndexedDependencies } from '../src/core/indexed-dependencies';
import { referencePrecision, resolver } from './reference-precision';

const decimal = PrecisionMode.Decimal;
const standard = PrecisionMode.Standard;
const root = {
  type: CommandType.PatchMetadata,
  path: 'p',
  payload: { precision: decimal, value: '0.1' },
} as const;
const ordinary = {
  type: CommandType.PatchMetadata,
  path: 'p',
  payload: { precision: standard, value: 1 },
} as const;

it('tracks staged reads of new empty columns through clean inputs and nested rollback', () => {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const check = 'SUM(items[*].line) + 0.1 + 0.2';
  engine.compile({
    p: { precision: standard, value: 1 },
    orders: {
      collection: {
        itemSchema: {
          items: { collection: { itemSchema: { line: { rule: 'p' } } } },
          subtotal: { rule: check },
          visible: {
            visibility: { rule: check + ' == 0.3', onHide: HiddenValueBehavior.Preserve },
          },
        },
      },
    },
    total: { rule: 'SUM(orders[*].subtotal)' },
    other: { collection: { itemSchema: { price: { rule: 'p' } } } },
    unread: { rule: 'SUM(other[*].price) + 0.1 + 0.2' },
    fees: { collection: { itemSchema: { amount: { rule: 'p' } } } },
    validationOnly: {
      validations: [{ rule: 'SUM(fees[*].amount) + 0.1 + 0.2 == 0.3', message: 'inexact' }],
    },
  });
  expect(validation.validateField('validationOnly').valid).toBe(false);
  const rounded = 0.1 + 0.2;
  engine.batch((send) => {
    send({ type: CommandType.AppendItem, path: 'orders' });
    expect(engine.explain('total').value).toBe(rounded);
    send(root);
    // The child template is empty, so there is no concrete graph edge from p.
    expect(engine.explain('total').value).toBe('0.3');
    expect(engine.isFieldVisible('orders[0].visible')).toBe(true);
    expect(() =>
      engine.batch((inner) => {
        inner(ordinary);
        expect(engine.explain('total').value).toBe(rounded);
        expect(engine.isFieldVisible('orders[0].visible')).toBe(false);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    send(ordinary);
    expect(engine.explain('total').value).toBe(rounded);
    send(root);
    expect(engine.explain('orders[0].subtotal').value).toBe('0.3');
  });
  expect(engine.exportState().values).toMatchObject({ total: '0.3', unread: '0.3' });
  expect(validation.getValidationStatus().ready).toBe(true);
  expect(validation.validateField('validationOnly').valid).toBe(true);
  engine.destroy();
});

it('rebinds a sparse line to a newly declared Decimal root and reverses the promotion', () => {
  const engine = new WtEngine();
  engine.compile(
    {
      items: { collection: { itemSchema: { p: { value: 1 }, line: { rule: 'p' } } } },
      'items[0].line': { rule: 'p' },
      total: { rule: 'SUM(items[*].line)' },
    },
    { allowUnresolvedDependencies: true },
  );
  const initial = engine.exportState();
  expect(engine.preview([root]).changes.total).toBe('0.1');
  expect(engine.exportState()).toEqual(initial);
  engine.dispatch(root);
  const check = () => {
    expect(engine.explain('items[0].line').dependencies).toEqual(['p']);
    expect(engine.exportState().values).toMatchObject({ 'items[0].line': '0.1', total: '0.1' });
    expect(engine.exportState().errors).toEqual({});
    expect(resolver(engine).isEffectiveDecimalPath('items[*].line')).toBe(true);
  };
  check();
  engine.appendItem('items');
  expect(engine.explain('total').value).toBe('1.1');
  engine.removeItem('items', 1);
  expect(() =>
    engine.batch((dispatch) => {
      dispatch(ordinary);
      expect(engine.explain('total').value).toBe(1);
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  check();
  engine.dispatch(ordinary);
  expect(engine.explain('total').value).toBe(1);
  engine.dispatch(root);
  const saved = engine.exportState();
  const history = new EngineHistory(engine);
  history.attach();
  engine.importState(saved, { applyDefaults: true });
  expect(engine.explain('items[0].line').dependencies).toEqual(['items[0].p']);
  expect(engine.explain('total').value).toBe(1);
  expect(history.undo()).toBe(true);
  check();
  expect(history.redo()).toBe(true);
  expect(engine.explain('total').value).toBe(1);
  history.detach();
  engine.destroy();
});

it('counts exact validation and calculation patterns and drops resolved concrete readers', () => {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const pattern = 'orders[0].items[*].p';
  const concrete = 'orders[0].items[0].p';
  const field = {
    rule: `SUM(${pattern})`,
    validations: [{ rule: `SUM(${pattern}) >= 0`, message: 'positive' }],
  };
  engine.compile({
    orders: {
      collection: { itemSchema: { items: { collection: { itemSchema: { p: { value: 0 } } } } } },
    },
    first: field,
    second: field,
    direct: { rule: concrete, validations: [{ rule: concrete + ' >= 0', message: 'positive' }] },
    other: { rule: 'SUM(orders[1].items[*].p)' },
  });
  const schema: unknown = Reflect.get(engine, 'model');
  const dependencies: unknown = Reflect.get(validation, 'indexed');
  if (!(schema instanceof EngineSchema) || !(dependencies instanceof IndexedDependencies))
    throw new Error('Missing index');
  const check = (expected: string[]) => {
    expect(dependencies.pending).toEqual(new Set(expected));
    expect(schema.indexed.pending).toEqual(new Set([...expected, 'orders[1].items[*].p']));
  };
  check([concrete, pattern]);
  engine.appendItem('orders');
  engine.appendItem('orders[0].items');
  check([pattern]);
  const remove = (path: string) =>
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path,
      payload: { rule: '1', validations: [] },
    });
  remove('first');
  check([pattern]);
  expect(() =>
    engine.batch(() => {
      remove('second');
      check([]);
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  check([pattern]);
  remove('second');
  check([]);
  engine.removeItem('orders', 0);
  check([concrete]);
  engine.destroy();
});

it('matches a full scan for sparse, transitive and partially concrete dependencies', () => {
  fc.assert(
    fc.property(
      fc.array(fc.nat(63), { minLength: 2, maxLength: 16 }),
      fc.boolean(),
      (rows, reverse) => {
        const itemSchema = {
          amount: { value: 1 },
          scaled: { rule: 'amount * 2' },
          line: { rule: 'scaled + amount' },
          optOut: { rule: 'line', precision: standard },
        };
        const schema: WtSchema = {
          amount: { precision: decimal, value: '1' },
          orders: { collection: { itemSchema: { items: { collection: { itemSchema } } } } },
          total: { rule: 'SUM(orders[*].items[*].line)' },
        };
        for (let parent = 0; parent < 2; parent++) {
          const path = `orders[${parent}].items`;
          schema[path] = {
            collection: {
              itemSchema: parent
                ? { ...itemSchema, amount: { precision: decimal, value: '1' } }
                : itemSchema,
            },
          };
          for (const [i, bits] of rows.entries()) {
            const prefix = `${path}[${reverse ? rows.length - i : i}].`;
            if (bits & 1)
              schema[prefix + 'amount'] =
                bits & 2 ? { precision: decimal, value: '1' } : { value: 1 };
            if (bits & 4)
              schema[prefix + 'scaled'] =
                bits & 8 ? { rule: 'amount * 2', precision: standard } : itemSchema.scaled;
            if (bits & 16)
              schema[prefix + 'line'] = bits & 32 ? { rule: 'amount' } : itemSchema.line;
            schema[prefix + 'optOut'] = itemSchema.optOut;
          }
        }
        const engine = new WtEngine();
        engine.compile(schema, { allowUnresolvedDependencies: true });
        const expected = referencePrecision(engine);
        const check = () => {
          for (const parent of ['*', 0, 1, 2])
            for (const name of Object.keys(itemSchema)) {
              const path = `orders[${parent}].items[*].${name}`;
              expect(resolver(engine).isEffectiveDecimalPath(path), path).toBe(expected(path));
            }
          expect(resolver(engine).isEffectiveDecimalPath('total')).toBe(expected('total'));
        };
        check();
        engine.appendItem('orders[0].items');
        check();
        engine.removeItem('orders', 1);
        check();
        engine.destroy();
      },
    ),
    { seed: 1458, numRuns: 50 },
  );
});

it('keeps maximum and descendants exact across sparse word boundaries and restoration', () => {
  const registry = new CollectionRowRegistry();
  const indices = [0, 1, 31, 32, 33, 1023, 1024, 2 ** 32 - 1, 2 ** 32, Number.MAX_SAFE_INTEGER];
  for (const index of indices) registry.registerRow('rows', index);
  const backup = registry.cloneRowsMap();
  const sequence = registry.getRowKeySeq();
  registry.unregisterRow('rows', 33);
  registry.restoreFromBackup(backup, sequence, {});
  for (const index of indices.reverse()) {
    expect(registry.getMaxIndex('rows')).toBe(index);
    registry.registerRow(`rows[${index}].groups[0].items`, index);
    const nested = registry.captureNestedRows('rows', index);
    expect(nested).toHaveLength(1);
    const key = registry.getRowKey('rows', index);
    registry.unregisterRow('rows', index);
    expect(registry.captureNestedRows('rows', index)).toEqual([]);
    registry.undoRemoveRow('rows', index, key, nested);
    expect(registry.captureNestedRows('rows', index)).toEqual(nested);
    registry.unregisterRow('rows', index);
  }
  expect(registry.getMaxIndex('rows')).toBeUndefined();
  expect(registry.getTotalRowCount()).toBe(0);
});

it('preserves read and rollback boundaries while the highest index is reused', () => {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  engine.compile({
    items: {
      collection: {
        itemSchema: {
          p: {
            value: '1',
            precision: decimal,
            validations: [{ rule: 'value > 0', message: 'positive' }],
          },
          line: { rule: 'p * 2' },
        },
      },
    },
    total: { rule: 'SUM(items[*].line)' },
  });
  for (let i = 0; i < 4; i++) engine.appendItem('items');
  const before = engine.exportState();
  const remove = { type: CommandType.RemoveItem, path: 'items', index: 3 } as const;
  const add = { type: CommandType.AppendItem, path: 'items', payload: { p: '0.1' } } as const;
  const commands = Array.from({ length: 20 }, () => [remove, add]).flat();
  const staged = engine.withPreview(commands, (view) => ({
    total: view.explain('total').value,
    rows: view.getCollectionRows('items'),
  }));
  expect(staged.total).toBe('6.2');
  expect(engine.exportState()).toEqual(before);
  expect(() =>
    engine.batch((send) => {
      for (const command of commands) send(command);
      expect(engine.getSchema()['items[3].p']?.value).toBe('1');
      expect(engine.explain('total').value).toBe('6.2');
      expect(() =>
        engine.batch((inner) => {
          inner(remove);
          expect(engine.getSchema()['items[3].p']).toBeUndefined();
          expect(engine.explain('total').value).toBe('6');
          inner(add);
          inner({
            type: CommandType.PatchMetadata,
            path: 'items[3].p',
            payload: { precision: standard, value: 5 },
          });
          expect(engine.explain('total').value).toBe('16');
          throw new Error('inner');
        }),
      ).toThrow('inner');
      expect(engine.explain('total').value).toBe('6.2');
      send(remove);
      send({ ...add, payload: { p: 'invalid' } });
    }),
  ).toThrow(/decimal/i);
  expect(engine.exportState()).toEqual(before);
  engine.execute(commands);
  expect(engine.getCollectionRows('items')).toEqual(staged.rows);
  expect(engine.explain('total').value).toBe('6.2');
  expect(validation.validateField('items[3].p').valid).toBe(true);
  engine.destroy();
});

it('does not cache an incomplete template cycle as Standard', () => {
  const engine = new WtEngine();
  engine.compile({
    d: { value: '1', precision: decimal },
    items: { collection: { itemSchema: { a: {}, b: { rule: 'items[0].a' } } } },
    total: { rule: 'SUM(items[*].a)' },
  });
  // Metadata can leave a cycle through a missing row, with no direct graph
  // cycle. The Decimal branch must remain reachable from both starting paths.
  engine.dispatch({
    type: CommandType.PatchMetadata,
    path: 'items[0].a',
    payload: { rule: 'items[2].b + d' },
  });
  expect(resolver(engine).isEffectiveDecimalPath('items[*].a')).toBe(true);
  expect(resolver(engine).isEffectiveDecimalPath('items[2].b')).toBe(true);
  engine.destroy();
});
