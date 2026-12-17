import { describe, expect, it } from 'vitest';

import {
  CommandType,
  EngineHistory,
  EngineLimit,
  FieldMetadataKey,
  HiddenValueBehavior,
  PrecisionMode,
  WtEngine,
  WtValidation,
  type WtSchema,
} from '../src';
import { height, measure, type Counts } from './order-work';

const sizes = [256, 1024, 4096];
const maxSlot = EngineLimit.MaxCollectionIndex;
const maxDepth = 8;
const workloadTimeout = 30_000;
const move = (rowKey: string, toPosition: number) =>
  ({ type: CommandType.MoveItem, path: 'items', rowKey, toPosition }) as const;

function sparse(n: number, sibling = true) {
  const engine = new WtEngine();
  engine.compile({
    items: { collection: { itemSchema: {} } },
    sibling: { collection: { itemSchema: {} } },
  });
  const items = Array.from({ length: n }, (_, i) => ({
    index: i >= n - 2 ? maxSlot - (n - 1 - i) : i,
    key: String(i),
  }));
  engine.importState({
    version: 1,
    values: {},
    errors: {},
    rowKeys: { items, sibling: sibling ? items : [] },
  });
  return engine;
}
function noScans(work: Counts) {
  for (const key of [
    'bindings',
    'owners',
    'sites',
    'rangeVisits',
    'captures',
    'precision',
    'plans',
    'edges',
    'evaluations',
    'validations',
    'visibility',
    'sibling',
    'schema',
    'schemaScans',
    'presence',
    'presenceScans',
    'rowCopies',
    'resultLists',
    'reads',
    'listed',
    'numericReads',
    'numericRows',
    'exports',
    'imports',
    'checkpoints',
  ] as const)
    expect(work[key], key).toBe(0);
}
function bounded(work: Counts, h: number, operations: number) {
  // At most two search paths for removal/insertion, three adjacent keys,
  // one parent walk and two rotations per level. Each refresh reads at
  // most 12 node fields, writes height once and fixes both parent links.
  expect(work.refresh).toBeLessThanOrEqual((6 * h + 10) * operations);
  expect(work.treeReads).toBeLessThanOrEqual(128 * (h + 1) * operations);
  expect(work.links).toBeLessThanOrEqual(3 * operations);
  expect(work.undoOps).toBeLessThanOrEqual(operations);
}

describe.each(sizes)('order work at %i rows', (n) => {
  it('does logarithmic work for a long move with and without unrelated rows', () => {
    const counts: Counts[] = [];
    for (const sibling of [false, true]) {
      const engine = sparse(n, sibling);
      const numeric = engine.getCollectionRows('items');
      const other = engine.getPresentationRows('sibling');
      const h = height(engine);
      expect(h).toBeLessThanOrEqual(2 * Math.ceil(Math.log2(n + 1)));
      const work = measure(
        engine,
        'long move, sibling ' + sibling,
        n,
        () => {
          engine.moveItemByKey('items', '0', n - 1);
          engine.moveItemByKey('items', '0', 0);
        },
        true,
      );
      counts.push(work);
      expect(work.moves).toBe(2);
      expect(work.rotations).toBeLessThanOrEqual(4 * (h + 2));
      bounded(work, h, 2);
      noScans(work);
      expect(engine.getCollectionRows('items')).toBe(numeric);
      expect(engine.getPresentationRows('sibling')).toBe(other);
      engine.destroy();
    }
    expect(counts[1]).toEqual(counts[0]);
  });

  it('bounds rotations while successively moving front rows to the tail', () => {
    const engine = sparse(n, false);
    const operations = 32;
    const bound = 2 * Math.ceil(Math.log2(n + 1));
    const work = measure(
      engine,
      'adversarial rotations',
      n,
      () => {
        for (let i = 0; i < operations; i++) engine.moveItemByKey('items', String(i), n - 1);
      },
      true,
    );
    bounded(work, bound, operations);
    noScans(work);
    expect(work.rotations).toBeGreaterThan(0);
    expect(work.rotations).toBeLessThanOrEqual(2 * (bound + 2) * operations);
    expect(height(engine)).toBeLessThanOrEqual(bound);
    engine.destroy();
  });

  it('lists lazily once and leaves both caches alone for inverse edits', () => {
    const engine = sparse(n);
    let initial: ReturnType<WtEngine['getPresentationRows']> | undefined;
    const listing = measure(engine, 'listing', n, () => {
      initial = engine.getPresentationRows('items');
      for (let i = 0; i < n; i++) {
        if (engine.getPresentationRows('items') !== initial) throw new Error('unstable listing');
      }
    });
    expect(listing.reads).toBe(1);
    expect(listing.listed).toBe(n);
    const work = measure(engine, 'inverse pairs', n, () => {
      const pair = [move('0', n - 1), move('0', 0)];
      for (let i = 0; i < n; i++) engine.execute(pair);
    });
    bounded(work, 2 * Math.ceil(Math.log2(n + 1)), 2 * n);
    noScans(work);
    expect(engine.getPresentationRows('items')).toBe(initial);
    engine.destroy();
  });

  it('records and evicts moves with one amortized index build, then replays only the step', () => {
    const engine = sparse(n);
    const history = new EngineHistory(engine, { maxDepth });
    history.attach();
    const push = (i: number) => engine.moveItemByKey('items', String(i), n - 1);
    const h = 2 * Math.ceil(Math.log2(n + 1));
    const start = measure(engine, 'history below capacity', n, () => {
      for (let i = 0; i < maxDepth; i++) push(i);
    });
    bounded(start, h, maxDepth);
    noScans(start);
    expect(start.folds).toBe(0);
    const evict = measure(engine, 'history eviction', n, () => {
      for (let i = maxDepth; i < n; i++) push(i);
    });
    noScans(evict);
    expect(evict.folds).toBe(n - maxDepth);
    expect(evict.foldBuild).toBe(n);
    expect(evict.foldReads).toBeGreaterThan(0);
    expect(evict.foldReads).toBeLessThanOrEqual(128 * (h + 1) * evict.folds);
    expect(evict.foldRefresh).toBeLessThanOrEqual((6 * h + 10) * evict.folds);
    // One traversal to construct the retained baseline, then a fixed
    // lifecycle and at most three touched links per engine command.
    expect(evict.maps).toBeLessThan(80 * n);
    expect(evict.sets).toBeLessThan(80 * n);
    bounded(evict, h, n - maxDepth);
    const replay = measure(engine, 'compact undo and redo', n, () => {
      history.undo();
      history.redo();
    });
    noScans(replay);
    bounded(replay, h, 2);
    expect(replay.replays).toBe(2);
    expect(engine.getPresentationRows('items')[0]?.key).toBe('0');
    history.detach();
    engine.destroy();
  });

  it(
    'retires front rows and reuses the highest slot without a structural copy',
    () => {
      const engine = sparse(n);
      const count = 2 * Math.ceil(Math.log2(n + 1));
      const churn = measure(engine, 'high-slot churn', n, () => {
        for (let i = 0; i < n; i++) {
          engine.removeItem('items', maxSlot);
          engine.appendItem('items');
        }
      });
      expect(churn.adds).toBe(n);
      expect(churn.deletes).toBe(n);
      expect(
        churn.listed + churn.rowCopies + churn.checkpoints + churn.presenceScans + churn.schema,
      ).toBe(0);
      expect(churn.maps + churn.sets).toBeLessThan(320 * n);
      expect(churn.presence).toBe(n);
      bounded(churn, count, 2 * n);
      engine.destroy();
      const ordered = sparse(n);
      const work = measure(ordered, 'front removal', n, () => {
        for (let i = 0; i < n; i++) ordered.removeItemByKey('items', String(i));
      });
      expect(work.deletes).toBe(n);
      expect(
        work.listed + work.rowCopies + work.checkpoints + work.presenceScans + work.schema,
      ).toBe(0);
      expect(work.maps + work.sets).toBeLessThan(160 * n);
      bounded(work, count, n);
      ordered.destroy();
    },
    workloadTimeout,
  );
});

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
    validationOnly
      ? { value: 1, validations: [{ rule: rule + ' == 0', message: 'Only first' }] }
      : { rule };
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

describe.each(sizes)('position work at %i rows', (n) => {
  for (const validationOnly of [false, true])
    it.each(patterns)(
      'prunes %s ' + (validationOnly ? 'validation' : 'calculation') + ' owners',
      (pattern) => {
        const { engine, validation } = observed(n, pattern, validationOnly);
        const key = first(engine);
        for (const distance of [1, 31, 32, n - 1]) {
          const h = height(engine);
          const width = distance + 1;
          const owners = Array.from({ length: width }, (_, i) => i).filter((i) =>
            marked(pattern, i),
          ).length;
          const sites = owners * (pattern === 'nested' ? 4 : 1);
          const label = (validationOnly ? 'validate' : 'calculate') + ' ' + pattern + ' ' + width;
          const work = measure(
            engine,
            label,
            n,
            () => {
              engine.moveItemByKey('items', key, distance);
            },
            true,
          );
          bounded(work, h, 1);
          // Only paths to marked nodes and the two interval boundaries can
          // be entered. At most two paths lie beyond the interval.
          expect(work.rangeVisits).toBeLessThanOrEqual(Math.min(width + 2 * h, (owners + 2) * h));
          expect(work.owners).toBe(owners);
          expect(work.sites).toBe(sites);
          expect(work.evaluations).toBe(validationOnly ? 0 : sites);
          expect(work.validations).toBe(validationOnly ? sites : 0);
          expect(
            work.captures +
              work.resultLists +
              work.presenceScans +
              work.sibling +
              work.bindings +
              work.listed +
              work.schema,
          ).toBe(0);
          expect(engine.explain('raw').value).toBe(n);
          engine.moveItemByKey('items', key, 0);
        }
        const tail = engine.getCollectionRowKey('items', n - 2);
        if (!tail) throw new Error('Missing penultimate row');
        const suffix = measure(
          engine,
          'remove shift 1 ' + pattern + (validationOnly ? ' validation' : ' calculation'),
          n,
          () => {
            engine.removeItemByKey('items', tail);
          },
        );
        expect(suffix.owners).toBe(Number(marked(pattern, n - 1)));
        expect(suffix.sibling).toBe(0);
        validation.destroy();
        engine.destroy();
      },
      60_000,
    );

  it('separates a complete result list from the single dirty validation', () => {
    const { engine, validation } = observed(n, 'one', true);
    let output = 0;
    const off = validation.subscribeToValidations((results) => {
      output += results.length;
    });
    const key = first(engine);
    const work = measure(engine, 'full validation results', n, () => {
      engine.moveItemByKey('items', key, n - 1);
    });
    expect(work.owners).toBe(1);
    expect(work.validations).toBe(1);
    expect(work.resultLists).toBe(1);
    expect(output).toBe(n + 2);
    off();
    engine.destroy();
  });

  it.each([PrecisionMode.Standard, PrecisionMode.Decimal])(
    'keeps %s staged rank reads local',
    (precision) => {
      const engine = new WtEngine();
      const itemSchema = {
        p: { precision, value: precision === PrecisionMode.Decimal ? '0.25' : 1 },
        weighted: { rule: 'p * ($position + 1)' },
      };
      engine.compile(
        {
          unrelated: { value: 0 },
          items: { collection: { itemSchema } },
          sibling: { collection: { itemSchema } },
        },
        { positionBindings: true },
      );
      const items = Array.from({ length: n }, (_, index) => ({ index, key: String(index) }));
      engine.importState({
        version: 1,
        values: {},
        errors: {},
        rowKeys: { items, sibling: items },
      });
      const h = height(engine);
      const work = measure(engine, 'staged ' + precision, n, () => {
        engine.batch((send) => {
          send(move('0', n - 1));
          const expected = precision === PrecisionMode.Decimal ? String(n / 4) : n;
          for (let i = 0; i < 32; i++) {
            send({ type: CommandType.SetValue, path: 'unrelated', payload: i + 1 });
            const read = engine.explain('items[0].weighted');
            if (read.value !== expected) throw new Error('wrong staged rank');
          }
        });
      });
      bounded(work, h, 1);
      expect(work.evaluations).toBe(n);
      expect(work.sibling + work.listed + work.captures + work.presenceScans).toBe(0);
      expect(work.precision).toBeLessThanOrEqual(4 * n);
      engine.destroy();
    },
    workloadTimeout,
  );

  it(
    'prunes a reverse permutation without assigning every intermediate rank',
    () => {
      const engine = new WtEngine();
      engine.compile(
        {
          items: {
            collection: {
              itemSchema: {
                'meta.p': { value: 1 },
                rank: { rule: '$position' },
              },
            },
          },
        },
        { positionBindings: true },
      );
      const initial = engine.exportState();
      const items = Array.from({ length: n }, (_, index) => ({ index, key: String(index) }));
      const full = {
        ...initial,
        rowKeys: { items },
        order: { items: items.map((row) => row.key).reverse() },
        presentContainers: ['items', ...items.map((row) => `items[${row.index}].meta`).sort()],
      };
      const load = measure(engine, 'grouped restore', n, () => {
        engine.importState(full);
      });
      expect(load.adds).toBe(0);
      expect(load.owners).toBe(n);
      expect(load.evaluations).toBe(n);
      expect(load.presenceScans).toBe(1);
      expect(engine.explain('items[0].rank').value).toBe(n - 1);
      const prune = measure(engine, 'prune reverse', n, () => {
        engine.importState(initial);
      });
      expect(prune.owners).toBe(0);
      expect(prune.rangeVisits).toBe(0);
      expect(prune.deletes).toBe(n);
      expect(prune.presenceScans).toBe(1);
      expect(prune.presence).toBeLessThanOrEqual(5 * n);
      expect(engine.exportState()).toEqual(initial);
      engine.destroy();
    },
    workloadTimeout,
  );

  it(
    'uses a compact replay for induced values and a full replay for manual checkpoints',
    () => {
      const engine = new WtEngine();
      engine.compile(
        { items: { collection: { itemSchema: { rank: { rule: '$position' } } } } },
        { positionBindings: true },
      );
      const items = Array.from({ length: n }, (_, index) => ({ index, key: String(index) }));
      engine.importState({ version: 1, values: {}, errors: {}, rowKeys: { items } });
      for (const autoCheckpoint of [true, false]) {
        const history = new EngineHistory(engine, { autoCheckpoint, maxDepth });
        history.attach();
        const start = engine.exportState();
        const record = measure(
          engine,
          autoCheckpoint ? 'induced record' : 'manual record',
          n,
          () => {
            engine.moveItemByKey('items', '0', n - 1);
            if (!autoCheckpoint) history.checkpoint();
          },
        );
        expect(record.evaluations).toBe(n);
        expect(record.checkpoints).toBe(autoCheckpoint ? 0 : 1);
        expect(record.rowsOut).toBe(autoCheckpoint ? 0 : n);
        const end = engine.exportState();
        const undo = measure(engine, autoCheckpoint ? 'induced undo' : 'manual undo', n, () => {
          history.undo();
        });
        expect(engine.exportState()).toEqual(start);
        const redo = measure(engine, autoCheckpoint ? 'induced redo' : 'manual redo', n, () => {
          history.redo();
        });
        expect(engine.exportState()).toEqual(end);
        for (const work of [undo, redo]) {
          expect(work.imports).toBe(autoCheckpoint ? 0 : 1);
          expect(work.replays).toBe(autoCheckpoint ? 1 : 0);
          expect(work.evaluations).toBe(n);
          expect(work.rowsOut + work.exports + work.checkpoints).toBe(0);
        }
        history.detach();
        engine.moveItemByKey('items', '0', 0);
      }
      engine.destroy();
    },
    workloadTimeout,
  );

  it(
    'counts the full output of repeated front removals with history attached',
    () => {
      const engine = sparse(n, false);
      const history = new EngineHistory(engine, { maxDepth });
      history.attach();
      const work = measure(engine, 'front removal with checkpoints', n, () => {
        for (let i = 0; i < n; i++) engine.removeItemByKey('items', String(i));
      });
      const output = (n * (n - 1)) / 2;
      expect(work.exports).toBe(n);
      expect(work.checkpoints).toBe(n);
      expect(work.rowsOut).toBe(output);
      // A detached export must not first allocate every public numeric snapshot.
      expect(work.numericReads).toBe(0);
      expect(work.numericRows).toBe(output);
      expect(work.listed).toBe(output);
      // Two child checks per row and one further read per traversed edge.
      expect(work.listingReads).toBe(3 * output - (n - 1));
      expect(work.deletes).toBe(n);
      expect(work.presenceScans).toBe(n);
      expect(work.rowCopies + work.folds + work.owners + work.validations).toBe(0);
      bounded(work, 2 * Math.ceil(Math.log2(n + 1)), n);
      expect(history.depth().undo).toBe(maxDepth);
      history.detach();
      engine.destroy();
    },
    workloadTimeout,
  );

  it('separates structural checkpoints, grouped replay and output', () => {
    const engine = sparse(n, false);
    const initial = engine.exportState();
    const history = new EngineHistory(engine, { maxDepth });
    history.attach();
    const structural = measure(engine, 'mixed checkpoint', n, () => {
      engine.batch((send) => {
        send(move('0', n - 1));
        engine.removeItemByKey('items', '1');
      });
    });
    expect(structural.checkpoints).toBe(1);
    expect(structural.exports).toBe(1);
    expect(structural.rowsOut).toBe(n - 1);
    expect(structural.listed).toBe(n - 1);
    const mixed = engine.exportState();
    const undo = measure(engine, 'structural undo', n, () => {
      history.undo();
    });
    expect(engine.exportState()).toEqual(initial);
    const publish = measure(engine, 'export', n, () => {
      engine.exportState();
    });
    expect(publish.listed).toBe(n);
    expect(publish.rowsOut).toBe(n);
    expect(publish.numericReads).toBe(0);
    expect(publish.numericRows).toBe(n);
    const redo = measure(engine, 'structural redo', n, () => {
      history.redo();
    });
    expect(engine.exportState()).toEqual(mixed);
    for (const work of [undo, redo]) {
      expect(work.imports).toBe(1);
      expect(work.exports + work.checkpoints + work.replays).toBe(0);
      expect(work.listed).toBeLessThanOrEqual(3 * n);
      expect(work.maps + work.sets).toBeLessThan(100 * n);
      expect(work.presenceScans).toBeLessThanOrEqual(2);
    }
    history.detach();
    engine.destroy();
  });
});

describe('incremental position metadata work', () => {
  const patchSizes = [128, 256, 512];
  const patches = {
    [FieldMetadataKey.Validations]: { validations: [{ rule: '$position >= 1', message: 'Rank' }] },
    [FieldMetadataKey.Value]: { value: 2 },
    [FieldMetadataKey.Rule]: { rule: '$position + 1' },
    [FieldMetadataKey.Visibility]: {
      visibility: { rule: '$position > 0', onHide: HiddenValueBehavior.Preserve },
    },
  };
  function checkGrowth(results: Counts[]) {
    for (const work of results) {
      expect(work.schemaScans).toBe(0);
      expect(work.rowCopies).toBeLessThanOrEqual(1);
    }
    const [small, , large] = results;
    if (!small || !large) throw new Error('Missing metadata scaling results');
    for (const key of ['schema', 'maps', 'sets'] as const) {
      expect(large[key], key).toBeLessThanOrEqual(5 * small[key]);
    }
  }

  it.each([
    [FieldMetadataKey.Validations, false],
    [FieldMetadataKey.Value, false],
    [FieldMetadataKey.Validations, true],
    [FieldMetadataKey.Value, true],
    [FieldMetadataKey.Rule, true],
    [FieldMetadataKey.Visibility, true],
  ] as const)(
    'patches %s without repeated schema analysis (validation attached: %s)',
    (kind, attached) => {
      const results: Counts[] = [];
      for (const n of patchSizes) {
        const engine = new WtEngine();
        const validation = attached ? new WtValidation(engine) : undefined;
        engine.compile(
          {
            items: {
              collection: {
                itemSchema: {
                  rank: { rule: '$position' },
                  input: { value: 1, validations: [{ rule: '$position >= 0', message: 'Rank' }] },
                },
              },
            },
          },
          { positionBindings: true },
        );
        engine.batch((send) => {
          for (let i = 0; i < n; i++) send({ type: CommandType.AppendItem, path: 'items' });
        });
        const work = measure(
          engine,
          'position metadata ' + kind + (attached ? ' with validation' : ''),
          n,
          () => {
            engine.batch((send) => {
              for (let i = 0; i < n; i++) {
                send({
                  type: CommandType.PatchMetadata,
                  path: `items[${i}].input`,
                  payload: patches[kind],
                });
              }
            });
          },
        );
        // The structural backup copies at most one root and two fields per row.
        expect(work.schema).toBeLessThanOrEqual(2 * n + 1);
        expect(engine.explain(`items[${n - 1}].rank`).value).toBe(n - 1);
        expect(engine.explain('items[0].input').value).toBe(
          kind === FieldMetadataKey.Value ? 2 : 1,
        );
        if (kind === FieldMetadataKey.Rule)
          expect(engine.explain(`items[${n - 1}].input`).value).toBe(n);
        if (kind === FieldMetadataKey.Visibility)
          expect(engine.isFieldVisible('items[0].input')).toBe(false);
        if (validation) {
          expect(validation.validateField('items[0].input').valid).toBe(
            kind !== FieldMetadataKey.Validations,
          );
          expect(validation.validateField(`items[${n - 1}].input`).valid).toBe(true);
          validation.destroy();
        }
        results.push(work);
        engine.destroy();
      }
      checkGrowth(results);
    },
  );

  it.each(['implicit', 'root', 'same row'] as const)(
    'rebinds only readers of new declarations (%s)',
    (scope) => {
      const results: Counts[] = [];
      for (const n of patchSizes) {
        const engine = new WtEngine();
        const validation = new WtValidation(engine);
        const input = { value: 1, validations: [{ rule: '$position >= 0', message: 'Rank' }] };
        const implicit = scope === 'implicit';
        engine.compile(
          implicit
            ? Object.fromEntries(Array.from({ length: n }, (_, i) => [`items[${i}].input`, input]))
            : { items: { collection: { itemSchema: { input } } } },
          { positionBindings: true },
        );
        if (!implicit)
          engine.batch((send) => {
            for (let i = 0; i < n; i++) send({ type: CommandType.AppendItem, path: 'items' });
          });
        const path = (i: number) =>
          implicit ? `items[${i}].position` : scope === 'root' ? `extra${i}` : `items[0].extra${i}`;
        const work = measure(engine, 'position declaration ' + scope, n, () => {
          engine.batch((send) => {
            for (let i = 0; i < n; i++) {
              send({ type: CommandType.PatchMetadata, path: path(i), payload: { value: i } });
            }
          });
        });
        expect(work.schema).toBeLessThanOrEqual(n + 1);
        expect(engine.explain(path(n - 1)).value).toBe(n - 1);
        results.push(work);
        validation.destroy();
        engine.destroy();
      }
      checkGrowth(results);
    },
  );
});
