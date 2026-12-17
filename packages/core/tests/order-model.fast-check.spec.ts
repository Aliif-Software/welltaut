import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import fc from 'fast-check';
import { describe, it } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  PrecisionMode,
  WtEngine,
  WtValidation,
  type ChangeSet,
  type EngineStateV2,
  type MoveItemCommand,
  type WtSchema,
  type PreviewView,
} from '../src';
import { EngineLimit, EvalPhase } from '../src/constants';

const seeds = [23017, 78131, 12041, 20261217];
if (process.env.WT_ORDER_SEED) seeds.push(Number(process.env.WT_ORDER_SEED));
const runs = Number(process.env.WT_ORDER_RUNS ?? 25);
const depth = 5;
const steps = 40;
const actions = [
  'move',
  'move',
  'move',
  'append',
  'patch',
  'remove',
  'write',
  'inverse',
  'batch',
  'preview',
  'abort',
  'reject',
  'invalid',
  'corrupt',
  'restore',
  'legacy',
  'undo',
  'redo',
] as const;
const operation = fc.tuple(fc.constantFrom(...actions), fc.nat(99), fc.nat(31), fc.nat(9999));
type Step = [(typeof actions)[number], number, number, number];
type Shape = { decimal: boolean; nested: boolean; history: boolean };

interface Row {
  key: string;
  index: number;
  cents: number;
  note: string | null;
  parts: Row[];
}
const make = (key: string, index: number, cents = 0, parts: Row[] = []): Row => ({
  key,
  index,
  cents,
  note: 'ok',
  parts,
});
const numeric = (rows: Row[]) => [...rows].sort((a, b) => a.index - b.index);
const location = (i: number) => `items[${i}]`;
function price(cents: number, decimal: boolean) {
  if (!decimal) return cents;
  const fraction = String(cents % 100)
    .padStart(2, '0')
    .replace(/0+$/, '');
  return String(Math.floor(cents / 100)) + (fraction ? '.' + fraction : '');
}
function lists(items: Row[], nested: boolean) {
  const result = new Map([['items', items]]);
  if (nested)
    for (const row of items) {
      const root = location(row.index) + '.parts';
      result.set(root, row.parts);
      for (const part of row.parts) result.set(`${root}[${part.index}].lines`, part.parts);
    }
  return result;
}

function settle(items: Row[]) {
  for (const row of items.slice(1)) row.note = null;
}

// Calculate the whole document afresh. Only integer cents, arrays and maps
// are used here. There are no production expression, graph or ordering calls.
function project(items: Row[], shape: Shape) {
  const { decimal, nested } = shape;
  const values: EngineStateV2['values'] = {};
  const errors: EngineStateV2['errors'] = {};
  const order: EngineStateV2['order'] = { sibling: [] };
  const rowKeys: EngineStateV2['rowKeys'] = { sibling: [] };
  const visible = new Map<string, boolean>();
  const valid = new Map<string, boolean>();
  for (const [root, rows] of lists(items, nested)) {
    const byKey = new Map(rows.map((r) => [r.key, r.index]));
    const bySlot = new Map(rows.map((r) => [r.index, r.key]));
    assert.equal(bySlot.size, rows.length);
    assert.equal(byKey.size, rows.length);
    order[root] = [...byKey.keys()];
    rowKeys[root] = [...bySlot].sort(([a], [b]) => a - b).map(([index, key]) => ({ index, key }));
  }
  const indices: number[] = [];
  const projected: number[] = [];
  let total = 0;
  let raw = 0;
  for (const row of numeric(items)) {
    const rank = items.indexOf(row);
    const prefix = location(row.index) + '.';
    const weighted = row.cents * (1 + rank);
    indices.push(row.index);
    total += weighted;
    raw += row.cents;
    values[prefix + 'price'] = price(row.cents, decimal);
    values[prefix + 'weighted'] = price(weighted, decimal);
    values[prefix + 'slot'] = row.index;
    values[prefix + 'itemSlot'] = row.index;
    values[prefix + 'rank'] = rank;
    values[prefix + 'note'] = row.note;
    visible.set(prefix + 'note', rank === 0);
    valid.set(prefix + 'price', rank < 2);
    const bad = prefix + 'bad';
    errors[bad] = {
      code: ErrorCode.EvalDivisionByZero,
      message: 'Division by zero',
      phase: EvalPhase.Evaluate,
      path: bad,
      dependencyChain: [bad],
      rowKey: row.key,
    };
    errors.first ??= {
      code: ErrorCode.EvalDivisionByZero,
      message: 'Division by zero',
      phase: EvalPhase.Evaluate,
      path: 'first',
      dependencyChain: [bad, 'first'],
      dependencyPath: bad,
    };
    for (const part of numeric(row.parts))
      for (const leaf of numeric(part.parts)) {
        const path = `${prefix}parts[${part.index}].lines[${leaf.index}].`;
        const parent = row.parts.indexOf(part);
        const code = rank * 100 + parent * 10 + part.parts.indexOf(leaf);
        values[path + 'code'] = code;
        values[path + 'slot'] = row.index * 100 + part.index * 10 + leaf.index;
        visible.set(path + 'badge', parent === 0);
        valid.set(path + 'code', rank !== 0);
        projected.push(code);
      }
  }
  if (!items.length) values.first = 0;
  values.raw = price(raw, decimal);
  values.total = price(total, decimal);
  values.indices = indices;
  if (nested) values.projected = projected;
  const state: EngineStateV2 = {
    version: 2,
    values,
    errors,
    rowKeys,
    order,
    presentContainers: Object.keys(rowKeys).sort(),
  };
  return { state, visible, valid };
}

function schema({ decimal, nested }: Shape): WtSchema {
  const fields: WtSchema = {
    price: {
      precision: decimal ? PrecisionMode.Decimal : PrecisionMode.Standard,
      validations: [{ rule: '$position < 2', message: 'Too far' }],
    },
    weighted: { rule: 'price * ($position + 1)' },
    rank: { rule: '$position' },
    slot: { rule: '$index' },
    itemSlot: { rule: '$item.index' },
    bad: { rule: '1 / 0' },
    note: {
      value: 'ok',
      visibility: { rule: '$position == 0', onHide: HiddenValueBehavior.Reset },
    },
  };
  if (nested)
    fields.parts = {
      collection: {
        itemSchema: {
          lines: {
            collection: {
              itemSchema: {
                code: {
                  rule: '100 * $parent2.position + 10 * $parent.position + $position',
                  validations: [{ rule: '$parent2.position != 0', message: 'First' }],
                },
                slot: { rule: '100 * $parent2.index + 10 * $parent.index + $index' },
                badge: {
                  visibility: {
                    rule: '$parent.position == 0',
                    onHide: HiddenValueBehavior.Preserve,
                  },
                },
              },
            },
          },
        },
      },
    };
  return {
    items: { collection: { itemSchema: fields } },
    sibling: { collection: { itemSchema: {} } },
    indices: { rule: 'items[*].slot' },
    raw: { rule: 'SUM(items[*].price)' },
    total: { rule: 'SUM(items[*].weighted)' },
    first: { rule: 'SUM(items[*].bad)' },
    ...(nested ? { projected: { rule: 'items[*].parts[*].lines[*].code' } } : {}),
  };
}

function checkView(
  view: Pick<PreviewView, 'getPresentationRows' | 'explain'>,
  items: Row[],
  shape: Shape,
) {
  const { state } = project(items, shape);
  assert.deepEqual(
    view.getPresentationRows('items').map((r) => r.key),
    state.order.items,
  );
  assert.equal(view.explain('total').value, state.values.total);
  if (shape.nested) assert.deepEqual(view.explain('projected').value, state.values.projected);
}
function move(rows: Row[], from: number, to: number) {
  const [row] = rows.splice(from, 1);
  assert(row);
  rows.splice(to, 0, row);
}
function trace(shape: Shape, operations: Step[], count: (event: string) => void) {
  let id = 0;
  let sequence = 100;
  let reject = false;
  const engine = new WtEngine({ clock: () => 1700000000000, idGenerator: () => String(++id) });
  const validation = new WtValidation(engine);
  engine.registerPlugin({
    name: 'reject move',
    init() {},
    onDestroy() {},
    deriveCommands(command) {
      return reject && command.type === CommandType.MoveItem
        ? [{ ...command, rowKey: 'missing' }]
        : [];
    },
  });
  const { nested, decimal } = shape;
  let items = [make('a#100', 0, 10), make('b', 3, 20), make('c', 8, 40)];
  if (nested) {
    for (const row of items) {
      row.parts = [
        make('part1', 2, 0, [make('p', 1), make('q', 4)]),
        make('part2', 5, 0, [make('r', 2)]),
      ];
    }
  }
  settle(items);
  engine.compile(schema(shape), { positionBindings: true });
  const initial = project(items, shape).state;
  engine.importState({ version: 1, values: initial.values, errors: {}, rowKeys: initial.rowKeys });
  const history = shape.history ? new EngineHistory(engine, { maxDepth: depth }) : undefined;
  history?.attach();
  const past: Row[][] = [];
  const future: Row[][] = [];
  const events: ChangeSet[] = [];
  engine.subscribe((event) => events.push(event));
  const sibling = engine.getPresentationRows('sibling');
  try {
    for (const [kind, a, b, c] of operations) {
      count('draw ' + kind);
      if (items.length === 0) count('empty');
      if (items.length === 1) count('singleton');
      const entry = structuredClone(items);
      const before = project(entry, shape).state;
      const listing = engine.getPresentationRows('items');
      const slots = engine.getCollectionRows('items');
      const revision = engine.getSchemaRevision();
      const status = validation.getValidationStatusRevision();
      const checkpoint = history?.getSnapshot();
      const choices = [...lists(items, nested)].filter(([, rows]) => rows.length);
      const [path, rows] = choices[a % choices.length] ?? ['items', items];
      const from = b % Math.max(1, rows.length);
      const to = c % Math.max(1, rows.length);
      const row = rows[from];
      const cmd: MoveItemCommand = {
        type: CommandType.MoveItem,
        path,
        rowKey: row?.key ?? 'missing',
        toPosition: to,
      };
      const rollback = () => {
        throw new Error('abort');
      };
      events.length = 0;
      let structural = false;
      let replay = false;
      if (kind === 'undo' || kind === 'redo') {
        replay = true;
        const undo = kind === 'undo';
        const target = (undo ? past : future).pop();
        assert.equal(
          undo ? (history?.undo() ?? false) : (history?.redo() ?? false),
          Boolean(target),
        );
        if (target) {
          count('applied ' + kind);
          (undo ? future : past).push(entry);
          items = target;
        }
      } else if (kind === 'corrupt') {
        assert.throws(() =>
          engine.importState({ ...before, order: { ...before.order, items: ['unknown'] } }),
        );
      } else if (kind === 'legacy' || kind === 'restore') {
        if (kind === 'legacy') {
          for (const group of lists(items, nested).values())
            group.sort((x, y) => x.index - y.index);
          engine.importState({
            version: 1,
            values: before.values,
            errors: before.errors,
            rowKeys: before.rowKeys,
          });
        } else engine.importState(structuredClone(before));
      } else if (kind === 'append' || kind === 'patch' || !row) {
        const last = Math.max(-1, ...items.map((r) => r.index));
        const index =
          kind === 'patch' ? ([1, 4, 13, EngineLimit.MaxCollectionIndex][a % 4] ?? 1) : last + 1;
        const value = price(c, decimal);
        const prior = items.find((r) => r.index === index);
        if (prior) {
          prior.cents = c;
          engine.dispatch({
            type: CommandType.SetValue,
            path: location(index) + '.price',
            payload: value,
          });
        } else if (index > EngineLimit.MaxCollectionIndex) {
          count('append overflow');
          assert.throws(() => engine.appendItem('items', { price: value }));
        } else {
          structural = true;
          count(kind === 'patch' ? 'materialized' : 'appended');
          if (index === EngineLimit.MaxCollectionIndex) count('maximum slot');
          if (kind === 'patch')
            engine.dispatch({
              type: CommandType.PatchMetadata,
              path: location(index) + '.price',
              payload: { value },
            });
          else engine.appendItem('items', { price: value });
          items.push(make(`items#${++sequence}`, index, c));
        }
      } else if (kind === 'remove') {
        structural = true;
        count('removed');
        rows.splice(from, 1);
        engine.removeItemByKey(path, row.key);
      } else if (kind === 'write') {
        const owner = items[a % items.length];
        assert(owner);
        owner.cents = c;
        engine.dispatch({
          type: CommandType.SetValue,
          path: location(owner.index) + '.price',
          payload: price(c, decimal),
        });
      } else if (kind === 'invalid' || kind === 'reject') {
        count('rejected ' + kind);
        reject = kind === 'reject';
        assert.throws(() =>
          engine.execute(reject ? [cmd] : [cmd, { ...cmd, toPosition: rows.length }]),
        );
        reject = false;
      } else if (kind === 'preview') {
        move(rows, from, to);
        count(b % 2 ? 'preview projected' : 'preview threw');
        if (b % 2) engine.withPreview([cmd], (view) => checkView(view, items, shape));
        else assert.throws(() => engine.withPreview([cmd], () => rollback()), /abort/);
        items = structuredClone(entry);
      } else if (kind === 'abort') {
        assert.throws(
          () =>
            engine.batch((send) => {
              send(cmd);
              rollback();
            }),
          /abort/,
        );
      } else if (kind === 'batch' || kind === 'inverse') {
        count('nested rollback');
        engine.batch((send) => {
          move(rows, from, to);
          send(cmd);
          checkView(engine, items, shape);
          assert.throws(
            () =>
              engine.batch((inner) => {
                inner({ ...cmd, toPosition: from });
                engine.explain('total');
                rollback();
              }),
            /abort/,
          );
          checkView(engine, items, shape);
          const final = kind === 'inverse' ? from : a % rows.length;
          move(rows, to, final);
          send({ ...cmd, toPosition: final });
        });
      } else {
        count(from === to ? 'same position' : from < to ? 'moved later' : 'moved earlier');
        if (path !== 'items') count('nested move');
        move(rows, from, to);
        engine.dispatch(cmd);
      }
      settle(items);
      const { state, visible, valid } = project(items, shape);
      const changed = !isDeepStrictEqual(before, state);
      if (history && changed && !replay) {
        past.push(entry);
        if (past.length > depth) {
          count('eviction');
          past.shift();
        }
        if (future.length) count('redo discarded');
        future.length = 0;
      }
      assert.deepEqual(engine.exportState(), state);
      assert.equal(events.length, Number(changed));
      const paths = [
        ...new Set([...Object.keys(before.order), ...Object.keys(state.order)]),
      ].filter(
        (root) =>
          !isDeepStrictEqual(before.rowKeys[root] ?? [], state.rowKeys[root] ?? []) ||
          !isDeepStrictEqual(before.order[root] ?? [], state.order[root] ?? []),
      );
      assert.deepEqual([...(events[0]?.orderChangedPaths ?? [])].sort(), paths.sort());
      assert.equal(validation.getValidationStatusRevision(), status + Number(changed));
      if (!structural && !replay) assert.equal(engine.getSchemaRevision(), revision);
      if (history) {
        assert.deepEqual(history.depth(), { undo: past.length, redo: future.length });
        if (!changed) assert.equal(history.getSnapshot(), checkpoint);
      }
      assert.equal(engine.getPresentationRows('sibling'), sibling);
      if (!paths.includes('items')) assert.equal(engine.getPresentationRows('items'), listing);
      if (isDeepStrictEqual(before.rowKeys.items, state.rowKeys.items))
        assert.equal(engine.getCollectionRows('items'), slots);
      for (const [root, expected] of Object.entries(state.order)) {
        assert.deepEqual(
          engine.getPresentationRows(root).map((r) => r.key),
          expected,
        );
        assert.deepEqual(engine.getCollectionRows(root), state.rowKeys[root]);
      }
      for (const [field, expected] of visible)
        assert.equal(engine.isFieldVisible(field), expected, field);
      for (const [field, expected] of valid)
        assert.equal(validation.validateField(field).valid, expected, field);
      for (const current of items)
        assert.equal(engine.isDecimalResult(location(current.index) + '.weighted'), decimal);
    }
  } finally {
    history?.detach();
    engine.destroy();
  }
}

describe('presentation order against a fresh calculation model', () => {
  for (const decimal of [false, true])
    for (const nested of [false, true]) {
      const shape = {
        decimal,
        nested,
        history: process.env.WT_ORDER_REVERSE ? decimal === nested : decimal !== nested,
      };
      const name = [
        decimal ? 'decimal' : 'standard',
        nested ? 'nested' : 'flat',
        shape.history ? 'history' : 'detached',
      ].join(' ');
      it.each(seeds)(
        name + ' seed %i',
        (seed) => {
          const report = process.env.WT_ORDER_COVERAGE;
          const counts = new Map<string, number>();
          function count(event: string): void {
            if (report) counts.set(event, (counts.get(event) ?? 0) + 1);
          }
          fc.assert(
            fc.property(fc.array(operation, { minLength: steps, maxLength: steps }), (ops) =>
              trace(shape, ops, count),
            ),
            {
              seed,
              numRuns: runs,
              ...(process.env.WT_ORDER_PATH ? { path: process.env.WT_ORDER_PATH } : {}),
            },
          );
          if (report)
            appendFileSync(
              report,
              JSON.stringify({ shape, seed, runs, steps, counts: Object.fromEntries(counts) }) +
                '\n',
            );
        },
        120_000,
      );
    }
});
