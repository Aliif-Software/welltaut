import assert from 'node:assert/strict';

import fc from 'fast-check';
import { describe, it } from 'vitest';

import { EngineLimit } from '../src/constants';
import { RowOrder, type RowBaseline } from '../src/core/row-order';

// Inspect tree invariants here without a public traversal or a debug mode.
interface NodeView {
  key: string;
  index: number;
  parent?: NodeView;
  left?: NodeView;
  right?: NodeView;
  size: number;
  height: number;
  observed: boolean;
  readers: number;
}

interface Row {
  key: string;
  index: number;
  observed: boolean;
}
const seeds = [23017, 78131, 12041, 20261217];
const highSlot = EngineLimit.MaxCollectionIndex;
const row = (slot: number): Row => ({ key: `k${slot}`, index: slot, observed: false });
function verify(order: RowOrder, rows: Row[], start = 0, end = rows.length - 1) {
  const { root, nodes, tail } = order as unknown as {
    root?: NodeView;
    nodes: Map<string, NodeView>;
    tail?: string;
  };
  assert.equal(tail, rows.at(-1)?.key);
  const bySlot = new Map(rows.map((entry) => [entry.index, entry]));
  const byKey = new Map(rows.map((entry) => [entry.key, entry]));
  const seen = new Set<NodeView>();
  let rank = 0;
  function visit(node: NodeView | undefined, parent?: NodeView): number {
    if (!node) return 0;
    assert.equal(node.parent, parent);
    assert(!seen.has(node));
    seen.add(node);
    assert.equal(nodes.get(node.key), node);
    const before = rank;
    const left = visit(node.left, node);
    const current = rows[rank];
    assert(current);
    assert.equal(bySlot.get(node.index), current);
    assert.equal(byKey.get(node.key), current);
    assert.equal(order.rank(node.key), rank);
    assert.equal(order.previous(node.key), rows[rank - 1]?.key);
    assert.equal(node.observed, current.observed);
    rank++;
    const right = visit(node.right, node);
    assert.equal(node.size, rank - before);
    assert.equal(node.height, 1 + Math.max(node.left?.height ?? 0, node.right?.height ?? 0));
    assert(Math.abs((node.left?.height ?? 0) - (node.right?.height ?? 0)) <= 1);
    const readers = left + right + Number(current.observed);
    assert.equal(node.readers, readers);
    return readers;
  }
  visit(root);
  assert.equal(rank, rows.length);
  assert.equal(seen.size, nodes.size);
  assert((root?.height ?? 0) <= 2 * Math.ceil(Math.log2(rows.length + 1)));
  assert.deepEqual(
    order.rows(),
    rows.map(({ key, index }) => ({ key, index })),
  );
  const hits: [number, number][] = [];
  order.visitReaders(start, end, (index, i) => hits.push([index, i]));
  assert.deepEqual(
    hits,
    rows.flatMap(({ observed, index }, i) =>
      observed && i >= start && i <= end ? [[index, i]] : [],
    ),
  );
}

function build(rows: Row[]) {
  return new RowOrder(new Map(rows.map(({ key, index }) => [key, index])));
}

describe('independent ranked row sequence', () => {
  it.each([0, 1, 4096])(
    'bulk constructs %i out-of-order sparse keys and rebinds owners',
    (count) => {
      const rows = Array.from({ length: count }, (_, i) => row(i % 2 ? i : highSlot - i));
      const order = build(rows);
      verify(order, rows);
      order.rebind((index, rank) => {
        const entry = rows[rank];
        assert(entry);
        assert.equal(entry.index, index);
        entry.observed = rank % 11 === 0;
        return entry.observed;
      });
      verify(order, rows, 17, 2020);
    },
  );
  it('balances alternating endpoint edits and restores removed identities', () => {
    const rows: Row[] = [];
    const order = new RowOrder();
    const count = 512;
    for (let i = 0; i < count; i++) {
      const rank = i % 2 ? rows.length : 0;
      const entry = row(highSlot - 2 * i);
      order.add(entry.key, entry.index, rank);
      rows.splice(rank, 0, entry);
      if (i % 3 === 0) {
        entry.observed = true;
        order.observe(entry.key, true);
      }
      verify(order, rows);
    }
    for (let i = 0; i < count; i++) {
      const rank = i % 2 ? rows.length - 1 : 0;
      const [entry] = rows.splice(rank, 1);
      assert(entry);
      assert.equal(order.delete(entry.key), rank);
      assert.equal(order.rank(entry.key), undefined);
      verify(order, rows);
    }
  });
  it.each(seeds)('matches a shrinking mixed operation trace for seed %i', (seed) => {
    const action = fc.tuple(fc.nat(9), fc.nat(255), fc.nat(255));
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 100 }), (ops) => {
        const rows = Array.from({ length: 12 }, (_, i) => row(i * 47));
        const order = build(rows);
        const journals: Array<{ before: Row[]; undo: Array<() => void>; links: RowBaseline }> = [];
        const rollback = () => {
          const frame = journals.pop();
          if (!frame) return;
          for (const undo of frame.undo.reverse()) undo();
          rows.splice(0, rows.length, ...frame.before);
          for (const [key, link] of frame.links) {
            assert.equal(order.previous(key), link?.previous);
            assert.equal(order.rank(key), link ? rows.findIndex((r) => r.key === key) : undefined);
          }
          verify(order, rows);
        };
        for (const [op, a, b] of ops) {
          const frame = journals.at(-1);
          const i = a % Math.max(1, rows.length);
          const j = b % Math.max(1, rows.length);
          const current = rows[i];
          if (op === 8) {
            journals.push({ before: rows.map((r) => ({ ...r })), undo: [], links: new Map() });
          } else if (op === 9) {
            rollback();
          } else if (!current || op <= 1) {
            const entry = row(highSlot - a);
            if (order.rank(entry.key) !== undefined) continue;
            // Engine membership inserts at the tail. Arbitrary inserts are also used by undo.
            const rank = frame ? rows.length : b % (rows.length + 1);
            rows.splice(rank, 0, entry);
            if (frame && !frame.links.has(entry.key)) frame.links.set(entry.key, undefined);
            order.add(entry.key, entry.index, rank);
            frame?.undo.push(() => {
              order.delete(entry.key);
            });
          } else if (op <= 3) {
            const { key, index, observed } = current;
            rows.splice(i, 1);
            assert.equal(order.delete(key, frame?.links), i);
            frame?.undo.push(() => {
              order.add(key, index, i);
              order.observe(key, observed);
            });
          } else if (op === 4) {
            const { key, observed } = current;
            current.observed = !observed;
            order.observe(key, current.observed);
            frame?.undo.push(() => order.observe(key, observed));
          } else {
            rows.splice(i, 1);
            rows.splice(j, 0, current);
            assert.equal(order.move(current.key, j, frame?.links), i);
            frame?.undo.push(() => {
              order.move(current.key, i);
            });
          }
          verify(order, rows, Math.min(i, j), Math.max(i, j));
        }
        while (journals.length) rollback();
      }),
      { seed, numRuns: 100 },
    );
  });
});
