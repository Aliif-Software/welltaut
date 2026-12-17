import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import fc from 'fast-check';
import { describe, it } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  WtEngine,
  WtValidation,
  importStructuredData,
  toStructuredData,
  type ChangeSet,
  type EngineStateV2,
  type WtSchema,
} from '../src';
import type { EngineSchema } from '../src/core/engine-schema';
import type { Shape } from '../src/core/structured-shape';
import { inputs, metadata, patch, replace } from './structured-fixtures';
import {
  declarations,
  generate,
  ingest,
  initial,
  price,
  render,
  rowAt,
  type Document,
  type Scenario,
} from './structured-reference';

const seeds = [23017, 78131, 12041, 20261217];
if (process.env.WT_STRUCTURED_SEED) seeds.push(Number(process.env.WT_STRUCTURED_SEED));
const runs = Number(process.env.WT_STRUCTURED_RUNS ?? 25);
const steps = 40;
const depth = 6;
const operation = fc.tuple(
  fc.constantFrom(
    'replace',
    'patch',
    'patch',
    'replace',
    'append',
    'remove',
    'move',
    'override',
    'sparse',
    'restore',
    'preview',
    'rollback',
    'invalid',
    'conflict',
    'undo',
    'redo',
    'presence',
    'write',
  ),
  fc.nat(99),
  fc.nat(99),
  fc.nat(9999),
);
type Step = typeof operation extends fc.Arbitrary<infer T> ? T : never;

// Reconstruct declarations, implicit objects, template paths and concrete
// branches from scratch without using production path parsing or indexing.
function compareShape(engine: WtEngine) {
  const expected = new Map<string, unknown>();
  const indexed = new Map<string, unknown>();
  function declare(schema: WtSchema, prefix: string) {
    for (const [path, field] of Object.entries(schema)) {
      const full = prefix + path;
      for (const match of full.matchAll(/\.|\[/g)) {
        const parent = full.slice(0, match.index);
        if (!expected.has(parent)) expected.set(parent, undefined);
      }
      expected.set(full, field);
      if (field.collection) {
        expected.set(full + '[*]', undefined);
        declare(field.collection.itemSchema, full + '[*].');
      }
    }
  }
  function visit(shape: Shape, path: string) {
    if (path) indexed.set(path, shape.field);
    for (const [name, child] of shape.children ?? []) visit(child, path ? path + '.' + name : name);
    for (const [slot, row] of shape.rows ?? []) visit(row, `${path}[${slot}]`);
    if (shape.item) visit(shape.item, path + '[*]');
  }
  declare(engine.getSchema(), '');
  const model = (engine as unknown as { model: EngineSchema }).model;
  visit(model.shape.root, '');
  assert.deepEqual(indexed, expected);
  assert.equal(model.shape.issue(), undefined);
}

function compareEvent(events: ChangeSet[], before: EngineStateV2, state: EngineStateV2) {
  const changed = !isDeepStrictEqual(before, state);
  assert.equal(events.length, Number(changed));
  const event = events[0];
  if (!event) return;
  assert(Object.isFrozen(event));
  const roots = new Set([...Object.keys(before.order), ...Object.keys(state.order)]);
  const order = [...roots].filter(
    (path) =>
      !isDeepStrictEqual(before.rowKeys[path] ?? [], state.rowKeys[path] ?? []) ||
      !isDeepStrictEqual(before.order[path] ?? [], state.order[path] ?? []),
  );
  assert.deepEqual([...(event.orderChangedPaths ?? [])].sort(), order.sort());
  const containers = new Set([...before.presentContainers, ...state.presentContainers]);
  const flips = [...containers].filter(
    (path) => before.presentContainers.includes(path) !== state.presentContainers.includes(path),
  );
  if (flips.length) assert(Object.isFrozen(event.presenceChangedPaths));
  else assert.equal(event.presenceChangedPaths, undefined);
  assert.deepEqual([...(event.presenceChangedPaths ?? [])].sort(), flips.sort());
  for (const [path, value] of Object.entries(event.changes))
    assert.deepEqual(value, state.values[path]);
  for (const [path, error] of Object.entries(event.errors))
    assert.deepEqual(error, state.errors[path]);
  for (const path of event.deletedPaths) {
    assert(!Object.hasOwn(state.values, path));
    assert(!Object.hasOwn(state.errors, path));
  }
  for (const path of Object.keys({
    ...before.values,
    ...state.values,
    ...before.errors,
    ...state.errors,
  })) {
    if (
      isDeepStrictEqual(before.values[path], state.values[path]) &&
      isDeepStrictEqual(before.errors[path], state.errors[path])
    )
      continue;
    assert(
      Object.hasOwn(event.changes, path) ||
        Object.hasOwn(event.errors, path) ||
        event.deletedPaths.includes(path),
      path,
    );
  }
}

function trace(shape: Scenario, operations: Step[], count: (event: string) => void) {
  let id = 0;
  let sequence = 0;
  let conflict = false;
  const allocate = (path: string) => `${path}#${++sequence}`;
  const engine = new WtEngine({ clock: () => 1700000000000, idGenerator: () => String(++id) });
  const validation = new WtValidation(engine);
  engine.registerPlugin({
    name: 'late conflict',
    init() {},
    onDestroy() {},
    deriveCommands(command) {
      if (conflict && command.path === 'items[1].amount')
        return [metadata('items[0].amount', { rule: '1' })];
      return [];
    },
  });
  engine.compile(declarations(shape), { positionBindings: true });
  let document = initial();
  const history = new EngineHistory(engine, { maxDepth: depth });
  history.attach();
  const past: Document[] = [];
  const future: Document[] = [];
  const events: ChangeSet[] = [];
  const observations: unknown[] = [];
  engine.subscribe((event) => {
    events.push(event);
    observations.push(toStructuredData(engine, inputs));
  });
  try {
    for (const [kind, a, b, c] of operations) {
      count(kind);
      const previous = structuredClone(document);
      const before = render(previous, shape).state;
      const revision = engine.getSchemaRevision();
      const prior = history.getSnapshot();
      const status = validation.getValidationStatusRevision();
      const listing = engine.getPresentationRows('items');
      const rows = document.items.rows;
      const owner = rows[a % rows.length];
      const data = generate(a, b, c, shape);
      events.length = observations.length = 0;
      let replay = false;
      let rejected = false;
      if (kind === 'undo' || kind === 'redo') {
        replay = true;
        const undo = kind === 'undo';
        const next = (undo ? past : future).pop();
        assert.equal(undo ? history.undo() : history.redo(), next !== undefined);
        if (next) {
          count('successful ' + kind);
          (undo ? future : past).push(previous);
          document = next;
        }
      } else if (kind === 'replace' || kind === 'patch' || kind === 'presence') {
        const payload = kind === 'presence' ? { info: {} } : data;
        const options = { ...(kind === 'replace' ? replace : patch), applyDefaults: !!(a % 2) };
        if (options.applyDefaults) count('defaults');
        ingest(document, payload, options, shape, allocate);
        const cs = importStructuredData(engine, payload, options);
        if (events.length) assert.equal(events[0], cs);
      } else if (kind === 'restore') {
        engine.importState(structuredClone(before));
      } else if (kind === 'preview' || kind === 'rollback') {
        rejected = true;
        if (kind === 'preview') {
          const command = metadata('more.foo', { value: c });
          if (a % 2) engine.preview([command]);
          else
            assert.throws(
              () =>
                engine.withPreview([command], () => {
                  throw new Error('undo');
                }),
              /undo/,
            );
        } else {
          assert.throws(
            () =>
              engine.batch(() => {
                importStructuredData(engine, data, replace);
                engine.batch((send) => send(metadata('more.foo', { value: c })));
                throw new Error('undo');
              }),
            /undo/,
          );
        }
      } else if (kind === 'invalid' || kind === 'conflict') {
        rejected = true;
        conflict = kind === 'conflict';
        const value = price(c, shape.decimal);
        const payload = conflict
          ? { items: [{ amount: value }, { amount: value }] }
          : { items: [{ amount: value }, { double: null }] };
        engine.batch(() => {
          assert.throws(() => importStructuredData(engine, payload, patch), {
            code: conflict ? ErrorCode.InvalidCommand : ErrorCode.ReadOnlyComputedField,
            details: {
              operation: 'importStructuredData',
              reason: conflict ? 'targetChanged' : 'computed',
              path: conflict ? 'items[0].amount' : 'items[1].double',
              pointer: conflict ? '/items/0/amount' : '/items/1/double',
            },
          });
          assert.equal(events.length, 0);
        });
        conflict = false;
      } else if (kind === 'move' && owner) {
        const nested = owner.children.rows.length > 0 && b % 2 === 0;
        const path = nested ? `items[${owner.index}].children` : 'items';
        const items = nested ? owner.children.rows : rows;
        const from = b % items.length,
          to = c % items.length;
        const [moving] = items.splice(from, 1);
        assert(moving);
        items.splice(to, 0, moving);
        if (from !== to) count(nested ? 'nested move' : 'top move');
        engine.moveItemByKey(path, moving.key, to);
      } else if (kind === 'remove' && owner) {
        rows.splice(a % rows.length, 1);
        engine.removeItemByKey('items', owner.key);
      } else if (kind === 'override' && owner) {
        owner.rankOffset = owner.rankOffset === 1 ? 101 : 1;
        engine.dispatch(
          metadata(`items[${owner.index}].rank`, { rule: '$position + ' + owner.rankOffset }),
        );
      } else if (kind === 'write') {
        document.flag = c % 2 === 0;
        engine.dispatch({ type: CommandType.SetValue, path: 'flag', payload: document.flag });
      } else {
        const end = 1 + Math.max(-1, ...rows.map((row) => row.index));
        const index = kind === 'sparse' ? end + 1 + b : end;
        const amount = price(c, shape.decimal);
        document.items.present = true;
        rows.push(rowAt(index, allocate('items'), { amount }, true, shape, allocate, true));
        if (index !== end) engine.dispatch(metadata(`items[${index}].amount`, { value: amount }));
        else engine.appendItem('items', { amount });
      }
      const { state, visible, payload, first } = render(document, shape);
      const changed = !isDeepStrictEqual(before, state);
      if (changed && !replay) {
        past.push(previous);
        if (past.length > depth) past.shift();
        future.length = 0;
      }
      assert.deepEqual(engine.exportState(), state);
      compareShape(engine);
      compareEvent(events, before, state);
      const projected = render(document, shape, false).payload;
      assert.deepEqual(toStructuredData(engine, inputs), projected);
      assert.deepEqual(observations, changed ? [projected] : []);
      if (first) {
        count('included error');
        assert.throws(() => toStructuredData(engine), {
          code: state.errors[first.path]?.code,
          details: {
            operation: 'toStructuredData',
            reason: 'evaluation',
            ...first,
            error: state.errors[first.path],
          },
        });
      } else assert.deepEqual(toStructuredData(engine), payload);
      assert.deepEqual(history.depth(), { undo: past.length, redo: future.length });
      if (!changed) assert.equal(history.getSnapshot(), prior);
      if (rejected) {
        assert.equal(engine.getSchemaRevision(), revision);
        assert.equal(validation.getValidationStatusRevision(), status);
        assert.equal(engine.getPresentationRows('items'), listing);
      }
      for (const [path, seen] of visible) assert.equal(engine.isFieldVisible(path), seen, path);
      for (const [root, order] of Object.entries(state.order)) {
        assert.deepEqual(
          engine.getPresentationRows(root).map(({ key }) => key),
          order,
        );
        assert.deepEqual(engine.getCollectionRows(root), state.rowKeys[root]);
        for (const row of state.rowKeys[root] ?? [])
          assert.equal(engine.isDecimalInput(`${root}[${row.index}].amount`), shape.decimal);
      }
    }
  } finally {
    history.detach();
    engine.destroy();
  }
}

describe('structured data against plain records and ordered lists', () => {
  for (const decimal of [false, true])
    for (const nested of [false, true]) {
      const scenario = { decimal, nested };
      const label = [decimal ? 'decimal' : 'standard', nested ? 'nested' : 'flat'].join(' ');
      it.each(seeds)(
        label + ' seed %i',
        (seed) => {
          const counts: Record<string, number> = {};
          const report = process.env.WT_STRUCTURED_COVERAGE;
          fc.assert(
            fc.property(fc.array(operation, { minLength: steps, maxLength: steps }), (ops) =>
              trace(scenario, ops, (event) => {
                if (report) counts[event] = (counts[event] ?? 0) + 1;
              }),
            ),
            {
              seed,
              numRuns: runs,
              ...(process.env.WT_STRUCTURED_PATH ? { path: process.env.WT_STRUCTURED_PATH } : {}),
            },
          );
          if (report)
            appendFileSync(report, JSON.stringify({ seed, label, runs, steps, counts }) + '\n');
        },
        60000,
      );
    }
});
