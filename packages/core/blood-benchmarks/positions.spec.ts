import { describe, expect, it } from 'vitest';

import { CommandType, EngineHistory, PrecisionMode, WtEngine, WtValidation, type WtSchema } from '../src';
import { observeTraffic } from './traffic';

const sizes = [256, 1024, 4096];
const move = (rowKey: string, toPosition: number) =>
  ({ type: CommandType.MoveItem, path: 'items', rowKey, toPosition }) as const;

// Use the same sparse declarations, sibling collection and nested rules as order-work.
const patterns = ['none', 'one', 'sparse', 'dense', 'nested'] as const;
type Pattern = (typeof patterns)[number];
function marked(pattern: Pattern, index: number) {
  if (pattern === 'none') return false;
  if (pattern === 'one') return index === 0;
  if (pattern === 'sparse') return index % 31 === 0;
  return true;
}
function observed(n: number, pattern: Pattern, validationOnly: boolean) {
  const schema: WtSchema = {
    items: { collection: { itemSchema: { p: {} } } },
    sibling: { collection: { itemSchema: { p: {} } } },
    raw: { rule: 'SUM(items[*].p)' },
    fixed: { value: 1, validations: [{ rule: 'SUM(items[*].p) > 0', message: 'Positive' }] },
  };
  const field = (rule: string) =>
    validationOnly ? { value: 1, validations: [{ rule: rule + ' == 0', message: 'Only first' }] } : { rule };
  for (let i = 0; i < n; i++) {
    const path = `items[${i}]`;
    schema[path + '.p'] = { value: 1 };
    schema[`sibling[${i}].p`] = field('$position');
    if (!marked(pattern, i)) continue;
    if (pattern === 'nested') {
      schema[path + '.child'] = { collection: { itemSchema: { owner: {} } } };
      for (let j = 0; j < 4; j++) schema[`${path}.child[${j}].owner`] = field('$parent.position');
    } else schema[path + '.rank'] = field('$position');
  }
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  engine.compile(schema, { positionBindings: true });
  return { engine, validation };
}
function first(engine: WtEngine) {
  const key = engine.getCollectionRowKey('items', 0);
  if (!key) throw new Error('Missing first row');
  return key;
}

describe.each(sizes)('position-dependent work at %i rows', (n) => {
  for (const validationOnly of [false, true]) {
    it.each(patterns)(
      'limits %s ' + (validationOnly ? 'predicate' : 'calculation') + ' updates to shifted owners',
      (pattern) => {
        const { engine, validation } = observed(n, pattern, validationOnly);
        try {
          const key = first(engine);
          for (const distance of [1, 31, 32, n - 1]) {
            const owners = Array.from({ length: distance + 1 }, (_, i) => i).filter((i) => marked(pattern, i)).length;
            const sites = owners * (pattern === 'nested' ? 4 : 1);
            const { counts } = observeTraffic(engine, () => engine.moveItemByKey('items', key, distance));
            expect(counts.snapshots + counts.siblingReads + counts.rows).toBe(0);
            expect(counts.values).toBe(validationOnly ? 0 : sites);
            expect(counts.invalidations).toBe(validationOnly ? sites : 0);
            expect(engine.explain('raw').value).toBe(n);
            engine.moveItemByKey('items', key, 0);
          }
          const tail = engine.getCollectionRowKey('items', n - 2);
          if (!tail) throw new Error('missing penultimate row');
          const { counts } = observeTraffic(engine, () => engine.removeItemByKey('items', tail));
          expect(counts.siblingReads).toBe(0);
          expect(engine.explain('raw').value).toBe(n - 1);
        } finally {
          validation.destroy();
          engine.destroy();
        }
      },
      60000,
    );
  }

  it('delivers a complete result list for a single shifted validation', () => {
    const { engine, validation } = observed(n, 'one', true);
    let output = 0;
    const off = validation.subscribeToValidations((results) => {
      output += results.length;
    });
    try {
      const key = first(engine);
      const { counts } = observeTraffic(engine, () => engine.moveItemByKey('items', key, n - 1));
      expect(counts.invalidations).toBe(1);
      expect(output).toBe(n + 2);
    } finally {
      off();
      engine.destroy();
    }
  });

  it.each([PrecisionMode.Standard, PrecisionMode.Decimal])(
    'keeps %s rank reads local to the stage',
    (precision) => {
      const engine = new WtEngine();
      const exact = precision === PrecisionMode.Decimal;
      const itemSchema = { p: { precision, value: exact ? '0.25' : 1 }, weighted: { rule: 'p * ($position + 1)' } };
      try {
        engine.compile(
          { unrelated: { value: 0 }, items: { collection: { itemSchema } }, sibling: { collection: { itemSchema } } },
          { positionBindings: true },
        );
        const items = Array.from({ length: n }, (_, index) => ({ index, key: String(index) }));
        engine.importState({ version: 1, values: {}, errors: {}, rowKeys: { items, sibling: items } });
        const { counts } = observeTraffic(engine, () =>
          engine.batch((send) => {
            send(move('0', n - 1));
            for (let i = 0; i < 32; i++) {
              send({ type: CommandType.SetValue, path: 'unrelated', payload: i + 1 });
              expect(engine.explain('items[0].weighted').value).toBe(exact ? String(n / 4) : n);
            }
          }),
        );
        expect(counts.snapshots + counts.siblingReads + counts.rows).toBe(0);
        expect(counts.calls).toBeLessThan(72);
      } finally {
        engine.destroy();
      }
    },
    30000,
  );
  it('loads a reverse permutation and clears it without retaining stale rows', () => {
    const engine = new WtEngine();
    try {
      engine.compile(
        { items: { collection: { itemSchema: { 'meta.p': { value: 1 }, rank: { rule: '$position' } } } } },
        { positionBindings: true },
      );
      const initial = engine.exportState();
      const items = Array.from({ length: n }, (_, index) => ({ index, key: String(index) }));
      const full = {
        ...initial,
        rowKeys: { items },
        order: { items: items.map((row) => row.key).reverse() },
        presentContainers: ['items', ...items.map((row) => 'items[' + row.index + '].meta').sort()],
      };
      const load = observeTraffic(engine, () => engine.importState(full));
      expect(load.counts.values).toBe(n);
      expect(engine.explain('items[0].rank').value).toBe(n - 1);
      const prune = observeTraffic(engine, () => engine.importState(initial));
      expect(prune.counts.rows + prune.counts.values).toBe(0);
      expect(engine.exportState()).toEqual(initial);
    } finally {
      engine.destroy();
    }
  }, 30000);
  it('supports manual and automatic checkpoint replay of position values', () => {
    const engine = new WtEngine();
    engine.compile(
      { items: { collection: { itemSchema: { rank: { rule: '$position' } } } } },
      { positionBindings: true },
    );
    const items = Array.from({ length: n }, (_, index) => ({ index, key: String(index) }));
    engine.importState({ version: 1, values: {}, errors: {}, rowKeys: { items } });
    try {
      for (const autoCheckpoint of [true, false]) {
        const history = new EngineHistory(engine, { autoCheckpoint, maxDepth: 8 });
        history.attach();
        try {
          const start = engine.exportState();
          const { counts } = observeTraffic(engine, () => {
            engine.moveItemByKey('items', '0', n - 1);
            if (!autoCheckpoint) history.checkpoint();
          });
          if (autoCheckpoint) expect(counts.snapshots).toBe(0);
          else expect(counts.snapshots).toBeGreaterThan(0);
          const end = engine.exportState();
          history.undo();
          expect(engine.exportState()).toEqual(start);
          history.redo();
          expect(engine.exportState()).toEqual(end);
          if (engine.getPresentationRows('items')[0]?.key !== '0') engine.moveItemByKey('items', '0', 0);
        } finally {
          history.detach();
        }
      }
    } finally {
      engine.destroy();
    }
  }, 30000);
});

it('does not reload sibling predicate functions on removal', () => {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  try {
    const itemSchema = { p: { value: 1, validations: [{ rule: 'ABS(p) > 0', message: 'Nonzero' }] } };
    engine.compile({ items: { collection: { itemSchema } }, sibling: { collection: { itemSchema } } });
    engine.appendItem('items');
    engine.appendItem('sibling');
    expect(validation.validateAll()).toHaveLength(2);
    const { counts } = observeTraffic(engine, () => engine.removeItem('items', 0));
    expect(counts.siblingReads).toBe(0);
    expect(validation.validateAll().map(({ path }) => path)).toEqual(['sibling[0].p']);
  } finally {
    validation.destroy();
    engine.destroy();
  }
});
