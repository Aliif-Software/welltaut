import { expect, it, vi } from 'vitest';

import { CommandType, WtEngine, type ActionCommand, type SetValueCommand } from '../src';

function write(payload: number): SetValueCommand {
  return { type: CommandType.SetValue, path: 'x', payload };
}

const schema = { x: { value: 1 }, y: { rule: 'x * 2' }, rows: { collection: { itemSchema: {} } } };

it('uses the submitted command properties even when serialization hooks or descriptors differ', () => {
  const engine = new WtEngine();
  try {
    engine.compile(schema);
    const replace = vi.fn(() => write(100));
    const command = Object.defineProperties(write(4), {
      payload: { enumerable: false },
      path: { enumerable: false },
      type: { enumerable: false },
      toJSON: { value: replace, enumerable: true },
    });
    expect(engine.preview([command]).changes).toEqual({ x: 4, y: 8 });
    expect(engine.withPreview([command], (_, change) => change.changes)).toEqual({ x: 4, y: 8 });
    expect(engine.dispatch(command).changes).toEqual({ x: 4, y: 8 });
    command.payload = 5;
    expect(engine.batch((send) => send(command)).changes).toEqual({ x: 5, y: 10 });
    expect(replace).not.toHaveBeenCalled();
  } finally {
    engine.destroy();
  }
});

it('omits undefined optional command fields and keeps explicit metadata removals', () => {
  const engine = new WtEngine();
  try {
    engine.compile(schema);
    const set = Object.assign(write(4), { origin: undefined });
    expect(engine.execute([set]).changes.y).toBe(8);
    const reset = { type: CommandType.Reset, path: 'x', payload: { scope: undefined, mode: undefined } } as const;
    expect(engine.batch((send) => send(reset)).changes.y).toBe(2);
    engine.dispatch({ type: CommandType.AppendItem, path: 'rows', payload: undefined });
    expect(engine.getCollectionRows('rows')).toHaveLength(1);
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'y', payload: { rule: undefined } });
    expect(engine.isComputedField('y')).toBe(false);
  } finally {
    engine.destroy();
  }
});

it('rejects malformed public commands before encoding them', () => {
  const engine = new WtEngine();
  try {
    engine.compile(schema);
    const state = engine.exportState();
    const commands: unknown[] = [
      { path: 'x', value: 3 },
      { type: CommandType.RemoveItem, path: 'rows', rowKey: 'missing' },
      { type: CommandType.RemoveItem, path: 'rows', index: NaN },
      { ...write(3), path: undefined },
      { ...write(3), type: undefined },
      { ...write(3), origin: Infinity },
    ];
    for (const command of commands) {
      expect(() => engine.dispatch(command as ActionCommand)).toThrow(
        expect.objectContaining({ code: 'WT_INVALID_COMMAND' }),
      );
      expect(engine.exportState()).toEqual(state);
    }
  } finally {
    engine.destroy();
  }
});

it('keeps empty row and visibility queries available across disposal', () => {
  const engine = new WtEngine();
  for (let pass = 0; pass < 2; pass++) {
    expect(engine.getVisibilityError('unknown')).toBeUndefined();
    expect(engine.exportCollectionRows()).toEqual({});
    expect(engine.getCollectionRows('rows')).toEqual([]);
    for (const read of [
      () => engine.batch(() => {}),
      () => engine.preview([]),
      () => engine.withPreview([], () => 0),
      () => engine.getPresentationRows('rows'),
      () => engine.evaluateVisibility(),
      () => engine.explain('x'),
      () => engine.exportState(),
    ]) {
      expect(read).toThrow(expect.objectContaining({ code: 'WT_ENGINE_NOT_COMPILED' }));
    }
    engine.compile(schema);
    expect(engine.getVisibilityError('unknown')).toBeUndefined();
    engine.destroy();
  }
});

it('captures transaction identity before callbacks and rolls back caught nested execute failures', () => {
  const clock = vi.fn(() => 100);
  const idGenerator = vi.fn(() => 'outer');
  const engine = new WtEngine({ clock, idGenerator });
  try {
    engine.compile(schema);
    expect(clock).not.toHaveBeenCalled();
    const identity = { transactionId: 'outer', timestamp: 100 };
    const result = engine.batch(() => {
      clock.mockReturnValue(200);
      expect(engine.dispatch(write(5))).toMatchObject(identity);
      expect(engine.batch((send) => send(write(6)))).toMatchObject(identity);
      expect(() => engine.execute([write(7), { ...write(8), path: 'missing' }])).toThrow();
    });
    expect(result).toMatchObject({ ...identity, changes: { x: 6, y: 12 } });
    expect(idGenerator).toHaveBeenCalledTimes(1);
  } finally {
    engine.destroy();
  }
});

it.each(['clock', 'idGenerator'])('rejects a throwing %s before accepting writes', (option) => {
  const engine = new WtEngine();
  try {
    engine.compile(schema);
    const before = engine.exportState();
    const fail = () => {
      throw new Error(option);
    };
    engine.updateRuntimeCallbacks({ [option]: fail });
    const callback = vi.fn();
    expect(() => engine.dispatch(write(5))).toThrow(option);
    expect(() => engine.batch(callback)).toThrow(option);
    expect(callback).not.toHaveBeenCalled();
    expect(engine.exportState()).toEqual(before);
    engine.updateRuntimeCallbacks({});
    expect(engine.dispatch(write(6)).changes.y).toBe(12);
  } finally {
    engine.destroy();
  }
});

it.each([false, true])('removes a stable key exactly once with command derivation set to %s', (derive) => {
  const engine = new WtEngine();
  const observed: ActionCommand[] = [];
  try {
    if (derive) {
      engine.registerPlugin({
        name: 'record',
        init() {},
        onDestroy() {},
        deriveCommands(command) {
          observed.push(command);
          return [];
        },
      });
    }
    engine.compile(schema);
    engine.appendItem('rows');
    engine.appendItem('rows');
    const [first, second] = engine.getCollectionRows('rows');
    observed.length = 0;
    const listener = vi.fn();
    engine.subscribe(listener);
    engine.removeItemByKey('rows', second.key);
    const revision = engine.getSchemaRevision();
    engine.removeItemByKey('rows', second.key);
    engine.removeItemByKey('rows', '');
    engine.removeItemByKey('rows[bad]', first.key);
    expect(engine.getSchemaRevision()).toBe(revision);
    expect(engine.getCollectionRows('rows')).toEqual([first]);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observed).toEqual(derive ? [{ type: CommandType.RemoveItem, path: 'rows', index: second.index }] : []);
  } finally {
    engine.destroy();
  }
});
