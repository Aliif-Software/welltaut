import { describe, it, expect } from 'vitest';

import { EngineLimit, ErrorCode } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { applyMigrations, ensureDefault, migrateLegacyDecimalState, renamePath } from '../src/core/migration';
import { PrecisionMode, type WtSchema } from '../src/core/model';
import { StateVersion } from '../src/core/state-version';

it('rejects malformed migration records before running a step', () => {
  const state = { version: StateVersion.Legacy, values: {}, errors: {} };
  const step = { from: 'a', to: 'b', migrate: () => state };
  const schemas: unknown[] = [
    null,
    [],
    { a: null },
    { a: new Date() },
    { a: { collection: null } },
    { a: { collection: {} } },
    { a: { collection: { itemSchema: null } } },
    { a: { collection: { itemSchema: { b: 1 } } } },
  ];
  for (const schema of schemas) {
    expect(() => applyMigrations(state, schema as WtSchema, 'a', 'b', [step])).toThrow(
      expect.objectContaining({ code: ErrorCode.MigrationError }),
    );
  }
});

it('includes the concrete numeric path in a failing legacy migration', () => {
  const path = 'items[2].adjustments[1].amount';
  const state = { version: 1 as const, values: { [path]: 'invalid' }, errors: {} };
  const schema = {
    items: {
      collection: {
        itemSchema: {
          adjustments: {
            collection: {
              itemSchema: { amount: { precision: PrecisionMode.Decimal } },
            },
          },
        },
      },
    },
  };
  expect(() => migrateLegacyDecimalState(state, schema)).toThrow(
    expect.objectContaining({
      code: ErrorCode.MigrationError,
      details: { path },
      message: expect.stringContaining(path),
    }),
  );
  expect(state.values[path]).toBe('invalid');
});

describe('applyMigrations', () => {
  it('bounds shared, cyclic and deeply nested schemas before calling a migration', () => {
    const state = { version: StateVersion.Legacy, values: {}, errors: {} } as const;
    let called = false;
    const migrate = () => {
      called = true;
      return state;
    };
    const reject = (schema: WtSchema) => {
      expect(() => applyMigrations(state, schema, '1', '2', [{ from: '1', to: '2', migrate }])).toThrow(
        expect.objectContaining({ code: ErrorCode.MigrationError }),
      );
    };
    let reads = 0;
    let shared: WtSchema = {
      get price() {
        if (++reads > 2) throw new Error('Repeated template expansion');
        return { value: 1 };
      },
    };
    for (let i = 0; i < 60; i++) {
      const collection = { itemSchema: shared };
      shared = { a: { collection }, b: { collection } };
    }
    reject(shared);
    expect(reads).toBe(1);
    const cycle: WtSchema = {};
    cycle.rows = { collection: { itemSchema: cycle } };
    reject(cycle);
    const leaf = { price: { value: 1 } };
    let deep: WtSchema = leaf;
    for (let i = 0; i < EngineLimit.MaxSchemaDepth - 1; i++) deep = { rows: { collection: { itemSchema: deep } } };
    reject({ shallow: { collection: { itemSchema: leaf } }, deep: { collection: { itemSchema: deep } } });
    expect(called).toBe(false);
  });

  it('gives migrations independent writable copies of sibling templates', () => {
    const itemSchema = { price: { value: 1 } };
    const schema = { a: { collection: { itemSchema } }, b: { collection: { itemSchema } } };
    applyMigrations({ version: StateVersion.Legacy, values: {}, errors: {} }, schema, '1', '2', [
      {
        from: '1',
        to: '2',
        migrate(state, copy) {
          const price = copy.a?.collection?.itemSchema.price;
          if (!price) throw new Error('Missing price');
          price.value = 2;
          expect(copy.b?.collection?.itemSchema.price?.value).toBe(1);
          return state;
        },
      },
    ]);
    expect(itemSchema.price.value).toBe(1);
  });

  it('renames paths across versions', () => {
    const result = applyMigrations(
      { version: 1, values: { oldPrice: 42 }, errors: {} },
      { price: { value: 0 } },
      '1.0',
      '2.0',
      [
        {
          from: '1.0',
          to: '2.0',
          migrate: (s) => renamePath(s, 'oldPrice', 'price'),
        },
      ],
    );
    expect(result.steps).toEqual(['1.0→2.0']);
    expect(result.state.values['price']).toBe(42);
    expect(result.state.values['oldPrice']).toBeUndefined();
  });

  it('injects defaults', () => {
    const result = applyMigrations({ version: 1, values: {}, errors: {} }, { taxRate: { value: 0.08 } }, '1.0', '1.1', [
      {
        from: '1.0',
        to: '1.1',
        migrate: (s) => ensureDefault(s, 'taxRate', 0.08),
      },
    ]);
    expect(result.state.values['taxRate']).toBe(0.08);
  });

  it('throws when a step is missing', () => {
    expect(() =>
      applyMigrations({ version: 1, values: {}, errors: {} }, {}, '1.0', '3.0', [
        { from: '1.0', to: '2.0', migrate: (s) => s },
      ]),
    ).toThrow(/No migration path/);
  });

  it('deep-clones array values during migration', () => {
    const sourceArray = ['a', 'b'];
    const initial = { version: 1 as const, values: { list: sourceArray }, errors: {} };
    const result = applyMigrations(initial, {}, '1.0', '2.0', [
      {
        from: '1.0',
        to: '2.0',
        migrate: (s) => ensureDefault(s, 'otherList', ['x']),
      },
    ]);
    (result.state.values['list'] as string[]).push('c');
    expect(sourceArray).toEqual(['a', 'b']);
  });

  it('automatically infers source version from state.schemaVersion and stamps target schemaVersion', () => {
    const engine = new WtEngine();
    engine.compile({
      version: '1.0',
      fields: {
        oldPrice: { type: 'number', value: 99 },
      },
    });
    const exported = engine.exportState();
    expect(exported.schemaVersion).toBe('1.0');

    const migrated = applyMigrations(exported, { price: { value: 0 } }, '2.0', [
      {
        from: '1.0',
        to: '2.0',
        migrate: (s) => renamePath(s, 'oldPrice', 'price'),
      },
    ]);
    expect(migrated.from).toBe('1.0');
    expect(migrated.to).toBe('2.0');
    expect(migrated.state.schemaVersion).toBe('2.0');
    expect(migrated.state.values['price']).toBe(99);
    engine.destroy();
  });

  it('checks duplicate steps even at the target version and never repeats a cyclic step', () => {
    const snapshot = { version: 1 as const, schemaVersion: 'a', values: {}, errors: {} };
    const calls: string[] = [];
    const step = (from: string, to: string) => ({
      from,
      to,
      migrate: () => {
        calls.push(from);
        return snapshot;
      },
    });
    expect(() => applyMigrations(snapshot, {}, 'a', [step('a', 'b'), step('a', 'c')])).toThrow(/Duplicate migration/);
    expect(calls).toEqual([]);
    expect(() => applyMigrations(snapshot, {}, 'c', [step('a', 'b'), step('b', 'a')])).toThrow();
    expect(calls).toEqual(['a', 'b']);
  });

  it('preserves and deep-clones rowKeys on same-version applyMigrations()', () => {
    const originalEntries = [
      { key: 'items#0', index: 0 },
      { key: 'items#2', index: 2 },
    ];
    const snapshot = {
      version: 1 as const,
      schemaVersion: '1.2.0',
      values: { 'items[0].name': 'Gold', 'items[2].name': 'Cash' },
      errors: {},
      rowKeys: { items: originalEntries },
    };

    const result = applyMigrations(snapshot, {}, '1.2.0', []);
    expect(result.steps).toEqual([]);
    expect(result.state.rowKeys).toEqual({
      items: [
        { key: 'items#0', index: 0 },
        { key: 'items#2', index: 2 },
      ],
    });
    expect(result.state.rowKeys).not.toBe(snapshot.rowKeys);
    expect(result.state.rowKeys?.['items']).not.toBe(originalEntries);

    const mutableEntries = result.state.rowKeys?.['items'] as Array<{ key: string; index: number }>;
    const firstEntry = mutableEntries[0];
    expect(firstEntry).toBeDefined();
    if (firstEntry) {
      firstEntry.key = 'mutated';
    }
    mutableEntries.push({ key: 'items#9', index: 9 });

    expect(snapshot.rowKeys.items).toEqual([
      { key: 'items#0', index: 0 },
      { key: 'items#2', index: 2 },
    ]);
  });

  it('preserves sparse rowKeys through multi-step renamePath() and ensureDefault() into importState()', () => {
    const v1Schema = {
      oldTitle: { value: 'Draft' },
      items: { collection: { itemSchema: { name: { value: '' } } } },
    };
    const v1Engine = new WtEngine();
    v1Engine.compile(v1Schema, { schemaVersion: '1.0' });
    v1Engine.appendItem('items', { name: 'First' });
    v1Engine.appendItem('items', { name: 'Second' });
    v1Engine.appendItem('items', { name: 'Third' });
    v1Engine.removeItem('items', 1);

    const exported = v1Engine.exportState();
    const expectedRows = v1Engine.getCollectionRows('items');
    expect(expectedRows).toHaveLength(2);
    expect(expectedRows.map((row) => row.index)).toEqual([0, 2]);
    v1Engine.destroy();

    const v2Schema = {
      title: { value: '' },
      currency: { value: 'USD' },
      items: { collection: { itemSchema: { name: { value: '' } } } },
    };

    const migrated = applyMigrations(exported, v2Schema, '2.0', [
      {
        from: '1.0',
        to: '1.1',
        migrate: (s) => renamePath(s, 'oldTitle', 'title'),
      },
      {
        from: '1.1',
        to: '2.0',
        migrate: (s) => ensureDefault(s, 'currency', 'USD'),
      },
    ]);

    expect(migrated.steps).toEqual(['1.0→1.1', '1.1→2.0']);
    expect(migrated.state.rowKeys?.['items']).toEqual(expectedRows);

    const v2Engine = new WtEngine();
    v2Engine.compile(v2Schema, { schemaVersion: '2.0' });
    v2Engine.importState(migrated.state);

    expect(v2Engine.getBlackboard().get('title')).toMatchObject({ kind: 'value', value: 'Draft' });
    expect(v2Engine.getBlackboard().get('currency')).toMatchObject({ kind: 'value', value: 'USD' });
    expect(v2Engine.getCollectionRows('items')).toEqual(expectedRows);
    expect(v2Engine.getBlackboard().get('items[0].name')).toMatchObject({
      kind: 'value',
      value: 'First',
    });
    expect(v2Engine.getBlackboard().get('items[2].name')).toMatchObject({
      kind: 'value',
      value: 'Third',
    });
    v2Engine.destroy();
  });

  it('preserves nested row data and identity when renamePath() renames a collection root', () => {
    const initial = {
      version: 1 as const,
      schemaVersion: '1.0',
      values: {
        'oldItems[0].name': 'Alpha',
        'oldItems[0].notes[3].text': 'Submitted',
        'oldItemsBackup[0].name': 'Beta',
      },
      errors: {
        'oldItems[0].calculated': {
          code: ErrorCode.EvalDivisionByZero,
          message: 'Invalid',
          path: 'oldItems[0].calculated',
          dependencyPath: 'oldItems[0].notes[3].text',
          dependencyChain: ['oldItems[0].notes[3].text', 'oldItemsBackup[0].name', 'oldItems[0].calculated'],
        },
        total: {
          code: ErrorCode.EvalDivisionByZero,
          message: 'Invalid',
          dependencyPath: 'oldItems[0].calculated',
        },
      },
      rowKeys: {
        oldItems: [{ key: 'oldItems#0', index: 0 }],
        'oldItems[0].notes': [{ key: 'notes#1', index: 3 }],
        oldItemsBackup: [{ key: 'oldItemsBackup#2', index: 0 }],
      },
    };

    const renamed = renamePath(initial, 'oldItems', 'newItems');
    expect(renamed.rowKeys?.['oldItems']).toBeUndefined();
    expect(renamed.rowKeys?.['newItems']).toEqual([{ key: 'oldItems#0', index: 0 }]);
    expect(renamed.rowKeys?.['newItems[0].notes']).toEqual([{ key: 'notes#1', index: 3 }]);
    expect(renamed.rowKeys?.['oldItemsBackup']).toEqual(initial.rowKeys.oldItemsBackup);
    expect(renamed.errors).toEqual({
      'newItems[0].calculated': {
        ...initial.errors['oldItems[0].calculated'],
        path: 'newItems[0].calculated',
        dependencyPath: 'newItems[0].notes[3].text',
        dependencyChain: ['newItems[0].notes[3].text', 'oldItemsBackup[0].name', 'newItems[0].calculated'],
      },
      total: { ...initial.errors.total, dependencyPath: 'newItems[0].calculated' },
    });
    expect(initial.errors.total.dependencyPath).toBe('oldItems[0].calculated');
    expect(renamed.values).toEqual({
      'newItems[0].name': 'Alpha',
      'newItems[0].notes[3].text': 'Submitted',
      'oldItemsBackup[0].name': 'Beta',
    });
    expect(initial.values['oldItems[0].name']).toBe('Alpha');

    const engine = new WtEngine();
    engine.compile({
      newItems: {
        collection: {
          itemSchema: {
            name: { value: 'Untitled' },
            notes: { collection: { itemSchema: { text: { value: '' } } } },
          },
        },
      },
    });
    engine.importState(renamed);
    expect(engine.getBlackboard().get('newItems[0].name')).toEqual({
      kind: 'value',
      value: 'Alpha',
    });
    expect(engine.getBlackboard().get('newItems[0].notes[3].text')).toEqual({
      kind: 'value',
      value: 'Submitted',
    });
    expect(engine.getCollectionRowKey('newItems[0].notes', 3)).toBe('notes#1');
    engine.destroy();
  });
});
