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
import { observeTraffic } from './traffic';

const sizes = [256, 1024, 4096];
const timeout = 60000;
const patch = { mode: 'patch' } as const;
const replace = { mode: 'replace' } as const;
const rows = (itemSchema: WtSchema): WtField => ({ collection: { itemSchema } });
const hidden = { rule: 'false', onHide: HiddenValueBehavior.Omit };
// Retain the reference shapes and sizes. Measure real document traffic,
// subscriber delivery and isolation at the public application boundary.
function observe(engine: WtEngine, run: () => void) {
  let publications = 0;
  const stop = engine.subscribe(() => {
    publications++;
  });
  try {
    return { ...observeTraffic(engine, run).counts, publications };
  } finally {
    stop();
  }
}

type StructuredWork = ReturnType<typeof observe>;

function guard(work: StructuredWork, last?: StructuredWork, history = false) {
  if (!history) expect(work.snapshots + work.imports + work.rows).toBe(0);
  if (last)
    for (const name of ['calls', 'requestBytes', 'replyBytes', 'publications', 'records', 'documents'] as const) {
      expect(work[name], name).toBeLessThanOrEqual(5 * last[name]);
    }
}

function load(schema: WtSchema) {
  const engine = new WtEngine();
  engine.compile(schema, { positionBindings: true });
  return engine;
}

function project(engine: WtEngine, expected: unknown, last?: StructuredWork) {
  let value: unknown;
  const work = observe(engine, () => {
    value = toStructuredData(engine);
  });
  expect(value).toEqual(expected);
  expect(work.documents).toBe(1);
  expect(work.records + work.publications).toBe(0);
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
          const work = observe(engine, () => importStructuredData(engine, data, patch));
          expect(work.publications).toBe(1);
          expect(work.records).toBe(1);
          expect(engine.getCollectionRows('items')).toHaveLength(n);
          guard(work, last);
          last = work;
          projection = project(engine, data, projection);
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
          const work = observe(engine, () => importStructuredData(engine, incoming, patch));
          expect(toStructuredData(engine)).toStrictEqual(incoming);
          expect(engine.getCollectionRows('items')).toHaveLength(grow ? n : 1);
          expect(work.publications).toBe(1);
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
          const names = Array.from({ length: n }, (_, i) => '🧮/price~' + String((i * 733) % n).padStart(4, '0'));
          const engine = load(Object.fromEntries(names.map((key) => [key, collections ? rows({ x: {} }) : {}])));
          const data = Object.fromEntries(names.map((key, i) => [key, collections ? [{ x: i }] : i]));
          importStructuredData(engine, data, replace);
          const work = observe(engine, () => importStructuredData(engine, data, patch));
          guard(work, last);
          last = work;
          projection = project(engine, data, projection);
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
            const values = Object.fromEntries(entries.map(({ index }, i) => [`items[${index}].x`, i]));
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
          last = project(engine, expected, last);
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
          importStructuredData(engine, { sibling: Array.from({ length: n }, (_, a) => ({ a })) }, patch);
          const history = attach ? new EngineHistory(engine) : undefined;
          history?.attach();
          const work = observe(engine, () => importStructuredData(engine, { x: 3 }, patch));
          guard(work, last);
          expect(work.written).toBe(2);
          expect(work.values).toBeLessThanOrEqual(4);
          expect(work.siblingReads + work.rows).toBe(0);
          expect(engine.explain('double').value).toBe(6);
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
          const work = observe(engine, () => importStructuredData(engine, data, replace));
          guard(work, last, !!history);
          expect(work.records).toBe(1);
          expect(work.exports).toBe(Number(!!history));
          expect(work.documents).toBe(Number(mode === 'reader'));
          expect(engine.explain('items[' + (n - 1) + '].children[0].double').value).toBe(2 * (n - 1));
          last = work;
          if (history) {
            const undo = observe(engine, () => history.undo());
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
          if (failure === 'late') importStructuredData(engine, { items: items.slice(0, n - 1) }, replace);
          if (failure === 'json') items[n - 1] = { amount: undefined };
          if (failure === 'unknown') items[n - 1] = { unknown: 2 };
          if (failure === 'decimal') items[n - 1] = { amount: 2 };
          const before = engine.exportState();
          let error: unknown;
          const work = observe(engine, () => {
            try {
              importStructuredData(engine, { items }, patch);
            } catch (thrown) {
              error = thrown;
            }
          });
          expect(error).toMatchObject({
            code: failure === 'quota' ? ErrorCode.CollectionLimitExceeded : ErrorCode.InvalidCommand,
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
          expect(work.imports + work.exports).toBe(0);
          if (failure === 'late') expect(work.calls).toBeLessThanOrEqual(4 * n + 6);
          // The host may run the initial schema lookup before rejecting a descriptor.
          guard(work, last, true);
          last = work;
          engine.destroy();
        }
      },
      timeout,
    );
  }
});
