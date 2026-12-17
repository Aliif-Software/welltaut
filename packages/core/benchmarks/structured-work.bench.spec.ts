import { describe, expect, it } from 'vitest';

import {
  CommandType,
  EngineHistory,
  EngineLimit,
  ErrorCode,
  HiddenValueBehavior,
  PrecisionMode,
  WtEngine,
  WtValidation,
  importStructuredData,
  toStructuredData,
  type WtField,
  type WtSchema,
} from '../src';
import { StateVersion } from '../src/core/state-version';
import { observe, payloadSize, type StructuredWork } from './structured-work';

const sizes = [256, 1024, 4096];
const timeout = 60000;
const patch = { mode: 'patch' } as const;
const replace = { mode: 'replace' } as const;
const rows = (itemSchema: WtSchema): WtField => ({ collection: { itemSchema } });
const hidden = { rule: 'false', onHide: HiddenValueBehavior.Omit };
const linear = [
  'inputs',
  'outputs',
  'keys',
  'pathUnits',
  'pathBytes',
  'indexAdds',
  'indexRemovals',
  'indexSteps',
  'schemaReads',
  'allocated',
  'retired',
  'inverses',
  'pendingJournal',
  'presenceJournal',
  'flips',
  'emitted',
  'publications',
  'maps',
  'sets',
  'schema',
  'schemaScans',
  'undoOps',
  'links',
  'adds',
  'deletes',
  'listed',
  'listingReads',
  'rowCopies',
  'presence',
  'presenceScans',
  'evaluations',
  'visibility',
  'validations',
  'edges',
  'plans',
  'precision',
  'exports',
  'imports',
  'rowsOut',
  'checkpoints',
  'bindings',
  'resultLists',
  'sorts',
] as const;

function guard(work: StructuredWork, last?: StructuredWork, history = false) {
  if (!history)
    for (const name of [
      'schema',
      'schemaScans',
      'presenceScans',
      'rowCopies',
      'exports',
      'imports',
      'checkpoints',
    ] as const)
      expect(work[name], name).toBe(0);
  expect(work.comparisons).toBeLessThanOrEqual(2 * work.sortBound);
  expect(work.comparedUnits).toBeLessThanOrEqual(2 * work.unitBound);
  const edits = work.adds + work.deletes;
  expect(work.maxHeight).toBeLessThanOrEqual(
    2 * Math.ceil(Math.log2(edits + 1)) + work.initialHeight,
  );
  expect(work.treeReads).toBeLessThanOrEqual(128 * (work.maxHeight + 1) * edits);
  expect(work.refresh).toBeLessThanOrEqual((6 * work.maxHeight + 10) * edits);
  if (last) for (const name of linear) expect(work[name], name).toBeLessThanOrEqual(5 * last[name]);
}

function load(schema: WtSchema) {
  const engine = new WtEngine();
  engine.compile(schema, { positionBindings: true });
  return engine;
}

function project(
  engine: WtEngine,
  label: string,
  n: number,
  expected: unknown,
  last?: StructuredWork,
) {
  let value: unknown;
  const work = observe(engine, label, n, () => {
    value = toStructuredData(engine);
  });
  expect(value).toEqual(expected);
  expect(work.outputs).toBe(payloadSize(expected).nodes);
  expect(work.inputs + work.allocated + work.presence + work.evaluations + work.validations).toBe(
    0,
  );
  guard(work, last);
  return work;
}

describe('structured work per fourfold increase', () => {
  for (const depth of [1, 8, 32]) {
    it(
      'replaces and projects rows at group depth ' + depth,
      () => {
        const path = 'g.'.repeat(depth - 1) + 'x';
        let last: StructuredWork | undefined;
        let projection: StructuredWork | undefined;
        for (const n of sizes) {
          const engine = load({ items: rows({ [path]: {} }) });
          const data = {
            items: Array.from({ length: n }, (_, i) => {
              let obj: unknown = { x: i };
              for (let d = 1; d < depth; d++) obj = { g: obj };
              return obj;
            }),
          };
          importStructuredData(engine, data, replace);
          const work = observe(engine, 'replace depth ' + depth, n, () =>
            importStructuredData(engine, data, patch),
          );
          expect(work.inputs).toBe(payloadSize(data).nodes);
          expect(work.allocated).toBe(n);
          expect(work.retired).toBe(n);
          expect(work.indexAdds).toBe(n);
          expect(work.indexRemovals).toBe(n);
          expect(work.undoOps).toBe(2 * n);
          expect(work.flips).toBe(0);
          expect(work.presenceJournal).toBe(n * (depth - 1));
          expect(work.publications).toBe(1);
          guard(work, last);
          last = work;
          projection = project(engine, 'project depth ' + depth, n, data, projection);
          engine.destroy();
        }
      },
      timeout,
    );
  }

  for (const grow of [false, true]) {
    const label = grow ? 'one to many' : 'many to one';
    it(
      'charges independent incoming and retired counts for ' + label,
      () => {
        let last: StructuredWork | undefined;
        for (const n of sizes) {
          const engine = load({ items: rows({ x: {} }) });
          const one = { items: [{ x: -1 }] };
          const many = { items: Array.from({ length: n }, (_, x) => ({ x })) };
          const incoming = grow ? many : one;
          importStructuredData(engine, grow ? one : many, replace);
          const work = observe(engine, label, n, () =>
            importStructuredData(engine, incoming, patch),
          );
          expect(work.inputs).toBe(payloadSize(incoming).nodes);
          expect(work.allocated).toBe(grow ? n : 1);
          expect(work.retired).toBe(grow ? 1 : n);
          expect(work.indexAdds).toBe(work.allocated);
          expect(work.indexRemovals).toBe(work.retired);
          expect(work.undoOps).toBe(n + 1);
          expect(toStructuredData(engine)).toStrictEqual(incoming);
          guard(work, last);
          last = work;
          engine.destroy();
        }
      },
      timeout,
    );
  }

  for (const collections of [false, true]) {
    const label = collections ? 'one-row collections' : 'wide root';
    it(
      'charges UTF-16 comparisons separately for ' + label,
      () => {
        let last: StructuredWork | undefined;
        let projection: StructuredWork | undefined;
        for (const n of sizes) {
          const names = Array.from(
            { length: n },
            (_, i) => '🧮/price~' + String((i * 733) % n).padStart(4, '0'),
          );
          const engine = load(
            Object.fromEntries(names.map((key) => [key, collections ? rows({ x: {} }) : {}])),
          );
          const data = Object.fromEntries(
            names.map((key, i) => [key, collections ? [{ x: i }] : i]),
          );
          importStructuredData(engine, data, replace);
          const work = observe(engine, label, n, () => importStructuredData(engine, data, patch));
          expect(work.inputs).toBe(payloadSize(data).nodes);
          expect(work.retired).toBe(collections ? n : 0);
          expect(work.allocated).toBe(collections ? n : 0);
          expect(work.comparisons).toBeGreaterThan(n);
          expect(work.comparedUnits).toBeGreaterThan(work.comparisons);
          guard(work, last);
          last = work;
          projection = project(engine, 'project ' + label, n, data, projection);
          engine.destroy();
        }
      },
      timeout,
    );
  }

  for (const mode of ['whole', 'leaves', 'partial', 'sparse'] as const) {
    it(
      'visits only projected nodes for ' + mode,
      () => {
        let last: StructuredWork | undefined;
        for (const n of sizes) {
          const engine = load({
            items: {
              ...rows({
                x:
                  mode === 'leaves'
                    ? { visibility: hidden }
                    : mode === 'partial'
                      ? {
                          visibility: { rule: '$position < 3', onHide: HiddenValueBehavior.Omit },
                        }
                      : {},
              }),
              ...(mode === 'whole' ? { visibility: hidden } : {}),
            },
          });
          const items = Array.from({ length: n }, (_, i) => ({ x: i }));
          if (mode === 'sparse') {
            const entries = items.map(({ x }) => ({
              index: EngineLimit.MaxCollectionIndex - n + 1 + x,
              key: String(x),
            }));
            const values = Object.fromEntries(
              entries.map(({ index }, i) => [`items[${index}].x`, i]),
            );
            engine.importState({
              version: StateVersion.Legacy,
              rowKeys: { items: entries },
              values,
              errors: {},
            });
            engine.moveItemByKey('items', String(n - 1), 0);
            const tail = items.pop();
            if (tail) items.unshift(tail);
          } else importStructuredData(engine, { items }, replace);
          const expected =
            mode === 'whole'
              ? {}
              : mode === 'sparse'
                ? { items }
                : { items: items.map((row, i) => (mode === 'partial' && i < 3 ? row : {})) };
          last = project(engine, 'projection ' + mode, n, expected, last);
          expect(last.listed).toBe(mode === 'whole' ? 0 : n);
          if (mode === 'whole') expect(last.indexSteps).toBeLessThan(10);
          engine.destroy();
        }
      },
      timeout,
    );
  }
  for (const attach of [false, true]) {
    it(
      'keeps a fixed patch independent of unrelated rows, observers ' + attach,
      () => {
        let last: StructuredWork | undefined;
        for (const n of sizes) {
          const engine = new WtEngine();
          if (attach) new WtValidation(engine);
          engine.compile({
            x: { value: 2, validations: [{ rule: 'x > 0', message: 'positive' }] },
            double: { rule: 'x * 2' },
            sibling: rows({ a: {}, b: { rule: 'a * 3' } }),
          });
          importStructuredData(
            engine,
            { sibling: Array.from({ length: n }, (_, a) => ({ a })) },
            patch,
          );
          const history = attach ? new EngineHistory(engine) : undefined;
          history?.attach();
          const work = observe(engine, 'local patch ' + attach, n, () =>
            importStructuredData(engine, { x: 3 }, patch),
          );
          guard(work, last);
          expect(work.inputs).toBe(2);
          expect(work.unrelated + work.sibling + work.indexAdds + work.listed + work.undoOps).toBe(
            0,
          );
          expect(work.evaluations).toBe(1);
          expect(work.validations).toBe(Number(attach));
          if (last) expect(work).toEqual(last);
          last = work;
          history?.detach();
          engine.destroy();
        }
      },
      timeout,
    );
  }

  for (const mode of ['plain', 'validation', 'reader', 'history'] as const) {
    it(
      'separates nested replacement from ' + mode + ' costs',
      () => {
        let last: StructuredWork | undefined;
        let replay: StructuredWork | undefined;
        for (const n of sizes) {
          const engine = new WtEngine();
          if (mode === 'validation') new WtValidation(engine);
          engine.compile({
            items: rows({
              children: rows({
                x: { validations: [{ rule: 'x >= 0', message: 'positive' }] },
                double: { rule: 'x * 2' },
              }),
            }),
          });
          const data = { items: Array.from({ length: n }, (_, x) => ({ children: [{ x }] })) };
          importStructuredData(engine, data, replace);
          const history = mode === 'history' ? new EngineHistory(engine) : undefined;
          history?.attach();
          if (mode === 'reader') engine.subscribe(() => toStructuredData(engine));
          const work = observe(engine, 'nested ' + mode, n, () =>
            importStructuredData(engine, data, replace),
          );
          guard(work, last, !!history);
          expect(work.inputs).toBe(payloadSize(data).nodes);
          expect(work.retired).toBe(2 * n);
          expect(work.allocated).toBe(2 * n);
          expect(work.evaluations).toBe(n);
          expect(work.validations).toBe(mode === 'validation' ? n : 0);
          expect(work.outputs).toBe(mode === 'reader' ? work.inputs + n : 0);
          expect(work.checkpoints).toBe(Number(!!history));
          last = work;
          if (history) {
            const undo = observe(engine, 'nested undo', n, () => history.undo());
            guard(undo, replay, true);
            expect(undo.imports).toBe(1);
            replay = undo;
            history.detach();
          }
          engine.destroy();
        }
      },
      timeout,
    );
  }

  for (const failure of ['unknown', 'json', 'decimal', 'quota', 'late'] as const) {
    it(
      'bounds failed import for ' + failure,
      () => {
        let last: StructuredWork | undefined;
        for (const n of sizes) {
          const engine = new WtEngine({ maxTotalCollectionRows: failure === 'quota' ? n - 1 : n });
          if (failure === 'late')
            engine.registerPlugin({
              name: 'conflict',
              init() {},
              onDestroy() {},
              deriveCommands(cmd) {
                return cmd.path === `items[${n - 1}].amount`
                  ? [{ type: CommandType.RemoveItem, path: 'items', index: 0 }]
                  : [];
              },
            });
          engine.compile({ items: rows({ amount: { precision: PrecisionMode.Decimal } }) });
          const items = Array.from({ length: n }, (_, index): unknown => ({
            amount: String(index),
          }));
          if (failure === 'late')
            importStructuredData(engine, { items: items.slice(0, n - 1) }, replace);
          if (failure === 'json') items[n - 1] = { amount: undefined };
          if (failure === 'unknown') items[n - 1] = { unknown: 2 };
          if (failure === 'decimal') items[n - 1] = { amount: 2 };
          const before = engine.exportState();
          let error: unknown;
          const work = observe(engine, 'reject ' + failure, n, () => {
            try {
              importStructuredData(engine, { items }, patch);
            } catch (thrown) {
              error = thrown;
            }
          });
          expect(error).toMatchObject({
            code:
              failure === 'quota' ? ErrorCode.CollectionLimitExceeded : ErrorCode.InvalidCommand,
            details: {
              reason:
                failure === 'late'
                  ? 'targetChanged'
                  : failure === 'quota'
                    ? 'resource'
                    : failure === 'unknown'
                      ? 'unknownKey'
                      : failure,
            },
          });
          expect(engine.exportState()).toEqual(before);
          expect(work.publications).toBe(0);
          expect(work.allocated).toBe(failure === 'late' ? n : 0);
          expect(work.inverses).toBe(failure === 'late' ? 2 * n - 1 : 0);
          if (failure !== 'late')
            expect(
              work.undoOps + work.pendingJournal + work.presenceJournal + work.adds + work.deletes,
            ).toBe(0);
          guard(work, last);
          last = work;
          engine.destroy();
        }
      },
      timeout,
    );
  }
});
