import { describe, expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  ValidationRuleName,
  WtValidation,
  type EngineValue,
} from '../src';
import { getAdapterSnapshot, rebindOwnedHistory, subscribeAdapter, type AdapterEvent } from '../src/adapter';
import { metadata, rejected, setup } from './structured-fixtures';

const set = (path: string, payload: EngineValue) => ({ type: CommandType.SetValue, path, payload }) as const;
const required = { rule: ValidationRuleName.Required, message: 'Missing' };
const schema = { x: { value: 1, validations: [required] }, y: { value: 5 } };
const draft = { text: '0.', message: 'Incomplete' };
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
    expect(() => subscribeAdapter(engine, null as unknown as () => void)).toThrow(rejected('listener'));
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
    for (const failure of errors) expect(failure).toMatchObject({ code: ErrorCode.ReentrantTransaction });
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
