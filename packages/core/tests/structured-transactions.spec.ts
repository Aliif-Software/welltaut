import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  EngineHistory,
  ErrorCode,
  ResetScope,
  WtEngine,
  WtValidation,
  importStructuredData,
  toStructuredData,
  type ActionCommand,
  type WtPlugin,
} from '../src';
import { StateVersion } from '../src/core/state-version';
import { metadata, patch, rejected, replace, rows, setup } from './structured-fixtures';

const list = rows({ x: {}, children: rows({ name: {} }) });
const item = 'items[0].x';
const data = { items: [{ x: 3 }] };
const subscribe = (engine: WtEngine, deriveCommands: NonNullable<WtPlugin['deriveCommands']>) =>
  engine.registerPlugin({ name: 'project', init() {}, onDestroy() {}, deriveCommands });

describe('global retirement plan', () => {
  for (const [grow, shrink] of [
    ['a', 'z'],
    ['z', 'a'],
  ] as const) {
    it(`retires all regions before allocating ${grow} at the total cap`, () => {
      const engine = setup({ a: list, z: list, other: rows({}) }, { maxTotalCollectionRows: 5 });
      importStructuredData(
        engine,
        { [grow]: [{}], [shrink]: [{ children: [{}, {}] }], other: [{}] },
        replace,
      );
      const fixed = engine.getCollectionRows('other');
      const commands: ActionCommand[] = [];
      subscribe(engine, (command) => {
        commands.push(command);
        return [];
      });
      const payload = { [grow]: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }], [shrink]: [] };
      importStructuredData(engine, payload, patch);
      expect(engine.getCollectionRows('other')).toBe(fixed);
      expect(toStructuredData(engine)).toStrictEqual({ ...payload, other: [{}] });
      expect(commands.slice(0, 2).map((c) => [c.type, c.path])).toEqual([
        [CommandType.RemoveItem, 'a'],
        [CommandType.RemoveItem, 'z'],
      ]);
      expect(commands.every((c) => c.origin === CommandOrigin.System)).toBe(true);
      const before = engine.exportState();
      commands.length = 0;
      for (const invalid of [{ [shrink]: [{}] }, { [grow]: [{ children: [{}, {}, {}, {}] }] }]) {
        expect(() => importStructuredData(engine, invalid, patch)).toThrowError(
          expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }),
        );
        expect(commands).toEqual([]);
        expect(engine.exportState()).toEqual(before);
      }
    });
  }

  it('enforces per-collection and slot limits and retires sparse rows in reverse presentation order', () => {
    const engine = setup({ items: list }, { maxCollectionRows: 3, maxCollectionIndex: 8 });
    engine.importState({
      version: StateVersion.Legacy,
      values: {},
      errors: {},
      rowKeys: {
        items: [
          { key: 'a', index: 0 },
          { key: 'b', index: 3 },
          { key: 'c', index: 8 },
        ],
      },
    });
    engine.moveItemByKey('items', 'c', 0);
    const order: number[] = [];
    subscribe(engine, (c) => {
      if (c.type === CommandType.RemoveItem) order.push(c.index);
      return [];
    });
    expect(() => importStructuredData(engine, { items: [{}, {}, {}, {}] }, patch)).toThrowError(
      expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }),
    );
    expect(order).toEqual([]);
    importStructuredData(engine, data, patch);
    expect(order).toEqual([3, 0, 8]);
    const limited = setup({ items: list }, { maxCollectionIndex: 1 });
    importStructuredData(limited, { items: [{}, {}] }, patch);
    expect(() => importStructuredData(limited, { items: [{}, {}, {}] }, patch)).toThrowError(
      expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }),
    );
  });
});

describe('derivation and identity isolation', () => {
  const schema = { a: {}, items: list, other: rows({}), z: {}, out: {} };
  for (const [trigger, conflict] of [
    ['a', metadata('z', { rule: '1' })],
    ['z', metadata('a', { rule: '1' })],
    ['z', metadata(item, { value: 3 })],
    ['z', { type: CommandType.SetValue, path: 'a', payload: 2 }],
    ['a', { type: CommandType.Delete, path: 'z' }],
    ['z', { type: CommandType.AppendItem, path: 'items' }],
    ['z', { type: CommandType.RemoveItem, path: 'items', index: 0 }],
    ['z', { type: CommandType.Reset, path: 'items[0]', payload: { scope: ResetScope.Subtree } }],
    ['z', { type: CommandType.AppendItem, path: 'items[0].children' }],
  ] as const) {
    it(`rejects ${conflict.type} on ${conflict.path} from ${trigger} and restores a caught savepoint`, () => {
      const engine = setup(schema);
      engine.appendItem('items', { x: 1 });
      const before = engine.exportState();
      const revision = engine.getSchemaRevision();
      const listing = engine.getPresentationRows('items');
      const history = new EngineHistory(engine);
      history.attach();
      const listener = vi.fn();
      engine.subscribe(listener);
      subscribe(engine, (command) => (command.path === trigger ? [conflict] : []));
      const attempt = () => importStructuredData(engine, { a: 1, ...data, z: 4 }, patch);
      expect(attempt).toThrowError(rejected('targetChanged'));
      expect(engine.exportState()).toEqual(before);
      expect(engine.getSchemaRevision()).toBe(revision);
      expect(engine.getPresentationRows('items')).toBe(listing);
      expect(history.depth()).toEqual({ undo: 0, redo: 0 });
      engine.batch((send) => {
        expect(attempt).toThrowError(rejected('targetChanged'));
        expect(listener).not.toHaveBeenCalled();
        send({ type: CommandType.SetValue, path: 'out', payload: 9 });
      });
      expect(listener).toHaveBeenCalledTimes(1);
      expect(engine.exportState()).toEqual({ ...before, values: { ...before.values, out: 9 } });
      importStructuredData(engine, data, patch);
      expect(engine.getCollectionRowKey('items', 0)).toBe('items#2');
    });
  }

  it('protects already allocated order and preserves unrelated business effects', () => {
    const engine = setup(schema);
    let conflict = true;
    subscribe(engine, (command) => {
      if (command.path !== 'z') return [];
      if (conflict)
        return [
          {
            type: CommandType.MoveItem,
            path: 'items',
            rowKey: engine.getCollectionRowKey('items', 0) ?? '',
            toPosition: 1,
          },
        ];
      return [
        { type: CommandType.SetValue, path: 'out', payload: 7 },
        { type: CommandType.AppendItem, path: 'other' },
      ];
    });
    expect(() => importStructuredData(engine, { items: [{}, {}], z: 1 }, patch)).toThrowError(
      rejected('targetChanged'),
    );
    conflict = false;
    importStructuredData(engine, { z: 1, ...data }, patch);
    expect(toStructuredData(engine)).toEqual({ ...data, z: 1, out: 7, other: [{}] });
  });

  it('does not let an unrelated derivation consume reserved capacity', () => {
    const engine = setup(schema, { maxTotalCollectionRows: 1 });
    subscribe(engine, (c) =>
      c.path === 'a' ? [{ type: CommandType.AppendItem, path: 'other' }] : [],
    );
    const before = engine.exportState();
    expect(() => importStructuredData(engine, { a: 1, ...data }, patch)).toThrowError(
      expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }),
    );
    expect(engine.exportState()).toEqual(before);
  });

  it('retires drafts and pending checks by identity only on successful commit', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    engine.compile(schema);
    importStructuredData(engine, data, replace);
    subscribe(engine, (c) => (c.path === 'z' ? [metadata(item, { rule: '4' })] : []));
    const draft = { text: '?', message: 'digits' };
    for (const path of [item, 'out']) {
      service.registerAsyncValidator(path, async ({ path }) => ({
        path,
        valid: false,
        message: 'stale',
      }));
      validation.setDraft(path, draft);
    }
    const pending = service.validateAsync(item, 3);
    const other = service.validateAsync('out', 8);
    const epoch = service.getPathEpoch(item);
    const untouched = service.getPathEpoch('out');
    const revision = validation.getValidationStatusRevision();
    const prior = engine.exportState();
    engine.preview([{ type: CommandType.RemoveItem, path: 'items', index: 0 }]);
    expect(() => importStructuredData(engine, { ...data, z: 1 }, patch)).toThrowError(
      rejected('targetChanged'),
    );
    expect(engine.exportState()).toEqual(prior);
    expect(validation.getValidationStatusRevision()).toBe(revision);
    expect(validation.getDrafts().get(item)).toEqual(draft);
    expect(service.getPathEpoch(item)).toBe(epoch);
    expect(validation.getValidationStatus().pendingPaths).toContain(item);
    engine.batch(() => {
      importStructuredData(engine, data, patch);
      expect(service.getPathEpoch(item)).toBe(epoch);
    });
    expect(validation.getDrafts().has(item)).toBe(false);
    expect(validation.getDrafts().get('out')).toEqual(draft);
    expect(service.getPathEpoch(item)).not.toBe(epoch);
    expect(service.getPathEpoch('out')).toBe(untouched);
    expect(validation.getValidationStatus().pendingPaths).toEqual(['out']);
    await Promise.allSettled([pending, other]);
    expect(service.getResolvedResults().map((result) => result.path)).toEqual(['out']);
    expect(service.getResolvedResults()[0]?.errors.some((error) => error.message === 'stale')).toBe(
      true,
    );
    engine.destroy();
  });
});
it('lets an in-flight check finish after a failed savepoint and rejects completions for retired keys', async () => {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  const service = new AsyncValidationService(validation, { debounceMs: 0 });
  engine.compile({ items: list, z: {} });
  importStructuredData(engine, data, replace);
  subscribe(engine, (c) => (c.path === 'z' ? [metadata(item, { rule: '7' })] : []));
  const signals: AbortSignal[] = [];
  let finish: () => void = () => {};
  service.registerAsyncValidator(item, async ({ path, signal }) => {
    signals.push(signal);
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return { path, valid: false, message: 'remote' };
  });
  const first = service.validateAsync(item, 3);
  await vi.waitFor(() => expect(signals.length).toBe(1));
  const before = engine.exportState();
  const epoch = service.getPathEpoch(item);
  engine.batch(() => {
    expect(() => importStructuredData(engine, { ...data, z: 4 }, patch)).toThrowError(
      rejected('targetChanged', '/items/0/x'),
    );
    expect(() =>
      engine.batch(() => {
        importStructuredData(engine, data, patch);
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
  });
  expect(engine.exportState()).toEqual(before);
  expect(service.getPathEpoch(item)).toBe(epoch);
  expect(signals[0]?.aborted).toBe(false);
  finish();
  await first;
  expect(service.getResolvedResults()[0]?.valid).toBe(false);
  const second = service.validateAsync(item, 3);
  await vi.waitFor(() => expect(signals.length).toBe(2));
  importStructuredData(engine, data, patch);
  expect(signals[1]?.aborted).toBe(true);
  finish();
  await second;
  await service.waitForPending();
  expect(service.getResolvedResults()).toEqual([]);
  expect(validation.getValidationStatus().pendingPaths).toEqual([]);
  engine.destroy();
});
it('checks the remaining safe row key sequence before retiring any keys', () => {
  const engine = setup({ items: list });
  engine.importState({
    version: StateVersion.Legacy,
    rowKeys: { items: [{ index: 5, key: 'legacy#' + (Number.MAX_SAFE_INTEGER - 1) }] },
    values: {},
    errors: {},
  });
  const sent = vi.fn(() => []);
  subscribe(engine, sent);
  const before = engine.exportState();
  expect(() => importStructuredData(engine, { items: [{ children: [{}] }] }, patch)).toThrowError(
    rejected(
      'resource',
      '/items/0/children',
      ErrorCode.CollectionLimitExceeded,
      'items[0].children',
    ),
  );
  expect(sent).not.toHaveBeenCalled();
  expect(engine.exportState()).toEqual(before);
  importStructuredData(engine, data, patch);
  expect(engine.getCollectionRowKey('items', 0)).toBe('items#' + Number.MAX_SAFE_INTEGER);
  sent.mockClear();
  expect(() => importStructuredData(engine, data, patch)).toThrowError(
    rejected('resource', '/items', ErrorCode.CollectionLimitExceeded),
  );
  expect(sent).not.toHaveBeenCalled();
  expect(toStructuredData(engine)).toEqual(data);
});

it('keeps the plan valid after a plugin rolls back an unrelated declaration', () => {
  const engine = setup({ items: list, before: {}, other: {} });
  subscribe(engine, (command) => {
    if (command.path === 'before') {
      expect(() =>
        engine.batch((send) => {
          send(metadata('other', { value: 2 }));
          throw new Error('cancel change');
        }),
      ).toThrow('cancel change');
    }
    return [];
  });
  const source = { before: 1, ...data };
  importStructuredData(engine, source, patch);
  expect(toStructuredData(engine)).toEqual(source);
});
it('rejects snapshot identity remapping during append before a plugin can claim the new key', () => {
  const engine = setup({ items: rows({}) });
  const before = engine.exportState();
  subscribe(engine, (command) => {
    if (command.type === CommandType.AppendItem)
      engine.importState({
        version: StateVersion.Legacy,
        rowKeys: { items: [{ index: 0, key: 'replacement' }] },
        values: {},
        errors: {},
      });
    return [];
  });
  expect(() => importStructuredData(engine, { items: [{}] }, patch)).toThrowError(
    rejected('targetChanged'),
  );
  expect(engine.exportState()).toEqual(before);
});
it('protects absent parents from derived writes before and after the presence step', () => {
  for (const trigger of ['a', 'z']) {
    const engine = setup({ [trigger]: {}, 'q.info.x': {}, untouched: {} });
    const before = engine.exportState();
    const publish = vi.fn();
    engine.subscribe(publish);
    subscribe(engine, (command) =>
      command.path === trigger
        ? [{ type: CommandType.SetValue, path: 'q.info.x', payload: 3 }]
        : [],
    );
    engine.batch((send) => {
      expect(() => importStructuredData(engine, { [trigger]: 1 }, replace)).toThrowError(
        rejected('targetChanged', '/q/info/x'),
      );
      expect(publish).not.toHaveBeenCalled();
      send({ type: CommandType.SetValue, path: 'untouched', payload: 4 });
    });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(engine.exportState()).toEqual({ ...before, values: { untouched: 4 } });
    importStructuredData(engine, { [trigger]: 1, q: { info: {} } }, replace);
    expect(toStructuredData(engine)).toEqual({ [trigger]: 1, q: { info: { x: 3 } } });
    engine.importState(engine.exportState());
  }
});

it('rejects a derived reset into a missing object in a newly appended row', () => {
  const engine = setup({ items: rows({ 'q.x': { value: 2 } }) });
  const before = engine.exportState();
  subscribe(engine, (command) =>
    command.type === CommandType.AppendItem
      ? [{ type: CommandType.Reset, path: 'items[0].q.x' }]
      : [],
  );
  expect(() => importStructuredData(engine, { items: [{}] }, patch)).toThrowError(
    rejected('targetChanged', '/items/0/q/x'),
  );
  expect(engine.exportState()).toEqual(before);
});
