import { describe, expect, it } from 'vitest';

import { CommandType, EngineHistory, EngineLimit, WtEngine } from '../src';
import { observeTraffic } from './traffic';

const maxSlot = EngineLimit.MaxCollectionIndex;
const move = (rowKey: string, toPosition: number) =>
  ({ type: CommandType.MoveItem, path: 'items', rowKey, toPosition }) as const;

export function sparse(n: number, sibling = true) {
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

describe.each([256, 1024, 4096])('sparse order at %i rows', (n) => {
  it('keeps rank-only transactions local and returns the cached listing after inverse moves', () => {
    const sizes = [];
    for (const sibling of [false, true]) {
      const engine = sparse(n, sibling);
      try {
        const numeric = engine.getCollectionRows('items');
        const other = engine.getPresentationRows('sibling');
        const { counts } = observeTraffic(engine, () => {
          engine.moveItemByKey('items', '0', n - 1);
          engine.moveItemByKey('items', '0', 0);
        });
        expect(counts.calls).toBe(2);
        expect(counts.snapshots + counts.siblingReads).toBe(0);
        sizes.push(counts);
        expect(engine.getCollectionRows('items')).toBe(numeric);
        expect(engine.getPresentationRows('sibling')).toBe(other);
        const initial = engine.getPresentationRows('items');
        const pair = [move('0', n - 1), move('0', 0)];
        const inverse = observeTraffic(engine, () => {
          for (let i = 0; i < n; i++) {
            if (engine.getPresentationRows('items') !== initial) throw new Error('unstable listing');
            engine.execute(pair);
          }
        });
        expect(inverse.counts.calls).toBe(n);
        expect(inverse.counts.replyBytes).toBeLessThan(256 * n);
        expect(engine.getPresentationRows('items')).toBe(initial);
      } finally {
        engine.destroy();
      }
    }
    expect(sizes[0]).toEqual(sizes[1]);
  });

  it('evicts compact history and replays only the last position change', () => {
    const engine = sparse(n);
    const history = new EngineHistory(engine, { maxDepth: 8 });
    history.attach();
    try {
      const { counts } = observeTraffic(engine, () => {
        for (let i = 0; i < n; i++) engine.moveItemByKey('items', String(i), n - 1);
      });
      expect(counts.snapshots + counts.siblingReads).toBe(0);
      expect(counts.replyBytes).toBeLessThan(512 * n);
      const replay = observeTraffic(engine, () => {
        history.undo();
        history.redo();
      });
      expect(replay.counts.snapshots).toBe(0);
      expect(replay.counts.replyBytes).toBeLessThan(1024);
      expect(engine.getPresentationRows('items')[0]?.key).toBe('0');
      for (let i = 0; i < 7; i++) history.undo();
      expect(engine.getPresentationRows('items')[0]?.key).toBe(String(n - 7));
    } finally {
      history.detach();
      engine.destroy();
    }
  });

  it('reuses the sparse high slot and retires front rows without exporting a checkpoint', () => {
    const engine = sparse(n);
    try {
      const churn = observeTraffic(engine, () => {
        for (let i = 0; i < n; i++) {
          engine.removeItem('items', maxSlot);
          engine.appendItem('items');
        }
      });
      expect(churn.counts.calls).toBe(2 * n);
      expect(churn.counts.snapshots + churn.counts.siblingReads).toBe(0);
      expect(engine.getCollectionRows('items').at(-1)?.index).toBe(maxSlot);
    } finally {
      engine.destroy();
    }
    const ordered = sparse(n);
    try {
      const { counts } = observeTraffic(ordered, () => {
        for (let i = 0; i < n; i++) ordered.removeItemByKey('items', String(i));
      });
      expect(counts.calls).toBe(n);
      expect(counts.snapshots + counts.siblingReads).toBe(0);
      expect(ordered.getCollectionRows('items')).toHaveLength(0);
      expect(ordered.getPresentationRows('sibling')).toHaveLength(n);
    } finally {
      ordered.destroy();
    }
  }, 30000);

  it('exports exactly the retained rows for front removal with history attached', () => {
    const engine = sparse(n, false);
    const history = new EngineHistory(engine, { maxDepth: 8 });
    history.attach();
    try {
      const { counts } = observeTraffic(engine, () => {
        for (let i = 0; i < n; i++) engine.removeItemByKey('items', String(i));
      });
      expect(counts.exports).toBe(n);
      expect(counts.rowsOut).toBe((n * (n - 1)) / 2);
      expect(counts.rows).toBe(0);
      expect(history.depth().undo).toBe(8);
    } finally {
      history.detach();
      engine.destroy();
    }
  }, 60000);

  it('restores a mixed edit as a single structural checkpoint', () => {
    const engine = sparse(n, false);
    const initial = engine.exportState();
    const history = new EngineHistory(engine, { maxDepth: 8 });
    history.attach();
    try {
      const { counts } = observeTraffic(engine, () => {
        engine.batch((send) => {
          send(move('0', n - 1));
          engine.removeItemByKey('items', '1');
        });
      });
      expect(counts.snapshots).toBeGreaterThan(0);
      const mixed = engine.exportState();
      history.undo();
      expect(engine.exportState()).toEqual(initial);
      history.redo();
      expect(engine.exportState()).toEqual(mixed);
    } finally {
      history.detach();
      engine.destroy();
    }
  });
});
