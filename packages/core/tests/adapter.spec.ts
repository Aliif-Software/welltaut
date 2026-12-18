import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  importStructuredData,
  type ChangeSet,
  type EngineValue,
} from '../src';
import {
  getAdapterSnapshot,
  rebindOwnedHistory,
  subscribeAdapter,
  subscribeToDraftChanges,
  type AdapterEvent,
} from '../src/adapter';
import { previewMutation } from '../src/core/errors';
import { metadata, patch, rejected, rows, setup } from './structured-fixtures';

const set = (path: string, payload: EngineValue) =>
  ({ type: CommandType.SetValue, path, payload }) as const;
const required = { rule: ValidationRuleName.Required, message: 'Missing' };
const schema = { x: { value: 1, validations: [required] }, y: { value: 5 } };
const draft = { text: '0.', message: 'Incomplete' };
const zero = { version: 0, state: 0, schema: 0, validation: 0, draft: 0 };
const fieldPaths = Symbol.for('welltaut.adapter.fields.v1');

describe('committed adapter snapshots', () => {
  it('routes bare metadata edits by declaration, including mixed commits and nested savepoints', () => {
    const engine = setup({ x: { value: 1 }, y: { value: 2 }, z: { value: 3 }, other: {} });
    const events: AdapterEvent[] = [];
    const stop = subscribeAdapter(engine, (event) => events.push(event));
    const values = vi.fn();
    engine.subscribe(values);
    try {
      engine.dispatch(metadata('x', { validations: [required] }));
      expect(values).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      const selected = Reflect.get(events[0] ?? {}, fieldPaths);
      expect(selected).toEqual(['x']);
      expect(Object.isFrozen(selected)).toBe(true);

      engine.batch((send) => {
        send(metadata('x', { validations: [] }));
        engine.batch((inner) => inner(metadata('y', { rule: 'x + 1' })));
        expect(() =>
          engine.batch((inner) => {
            inner(metadata('other', { validations: [required] }));
            throw new Error('discard inner');
          }),
        ).toThrow('discard inner');
        send(metadata('x', { validations: [required] }));
        send(set('z', 4));
        expect(events).toHaveLength(1);
      });
      expect(values).toHaveBeenCalledTimes(1);
      expect(events).toHaveLength(2);
      expect(Reflect.get(events[1] ?? {}, fieldPaths)).toEqual(['x', 'y', 'z']);
      expect(selected).toEqual(['x']);

      expect(() =>
        engine.batch((send) => {
          send(metadata('other', { validations: [required] }));
          throw new Error('discard outer');
        }),
      ).toThrow('discard outer');
      engine.dispatch(metadata('z', { validations: [required] }));
      expect(events).toHaveLength(3);
      expect(Reflect.get(events[2] ?? {}, fieldPaths)).toEqual(['z']);
    } finally {
      stop();
      engine.destroy();
    }
  });

  it('includes valueless row declarations for a bare subscriber added mid-batch', () => {
    const engine = setup({ x: {}, items: { collection: { itemSchema: { note: {} } } } });
    const paths: unknown[] = [];
    let stop: (() => void) | undefined;
    try {
      engine.batch((send) => {
        send(metadata('x', { validations: [required] }));
        engine.batch((inner) => inner({ type: CommandType.AppendItem, path: 'items' }));
        expect(() =>
          engine.batch((inner) => {
            inner({ type: CommandType.AppendItem, path: 'items' });
            throw new Error('discard row');
          }),
        ).toThrow('discard row');
        stop = subscribeAdapter(engine, (event) => paths.push(Reflect.get(event, fieldPaths)));
      });
      expect(paths).toEqual([['x', 'items[0].note']]);
      engine.dispatch({ type: CommandType.RemoveItem, path: 'items', index: 0 });
      expect(paths).toEqual([['x', 'items[0].note'], ['items[0].note']]);
    } finally {
      stop?.();
      engine.destroy();
    }
  });

  it('keeps whole-form invalidation for bare compilation and full state restore', () => {
    const engine = setup(schema);
    const saved = engine.exportState();
    const paths: unknown[] = [];
    const stop = subscribeAdapter(engine, (event) => paths.push(Reflect.get(event, fieldPaths)));
    try {
      engine.compile(schema);
      engine.dispatch(set('x', 2));
      engine.importState(saved);
      expect(paths).toEqual([undefined, ['x'], undefined]);
    } finally {
      stop();
      engine.destroy();
    }
  });

  it.each([true, false])(
    'only publishes surviving validators that change the restored result (valid before rollback: %s)',
    (valid) => {
      const engine = setup({ x: { value: 1, validations: [{ rule: 'check', message: 'Bad' }] } });
      const validation = new WtValidation(engine);
      validation.registerValidator('check', () => valid);
      const bare = getAdapterSnapshot(engine);
      const paired = getAdapterSnapshot(engine, validation);
      const log: string[] = [];
      subscribeAdapter(engine, () => log.push('bare'));
      subscribeAdapter(engine, () => log.push('paired'), validation);
      validation.subscribeToValidations(() => log.push('results'));
      validation.subscribeToValidationStatus(() => log.push('status'));
      engine.subscribe(() => log.push('engine'));
      try {
        expect(() =>
          engine.batch((send) => {
            send(set('x', 2));
            validation.registerValidator('check', (value) => value === 1);
            expect(log).toEqual([]);
            throw new Error('abort');
          }),
        ).toThrow('abort');
        expect(validation.validateField('x').valid).toBe(true);
        expect(validation.validateFieldValue('x', 2).valid).toBe(false);
        expect(log).toEqual(valid ? [] : ['paired', 'results', 'status']);
        expect(getAdapterSnapshot(engine)).toBe(bare);
        const after = getAdapterSnapshot(engine, validation);
        if (valid) expect(after).toBe(paired);
        else expect(after).toEqual({ ...paired, validation: paired.validation + 1 });
      } finally {
        engine.destroy();
      }
    },
  );

  it('tracks unobserved publications and closes a read/subscribe gap by rereading', () => {
    const engine = new WtEngine();
    const first = new WtValidation(engine);
    const empty = getAdapterSnapshot(engine, first);
    expect(empty).toStrictEqual(zero);
    expect(empty).not.toBe(getAdapterSnapshot(engine));
    expect(Object.isFrozen(empty)).toBe(true);
    engine.compile(schema);
    const bare = getAdapterSnapshot(engine);
    const before = getAdapterSnapshot(engine, first);
    expect(bare).toStrictEqual({ ...zero, version: 1, state: 1, schema: 1 });
    expect(before).toStrictEqual({ ...bare, validation: 1, draft: 1 });
    const second = new WtValidation(engine);
    const pair = getAdapterSnapshot(engine, second);
    expect(pair).toStrictEqual(bare);
    expect(pair).not.toBe(bare);
    expect(getAdapterSnapshot(setup(schema))).not.toBe(bare);
    const untouched = first.getFieldSlice('y');
    first.setDraft('x', draft);
    const notify = vi.fn();
    const stop = subscribeAdapter(engine, notify, first);
    const after = getAdapterSnapshot(engine, first);
    expect(notify).not.toHaveBeenCalled();
    expect(after).toStrictEqual({ ...before, validation: 2, draft: 2 });
    expect(getAdapterSnapshot(engine, first)).toBe(after);
    expect(getAdapterSnapshot(engine, second)).toBe(pair);
    expect(getAdapterSnapshot(engine)).toBe(bare);
    first.setDraft('x', draft);
    expect(getAdapterSnapshot(engine, first)).toBe(after);
    first.setDraft('x', { ...draft, text: '1.' });
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      compiled: false,
      draftChange: { kind: 'edit', path: 'x' },
      snapshot: { ...after, draft: 3 },
    });
    stop();
    stop();
    engine.dispatch(metadata('x', { validations: [] }));
    expect(getAdapterSnapshot(engine)).toStrictEqual({ ...bare, version: 2, schema: 2 });
    expect(first.getFieldSlice('y')).toBe(untouched);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(empty).toStrictEqual(zero);
  });

  it('exposes only committed snapshots across savepoints, rejected operations and both projections', () => {
    const engine = setup(schema);
    const validation = new WtValidation(engine);
    const before = getAdapterSnapshot(engine, validation);
    const bare = getAdapterSnapshot(engine);
    const slice = validation.getFieldSlice('x');
    const listener = vi.fn();
    const stop = subscribeAdapter(engine, listener, validation);
    function unchanged() {
      expect(getAdapterSnapshot(engine, validation)).toBe(before);
      expect(getAdapterSnapshot(engine)).toBe(bare);
      expect(listener).not.toHaveBeenCalled();
    }
    function preview() {
      unchanged();
      expect(stop).toThrow(rejected(previewMutation));
      expect(() => subscribeAdapter(engine, listener)).toThrow(rejected(previewMutation));
    }
    engine.preview([set('x', 2)]);
    engine.withPreview([set('x', 3)], preview);
    validation.withPreview([set('x', 4)], preview);
    expect(() =>
      validation.withPreview([], () => {
        unchanged();
        throw new Error('project');
      }),
    ).toThrow('project');
    expect(() => engine.compile({ x: { rule: 'x + 1' } })).toThrow();
    expect(() => importStructuredData(engine, { bogus: 1 }, patch)).toThrow();
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(set('x', 6));
        validation.getFieldSlice('x');
        unchanged();
        throw new Error('abort');
      }),
    ).toThrow('abort');
    unchanged();
    expect(validation.getFieldSlice('x')).toBe(slice);
    engine.batch((dispatch) => {
      dispatch(set('x', 7));
      expect(() =>
        engine.batch((inner) => {
          inner(metadata('y', { validations: [required] }));
          inner(set('x', 8));
          unchanged();
          throw new Error('inner');
        }),
      ).toThrow('inner');
      engine.batch((inner) => {
        inner(set('x', 9));
      });
      unchanged();
    });
    expect(listener).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        snapshot: { ...before, version: 2, state: 2, draft: 1, validation: 1 },
      }),
    );
    expect(validation.getFieldSlice('x').value).toBe(9);
    stop();
  });

  it('installs all owner clocks, results, editor resets and history before the first observer', () => {
    const engine = setup(schema);
    const first = new WtValidation(engine);
    const second = new WtValidation(engine);
    const history = new EngineHistory(engine);
    history.attach();
    second.setDraft('x', draft);
    const log: string[] = [];
    const events: AdapterEvent[] = [];
    const observations: unknown[] = [];
    const values: ChangeSet[] = [];
    const read = () => ({
      undo: history.getSnapshot().canUndo,
      redo: history.getSnapshot().canRedo,
      drafts: second.getDrafts().size,
      valid: first.getValidationStatus().valid,
      other: getAdapterSnapshot(engine, second),
    });
    subscribeAdapter(
      engine,
      (event) => {
        log.push('first');
        events.push(event);
        observations.push(read());
      },
      first,
    );
    subscribeAdapter(engine, () => log.push('bare'));
    subscribeAdapter(engine, () => log.push('second'), second);
    first.subscribeToValidations(() => log.push('results'));
    first.subscribeToValidationStatus(() => log.push('status'));
    subscribeToDraftChanges(first, () => log.push('draft'));
    history.subscribe(() => log.push('history'));
    engine.subscribe((change) => {
      log.push('engine');
      values.push(change);
    });
    engine.subscribeToCompiles(() => log.push('compile'));
    log.length = 0;
    const change = engine.execute([set('x', ''), set('y', 6)]);
    expect(log.slice(0, 3)).toEqual(['first', 'bare', 'second']);
    expect(log.filter((entry) => entry !== 'history')).toEqual([
      'first',
      'bare',
      'second',
      'results',
      'status',
      'draft',
      'engine',
    ]);
    expect(observations[0]).toStrictEqual(read());
    expect(observations[0]).toMatchObject({ undo: true, redo: false, drafts: 0, valid: false });
    expect(events[0]?.changeSet).toBe(change);
    expect(values[0]).toBe(change);
    expect(events[0]?.snapshot).toBe(getAdapterSnapshot(engine, first));
    const reset = events[0]?.draftChange;
    expect(reset?.kind).toBe('reset');
    if (reset?.kind !== 'reset' || !reset.paths) throw new Error('Missing editor reset');
    expect([...reset.paths].sort()).toEqual(['x', 'y']);
    expect(Reflect.get(reset.paths, 'add')).toBeUndefined();
    for (const item of [events[0], change, reset, reset.paths])
      expect(Object.isFrozen(item)).toBe(true);
    expect(history.undo()).toBe(true);
    expect(observations[1]).toStrictEqual(read());
    expect(observations[1]).toMatchObject({ undo: false, redo: true, valid: true });
    expect(history.redo()).toBe(true);
    expect(observations[2]).toStrictEqual(read());
    log.length = 0;
    engine.compile(schema);
    expect(log.slice(0, 3)).toEqual(['first', 'bare', 'second']);
    expect(log.at(-1)).toBe('compile');
    expect(observations[3]).toStrictEqual(read());
    expect(events[3]).toStrictEqual({
      compiled: true,
      draftChange: { kind: 'reset' },
      snapshot: getAdapterSnapshot(engine, first),
    });
    expect(values).toHaveLength(3);
  });

  it('distinguishes silent metadata, same-value editor reset, structured updates and state import', () => {
    const engine = setup(schema);
    const validation = new WtValidation(engine);
    const events: AdapterEvent[] = [];
    const bare = vi.fn();
    const values = vi.fn();
    engine.subscribe(values);
    subscribeAdapter(engine, bare);
    subscribeAdapter(engine, (event) => events.push(event), validation);
    engine.execute([]);
    expect(events).toHaveLength(0);
    engine.dispatch(set('x', 1));
    expect(events[0]).toMatchObject({ snapshot: { version: 1, validation: 0, draft: 1 } });
    expect(bare).not.toHaveBeenCalled();
    engine.dispatch(metadata('x', { validations: [] }));
    expect(events[1]).toMatchObject({
      snapshot: { version: 2, schema: 2, state: 1, validation: 1, draft: 2 },
      draftChange: { kind: 'reset', schemaOnly: true },
    });
    engine.importState(engine.exportState());
    expect(events[2]?.draftChange).toStrictEqual({ kind: 'reset' });
    expect(events[2]?.snapshot).toMatchObject({ version: 2, validation: 1, draft: 3 });
    expect(events.every((e) => !Object.hasOwn(e, 'changeSet'))).toBe(true);
    expect(values).not.toHaveBeenCalled();
    expect(bare).toHaveBeenCalledTimes(1);
    importStructuredData(engine, { x: 2 }, patch);
    expect(events[3]?.snapshot).toMatchObject({ state: 2, version: 3, validation: 2, draft: 4 });
    const state = engine.exportState();
    engine.importState({ ...state, values: { ...state.values, y: 3 } });
    expect(events[4]?.draftChange).toStrictEqual({ kind: 'reset' });
    expect(events[4]?.snapshot).toMatchObject({ state: 3, version: 4, validation: 3, draft: 5 });
    expect(values).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(5);
  });

  it('resets the editor without advancing schema for an identical metadata write', () => {
    const engine = setup(schema);
    const validation = new WtValidation(engine);
    const first = getAdapterSnapshot(engine);
    const events: AdapterEvent[] = [];
    subscribeAdapter(engine, (event) => events.push(event), validation);
    validation.setDraft('x', draft);
    engine.dispatch(metadata('x', { validations: [required] }));
    expect(getAdapterSnapshot(engine)).toBe(first);
    expect(events[1]?.snapshot).toStrictEqual({ ...first, draft: 2, validation: 2 });
    expect(validation.getDrafts().size).toBe(0);
    engine.dispatch(metadata('x', { value: 1 }));
    expect(events[2]?.snapshot).toStrictEqual({ ...first, draft: 3, validation: 2 });
    expect(events).toHaveLength(3);
  });

  it('keeps the raw patch revision separate from committed schema invalidation across savepoints', () => {
    const engine = setup(schema);
    const before = engine.getSchemaRevision();
    const initial = getAdapterSnapshot(engine);
    const observe = vi.fn();
    subscribeAdapter(engine, observe);
    const unchanged = metadata('x', { validations: [required] });
    engine.batch((send) => {
      send(unchanged);
      engine.batch((inner) => inner(unchanged));
      expect(engine.getSchemaRevision()).toBe(before + 2);
      expect(getAdapterSnapshot(engine)).toBe(initial);
    });
    expect(engine.getSchemaRevision()).toBe(before + 2);
    expect(getAdapterSnapshot(engine)).toBe(initial);
    expect(observe).not.toHaveBeenCalled();
    engine.withPreview([unchanged], () => {
      expect(getAdapterSnapshot(engine)).toBe(initial);
    });
    expect(engine.getSchemaRevision()).toBe(before + 2);
    engine.batch((send) => {
      expect(() =>
        engine.batch((inner) => {
          inner(unchanged);
          throw new Error('discard patch');
        }),
      ).toThrow('discard patch');
      send(unchanged);
      send(metadata('y', { rule: 'x + 4' }));
    });
    expect(engine.getSchemaRevision()).toBe(before + 4);
    expect(getAdapterSnapshot(engine)).toEqual({
      ...initial,
      version: initial.version + 1,
      schema: initial.schema + 1,
    });
    expect(observe).toHaveBeenCalledTimes(1);
  });

  it('rechecks an unchanged position rule after a sibling creates the missing ancestor', () => {
    const path = 'items[0].children[0].lines[0].a';
    const field = { rule: '$parent.position' };
    const engine = setup({
      [path]: field,
      items: rows({ children: rows({ lines: rows({ a: {}, b: {} }) }) }),
    });
    engine.dispatch(metadata('items[0].children[0].lines[0].b', { value: 42 }));
    const before = getAdapterSnapshot(engine);
    const events: AdapterEvent[] = [];
    subscribeAdapter(engine, (event) => events.push(event));
    const change = engine.dispatch(metadata(path, field));
    expect(engine.explain(path).value).toBe(0);
    expect(change.changes[path]).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]?.changeSet).toBe(change);
    expect(getAdapterSnapshot(engine)).toEqual({
      ...before,
      state: before.state + 1,
      version: before.version + 1,
    });
  });

  it('publishes net moves of empty rows and skips inverse, failed and unchanged moves', () => {
    const engine = setup({ items: rows({}) });
    const validation = new WtValidation(engine);
    engine.appendItem('items');
    engine.appendItem('items');
    const key = engine.getCollectionRows('items')[1]?.key;
    if (!key) throw new Error('Missing row');
    const initial = getAdapterSnapshot(engine, validation);
    const listener = vi.fn();
    subscribeAdapter(engine, listener, validation);
    const move = { type: CommandType.MoveItem, path: 'items', rowKey: key, toPosition: 0 } as const;
    engine.execute([move, { ...move, toPosition: 1 }]);
    engine.moveItemByKey('items', key, 1);
    expect(() => engine.moveItemByKey('items', key, 10)).toThrow();
    expect(getAdapterSnapshot(engine, validation)).toBe(initial);
    engine.dispatch(move);
    expect(listener).toHaveBeenCalledExactlyOnceWith({
      snapshot: {
        ...initial,
        version: initial.version + 1,
        state: initial.state + 1,
        validation: initial.validation + 1,
      },
      compiled: false,
      changeSet: expect.objectContaining({ orderChangedPaths: ['items'] }),
    });
  });
});

describe('adapter delivery', () => {
  it('validates owner, listener and disposed sources and stops only the selected owner', () => {
    const engine = setup(schema);
    const validation = new WtValidation(engine);
    const other = setup(schema);
    const bare = vi.fn();
    const paired = vi.fn();
    const terminal = vi.fn();
    validation.subscribeToValidationStatus(terminal);
    expect(() => getAdapterSnapshot(other, validation)).toThrow(rejected('owner'));
    expect(() => subscribeAdapter(other, paired, validation)).toThrow(rejected('owner'));
    expect(() => subscribeAdapter(engine, null as unknown as () => void)).toThrow(
      rejected('listener'),
    );
    const stop = subscribeAdapter(engine, () => validation.destroy(), validation);
    subscribeAdapter(engine, paired, validation);
    subscribeAdapter(engine, bare);
    engine.dispatch(set('x', 2));
    expect(paired).not.toHaveBeenCalled();
    expect(terminal).toHaveBeenCalledTimes(1);
    expect(() => getAdapterSnapshot(engine, validation)).toThrow(rejected('disposed'));
    expect(() => subscribeAdapter(engine, paired, validation)).toThrow(rejected('disposed'));
    stop();
    stop();
    subscribeAdapter(engine, () => engine.destroy());
    const late = subscribeAdapter(engine, paired);
    engine.dispatch(set('x', 3));
    expect(bare).toHaveBeenCalledTimes(2);
    expect(paired).not.toHaveBeenCalled();
    expect(() => getAdapterSnapshot(engine)).toThrow(rejected('disposed'));
    expect(() => subscribeAdapter(engine, paired)).toThrow(rejected('disposed'));
    late();
    late();
  });

  it('takes a registration snapshot, isolates failing callbacks and drains only surviving commands FIFO', () => {
    const error = vi.fn(() => {
      throw new Error('logger');
    });
    const queued = vi.fn();
    const engine = setup(schema, {
      logger: { error },
      onQueuedDispatchError: queued,
      maxReentrantQueueDepth: 3,
    });
    const validation = new WtValidation(engine);
    const history = new EngineHistory(engine);
    history.attach();
    const state = engine.exportState();
    const deliveries: string[] = [];
    const errors: unknown[] = [];
    const references: boolean[] = [];
    const duplicate = (event: AdapterEvent) => deliveries.push('d' + event.snapshot.version);
    let remove = () => {};
    subscribeAdapter(
      engine,
      (event) => {
        references.push(getAdapterSnapshot(engine, validation) === event.snapshot);
        deliveries.push('a' + event.snapshot.version);
        if (event.snapshot.version !== 2) return;
        remove();
        subscribeAdapter(engine, duplicate);
        for (const attempt of [
          () => engine.batch(() => {}),
          () => engine.importState(state),
          () => rebindOwnedHistory(history, setup(schema), 'replace'),
          () => validation.registerValidator('positive', () => true),
          () => validation.setDraft('x', draft),
        ]) {
          try {
            attempt();
          } catch (failure) {
            errors.push(failure);
          }
        }
        engine.dispatch(set('x', 3));
      },
      validation,
    );
    subscribeAdapter(engine, (event) => {
      if (event.snapshot.version !== 2) return;
      engine.dispatch(set('x', 99));
      throw new Error('listener');
    });
    remove = subscribeAdapter(engine, duplicate);
    subscribeAdapter(engine, duplicate);
    subscribeAdapter(engine, (event) => {
      if (event.snapshot.version !== 2) return;
      engine.dispatch({ type: CommandType.RemoveItem, path: 'missing', index: 0 });
      engine.dispatch(set('x', 4));
      try {
        engine.dispatch(set('x', 5));
      } catch (failure) {
        errors.push(failure);
      }
    });
    engine.subscribe((change) => deliveries.push('v' + String(change.changes.x)));
    engine.dispatch(set('x', 2));
    expect(errors).toHaveLength(6);
    for (const failure of errors)
      expect(failure).toMatchObject({ code: ErrorCode.ReentrantTransaction });
    expect(references).toEqual([true, true, true]);
    expect(deliveries).toEqual(['a2', 'd2', 'v2', 'a3', 'd3', 'd3', 'v3', 'a4', 'd4', 'd4', 'v4']);
    expect(queued).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(validation.getFieldSlice('x').value).toBe(4);
  });

  it('restores schemaRevision before rollback observers fire, isolates batched drafts, and defers async destroy in a batch', () => {
    const engine = setup({
      show: { value: false },
      x: { value: 1, visibility: { rule: 'show', onHide: HiddenValueBehavior.Preserve } },
      y: { value: 2, validations: [{ rule: 'check', message: 'Bad' }] },
      z: { value: 3 },
    });
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    service.registerAsyncValidator('z', async ({ path }) => ({ path, valid: true }));
    validation.registerValidator('check', () => true);

    const events: AdapterEvent[] = [];
    subscribeAdapter(engine, (event) => events.push(event), validation);

    // Batched multi-path draft edits and value + draft edits must not falsely reset draft-edited paths.
    engine.batch((dispatch) => {
      dispatch(set('y', 10));
      validation.setDraft('z', draft);
    });
    expect(events.at(-1)?.draftChange).toMatchObject({ kind: 'reset' });
    const resetEvent = events.at(-1)?.draftChange;
    if (resetEvent?.kind === 'reset' && resetEvent.paths) {
      expect(resetEvent.paths.has('y')).toBe(true);
      expect(resetEvent.paths.has('z')).toBe(false);
    }
    expect(validation.getFieldSlice('z').draft).toEqual(draft);

    events.length = 0;
    engine.batch(() => {
      validation.setDraft('y', draft);
      validation.setDraft('z', { text: '2.', message: 'Still incomplete' });
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.draftChange).toBeUndefined();
    expect(validation.getFieldSlice('y').draft).toEqual(draft);
    expect(validation.getFieldSlice('z').draft?.text).toBe('2.');

    // Staged draft on a field that flips visible -> hidden within one batch must not commit.
    engine.batch((dispatch) => {
      dispatch(set('show', true));
      validation.setDraft('x', draft);
      dispatch(set('show', false));
    });
    expect(validation.getDrafts().has('x')).toBe(false);
    engine.dispatch(set('show', true));
    expect(validation.getFieldSlice('x').draft).toBeUndefined();

    // AsyncValidationService.destroy() inside a rolled-back batch keeps the service intact.
    expect(() =>
      engine.batch(() => {
        service.destroy();
        throw new Error('rollback-destroy');
      }),
    ).toThrow('rollback-destroy');
    expect(validation.getValidationStatus({}).ready).toBe(false);

    // Rollback restores schemaRevision before onRollback observers run.
    const revBefore = engine.getSchemaRevision();
    let queuedPatch = false;
    const stop = subscribeAdapter(
      engine,
      () => {
        if (!queuedPatch) {
          queuedPatch = true;
          engine.dispatch(metadata('z', { value: 99 }));
        }
      },
      validation,
    );
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(metadata('y', { value: 20 }));
        validation.registerValidator('check', () => false);
        throw new Error('rollback-validator');
      }),
    ).toThrow('rollback-validator');
    stop();
    expect(queuedPatch).toBe(true);
    expect(engine.getSchemaRevision()).toBe(revBefore + 1);
    engine.destroy();
  });
});
