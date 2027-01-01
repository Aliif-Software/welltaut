import { expect, it } from 'vitest';

import { CommandType, WtEngine, importStructuredData } from '../src';

const append = { type: CommandType.AppendItem, path: 'rows' } as const;
const remove = { type: CommandType.RemoveItem, path: 'rows', index: 0 } as const;
const replacement = {
  changes: { 'rows[0].n': 1, 'rows[0].cost': 2 },
  deletedPaths: ['rows[0].note', 'rows[0].children'],
  orderChangedPaths: ['rows'],
};

function create() {
  const engine = new WtEngine();
  const children = { collection: { itemSchema: { id: {} } } };
  const itemSchema = { n: { value: 1 }, cost: { rule: 'n * 2' }, note: {}, children };
  engine.compile({ rows: { collection: { itemSchema } }, total: { rule: 'SUM(rows[*].cost)' } });
  return engine;
}

it('republishes equal values and absent fields under a new row owner', () => {
  const engine = create();
  try {
    engine.appendItem('rows');
    const initial = engine.exportState();
    expect(engine.preview([remove, append])).toMatchObject(replacement);
    expect(engine.exportState()).toEqual(initial);
    expect(engine.execute([remove, append])).toMatchObject(replacement);
    expect(engine.getCollectionRowKey('rows', 0)).not.toBe(initial.rowKeys.rows[0].key);
    const staged = engine.batch((send) => {
      send(remove);
      expect(engine.getCollectionRows('rows')).toHaveLength(0);
      send(append);
    });
    expect(staged).toMatchObject(replacement);
    expect(engine.execute([])).toMatchObject({ changes: {}, deletedPaths: [] });
  } finally {
    engine.destroy();
  }
});

it('preserves deletions even when the fields only existed inside the transaction', () => {
  const engine = create();
  try {
    expect(engine.execute([append, remove])).toMatchObject({
      changes: {},
      deletedPaths: ['rows[0].n', 'rows[0].cost', 'rows[0].note', 'rows[0].children'],
    });
    expect(engine.execute([append, remove, append])).toMatchObject(replacement);
  } finally {
    engine.destroy();
  }
});

it('distinguishes structured replacement from restoring a snapshot with new keys', () => {
  const engine = create();
  try {
    engine.appendItem('rows');
    const data = { rows: [{ n: 1 }] };
    for (const mode of ['replace', 'patch'] as const) {
      expect(importStructuredData(engine, data, { mode })).toMatchObject(replacement);
    }
    const state = engine.exportState();
    const imported = engine.importState({
      ...state,
      rowKeys: { ...state.rowKeys, rows: [{ index: 0, key: 'other' }] },
      order: { ...state.order, rows: ['other'] },
    });
    expect(imported).toMatchObject({ changes: {}, deletedPaths: [], orderChangedPaths: ['rows'] });
  } finally {
    engine.destroy();
  }
});

it('reports explicit deletes and resets after a transient write, including new slots', () => {
  const engine = create();
  try {
    const path = 'rows[0].note';
    const removeNote = { type: CommandType.Delete, path } as const;
    const resetNote = { type: CommandType.Reset, path } as const;
    const writeNote = { type: CommandType.SetValue, path, payload: 'temporary' } as const;
    expect(engine.execute([append, removeNote]).deletedPaths).toEqual([path]);
    expect(engine.dispatch(resetNote).deletedPaths).toEqual([]);
    for (const command of [removeNote, resetNote]) {
      expect(engine.execute([writeNote, command]).deletedPaths).toEqual([path]);
      expect(engine.preview([writeNote, command]).deletedPaths).toEqual([path]);
      const update = engine.batch((send) => {
        send(writeNote);
        send(command);
      });
      expect(update.deletedPaths).toEqual([path]);
      expect(engine.getBlackboard().get(path)).toBeUndefined();
    }
  } finally {
    engine.destroy();
  }
});
