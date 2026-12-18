import { describe, expect, expectTypeOf, it, vi } from 'vitest';

import {
  ArityKind,
  AsyncValidationService,
  CommandType,
  EngineHistory,
  ErrorCode,
  WtEngine,
  WtValidation,
  type ActionCommand,
  type ValidationPreviewCallback,
  type ValidationPreviewView,
} from '../src';
import {
  compileWithExtensions,
  subscribeToDraftChanges,
  subscribeToEditReset,
} from '../src/adapter';
import { previewMutation } from '../src/core/errors';
import { PreviewCommandLimit } from '../src/validation/validation-preview';
import { metadata, rejected, rows, setup } from './structured-fixtures';

const edit = { type: CommandType.SetValue, path: 'x', payload: 'Z' } as const;
const oversized = { ...edit, payload: 'x'.repeat(PreviewCommandLimit.Units) };
const draft = { text: '?', message: 'Fix' };
const mutation = previewMutation;
const invalid = expect.objectContaining({ code: ErrorCode.InvalidCommand });

function expired(view: ValidationPreviewView) {
  const {
    getValidationStatus,
    getValue,
    explain,
    isFieldVisible,
    getCollectionRows,
    getPresentationRows,
  } = view;
  for (const read of [
    () => view.isCompiled,
    () => getValidationStatus(),
    () => getValidationStatus(['x']),
    () => getValue('x'),
    () => explain('x'),
    () => isFieldVisible('x'),
    () => getCollectionRows('items'),
    () => getPresentationRows('items'),
  ])
    expect(read).toThrow(invalid);
}

describe('validation preview lifetime', () => {
  it('expires every method on return, throw, foreign thenable access and before an async continuation', async () => {
    expectTypeOf<ValidationPreviewCallback<Promise<number>>>().returns.toBeNever();
    expectTypeOf<ValidationPreviewCallback<number | PromiseLike<number>>>().returns.toBeNever();
    expectTypeOf<ValidationPreviewCallback<number>>().returns.toBeNumber();
    const validation = new WtValidation(setup({ x: { value: 'X' }, items: rows({}) }));
    const view = validation.withPreview([edit], (snapshot) => snapshot);
    expect(Object.isFrozen(view)).toBe(true);
    expired(view);
    const failure = new Error('stop');
    const retained: ValidationPreviewView[] = [];
    expect(() =>
      validation.withPreview([edit], (snapshot) => {
        retained.push(snapshot);
        throw failure;
      }),
    ).toThrow(failure);
    const continued = vi.fn();
    const project: ValidationPreviewCallback<unknown> = async (snapshot) => {
      retained.push(snapshot);
      await Promise.resolve();
      expired(snapshot);
      continued();
      throw failure;
    };
    expect(() => validation.withPreview([edit], project)).toThrow(rejected('asyncProjection'));
    for (const snapshot of retained) expired(snapshot);
    await Promise.resolve();
    expect(continued).toHaveBeenCalledOnce();
    const touched = vi.fn();
    const thenable: ValidationPreviewCallback<unknown> = (snapshot) =>
      new Proxy(
        {},
        {
          get(_target, key) {
            if (key !== 'then') return undefined;
            expired(snapshot);
            touched();
            return (_: unknown, reject: (error: Error) => void) => reject(failure);
          },
        },
      );
    expect(() => validation.withPreview([], thenable)).toThrow(rejected('asyncProjection'));
    expect(touched).toHaveBeenCalledOnce();
    expect(validation.engine.explain('x').value).toBe('X');
  });

  it('rejects active frames, publication, disposed owners and missing callbacks before projection', () => {
    const engine = setup({ x: { value: 'X' } });
    const validation = new WtValidation(engine);
    const callback = vi.fn();
    const nested = () => validation.withPreview([], callback);
    const active = () =>
      expect(nested).toThrow(expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }));
    engine.batch(active);
    engine.withPreview([], active);
    validation.withPreview([], active);
    let emitted: unknown;
    engine.subscribe(() => {
      try {
        nested();
      } catch (error) {
        emitted = error;
      }
    });
    engine.dispatch(edit);
    expect(emitted).toMatchObject({ code: ErrorCode.ReentrantTransaction });
    expect(() =>
      validation.withPreview([], null as unknown as ValidationPreviewCallback<unknown>),
    ).toThrow(invalid);
    validation.destroy();
    expect(nested).toThrow(rejected('disposed'));
    expect(validation.getValidationStatus({}).ready).toBe(false);
    expect(callback).not.toHaveBeenCalled();
  });

  it('rejects nested previews before inspecting over-budget commands', () => {
    const engine = setup({ x: { value: 'X' } });
    const validation = new WtValidation(engine);
    const inspect = vi.fn(Reflect.ownKeys);
    const commands = new Proxy<ActionCommand[]>([oversized], { ownKeys: inspect });
    const project = vi.fn();
    const nested = () => {
      expect(() => validation.withPreview(commands, project)).toThrow(
        expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
      );
    };
    engine.batch(nested);
    engine.withPreview([], nested);
    validation.withPreview([], nested);
    expect(inspect).not.toHaveBeenCalled();
    expect(() => validation.withPreview(commands, project)).toThrow(rejected('resource'));
    expect(project).not.toHaveBeenCalled();
  });

  it('preserves snapshots, caches, dirty sets, row keys and observers after success, abort and command failure', async () => {
    const engine = setup({
      source: { value: '^X$' },
      x: { value: 'X', validations: [{ rule: 'MATCH(value, source)', message: 'Wrong' }] },
      calc: { rule: 'LEN(x)' },
      items: rows({ cost: { value: 1 } }),
    });
    const validation = new WtValidation(engine);
    const history = new EngineHistory(engine);
    history.attach();
    engine.appendItem('items');
    validation.setDraft('x', draft);
    const service = new AsyncValidationService(validation, { debounceMs: 0 });
    const remote = vi.fn(async () => ({ path: 'source', valid: true }));
    service.registerAsyncValidator('source', remote);
    const pending = service.validateAsync('source', '^X$');
    const request = service['pendingValidations'].get('source');
    expect(request).toBeDefined();
    const notify = vi.fn();
    history.subscribe(notify);
    engine.subscribe(notify);
    engine.subscribeToCompiles(notify);
    validation.subscribeToValidationStatus(notify);
    validation.subscribeToValidations(notify);
    subscribeToDraftChanges(validation, notify);
    subscribeToEditReset(validation, 'x', notify);
    const slice = validation.getFieldSlice('x');
    const status = validation.getValidationStatus({});
    const snapshot = history.getSnapshot();
    const patterns = engine['tx'].patterns;
    const identifiers = vi.fn(() => 'test');
    engine.updateRuntimeCallbacks({ idGenerator: identifiers });
    engine['evaluation'].precision.isEffectiveDecimalPath('calc');
    const precision = engine['evaluation'].precision['cache'];
    expect(precision.size).toBeGreaterThan(0);
    const capture = () => ({
      schema: engine.getSchema(),
      state: engine.exportState(),
      blackboard: engine.getBlackboard().snapshot(),
      schemaRevision: engine.getSchemaRevision(),
      epoch: service.getPathEpoch('source'),
      pending: service.getPendingPaths(),
      parserInput: engine['model'].parser['input'],
      statusRevision: validation.getValidationStatusRevision(),
      drafts: validation.getDrafts(),
      fields: [...validation['fieldSliceCache']],
      results: [...validation['syncResultCache']],
      impure: [...validation['impureValidationPaths']],
      dirty: [...validation['pendingDirtyPaths']],
      candidates: [...validation['pendingCandidatePaths']],
      precision: [...engine['evaluation'].precision['cache']],
      slots: [...patterns['slots']],
      depth: patterns['depth'],
      arena: patterns['arena']?.slice(),
    });
    const before = capture();
    const changes: ActionCommand[] = [
      edit,
      { ...edit, path: 'source', payload: '^Z$' },
      { type: CommandType.RemoveItem, path: 'items', index: 0 },
      { type: CommandType.AppendItem, path: 'items' },
      metadata('items[1].cost', { validations: [{ rule: 'value > 3', message: 'Extra' }] }),
    ];
    const collect = (view: ValidationPreviewView) => {
      expect(view.getValidationStatus().errorsByPath).toEqual({ 'items[1].cost': ['Extra'] });
      return view.getCollectionRows('items');
    };
    const project = vi.fn();
    expect(() => validation.withPreview([...changes, oversized], project)).toThrow(
      rejected('resource'),
    );
    expect(project).not.toHaveBeenCalled();
    expect(capture()).toStrictEqual(before);
    expect(service['pendingValidations'].get('source')).toBe(request);
    expect(request?.abortController.signal.aborted).toBe(false);
    expect(engine.isInTransaction()).toBe(false);
    const rowsAfter = validation.withPreview(changes, collect);
    for (let i = 0; i < 4; i++) {
      expect(validation.withPreview(changes, collect)).toStrictEqual(rowsAfter);
      expect(() =>
        validation.withPreview(changes, (view) => {
          collect(view);
          throw new Error('abort');
        }),
      ).toThrow('abort');
      expect(() =>
        validation.withPreview([...changes, { ...edit, path: 'calc' }], project),
      ).toThrow(expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }));
      expect(project).not.toHaveBeenCalled();
    }
    expect(notify).not.toHaveBeenCalled();
    expect(identifiers).not.toHaveBeenCalled();
    expect(engine['evaluation'].precision['cache']).toBe(precision);
    expect(capture()).toStrictEqual(before);
    expect(history.getSnapshot()).toBe(snapshot);
    expect(validation.getFieldSlice('x')).toBe(slice);
    expect(validation.getValidationStatus({})).toStrictEqual(status);
    expect(patterns.get('^Z$')).toBeUndefined();
    expect(remote).not.toHaveBeenCalled();
    expect((await pending).valid).toBe(true);
    expect(remote).toHaveBeenCalledOnce();
    expect(service.getPendingPaths()).toEqual([]);
    expect(history.undo()).toBe(true);
    expect(engine.getCollectionRows('items')).toEqual([]);
  });
});

describe('M5 preview mutation guards', () => {
  it('blocks owner writes, subscriptions, cancellation and committed validation reads in either preview API', () => {
    const engine = setup({ x: { value: 'X' } });
    const validation = new WtValidation(engine);
    const service = new AsyncValidationService(validation);
    const history = new EngineHistory(engine);
    history.attach();
    const change = engine.dispatch(edit);
    const epoch = service.getPathEpoch('x');
    const state = engine.exportState();
    const checkpoint = history.getSnapshot();
    validation.setDraft('x', draft);
    const notify = vi.fn();
    const unsubscribe = [
      engine.subscribe(notify),
      engine.subscribeToCompiles(notify),
      history.subscribe(notify),
      validation.subscribeToValidationStatus(notify),
      validation.subscribeToValidations(notify),
      subscribeToDraftChanges(validation, notify),
      subscribeToEditReset(validation, 'x', notify),
    ];
    const revision = validation.getValidationStatusRevision();
    const check = () => {
      for (const write of [
        ...unsubscribe,
        () => validation.registerValidator('late', () => true),
        () => validation.registerValidators([]),
        () => validation.setDraft('x', undefined),
        () => validation.setDraft('x', draft),
        () => validation.setAsyncValidationSource(null),
        () => validation.clearAsyncValidationSource(service),
        () => new WtValidation(engine),
        () => new AsyncValidationService(validation),
        () => service.validateAsync('x', 'changed'),
        () => service.registerAsyncValidator('x', async () => ({ path: 'x', valid: true })),
        () => service.cancelAllPending(),
        () => service.cancelPendingValidation('x'),
        () => service.invalidateForChangeSet(change),
        () => service.destroy(),
        () => validation.destroy(),
        () => validation.notifyValidationListeners(),
        () => validation.subscribeToValidations(notify),
        () => validation.subscribeToValidationStatus(notify),
        () => subscribeToDraftChanges(validation, notify),
        () => subscribeToEditReset(validation, 'x', notify),
        () => compileWithExtensions(validation, {}, {}),
        () => engine.compile({}),
        () => engine.importState(state),
        () => engine.dispatch(edit),
        () => engine.batch(() => {}),
        () => engine.updateRuntimeCallbacks({}),
        () => engine.registerPlugin({ name: 'bad', init() {}, onDestroy() {} }),
        () => engine.destroy(),
        () => history.checkpoint(),
        () => history.clear(),
        () => history.undo(),
        () => history.redo(),
        () => history.attach(),
        () => history.detach(),
        () => history.subscribe(notify),
      ])
        expect(write).toThrow(rejected(mutation));
      expect(() => validation.getFieldSlice('x')).toThrow(rejected('stagedRead'));
      expect(() => validation.getValidationStatus({})).toThrow(
        expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive }),
      );
      expect(validation.getValidationStatusRevision()).toBe(revision);
    };
    engine.withPreview([], check);
    validation.withPreview([], () => {
      check();
      for (const read of [
        () => validation.getValidationStatus(),
        () => validation.getValidationStatus(['x']),
        () => validation.getValidationResults(),
        () => validation.getValidationState('x'),
        () => validation.getFieldSlice('x'),
        () => validation.validateField('x'),
        () => validation.validateFieldValue('x', 'other'),
        () => validation.validateAll(),
        () => validation.validateSubtree('x'),
        () => validation.validatePaths([]),
        () => validation.getValidationSummary(),
        () => validation.withValidationSummary(notify),
      ])
        expect(read).toThrow(rejected('stagedRead'));
    });
    expect(notify).not.toHaveBeenCalled();
    expect(history.getSnapshot()).toBe(checkpoint);
    expect(validation.hasValidator('late')).toBe(false);
    expect(validation.getDrafts().get('x')).toEqual(draft);
    expect(service.getPathEpoch('x')).toBe(epoch);
    validation.setDraft('x', undefined);
    expect(notify).toHaveBeenCalled();
    engine.destroy();
  });

  it('propagates violations in custom validators and plugin derivation but permits returned commands', () => {
    const engine = setup({
      x: { value: 'X', validations: [{ rule: 'check', message: 'Bad' }] },
      y: { value: '' },
    });
    const validation = new WtValidation(engine);
    let attempt: (() => void) | undefined;
    validation.registerValidator('check', () => {
      attempt?.();
      return true;
    });
    const writes = [
      () => validation.setDraft('x', draft),
      () => validation.registerValidators([['late', () => false]]),
    ];
    for (const write of writes) {
      attempt = write;
      expect(() => engine.withPreview([edit], () => validation.getValidationStatus())).toThrow(
        rejected(mutation),
      );
      expect(() => validation.withPreview([edit], (view) => view.getValidationStatus())).toThrow(
        rejected(mutation),
      );
    }
    attempt = undefined;
    engine.registerPlugin({
      name: 'derive-y',
      init() {},
      onDestroy() {},
      deriveCommands(command) {
        attempt?.();
        return command.path === 'x' ? [{ ...edit, path: 'y' }] : [];
      },
    });
    for (const write of [...writes, () => engine.dispatch(edit), () => engine.destroy()]) {
      attempt = write;
      expect(() => engine.withPreview([edit], () => {})).toThrow(rejected(mutation));
      expect(() => validation.withPreview([edit], () => {})).toThrow(rejected(mutation));
    }
    attempt = undefined;
    expect(validation.withPreview([edit], (view) => view.explain('y').value)).toBe('Z');
    expect(engine.explain('y').value).toBe('');
    expect(validation.hasValidator('late')).toBe(false);
    expect(validation.getDrafts().size).toBe(0);
  });

  it('propagates previewMutation from custom functions in validation expressions and rejects before snapshotting uncompiled or emitting calls', () => {
    const uncompiled = new WtEngine();
    const uncompiledValidation = new WtValidation(uncompiled);
    expect(() => uncompiledValidation.withPreview([oversized], () => {})).toThrow(
      expect.objectContaining({ code: ErrorCode.EngineNotCompiled }),
    );
    uncompiled.destroy();

    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    let mutateDuringExpr = false;
    engine.registerFunction('CHECK_EXPR', { kind: ArityKind.Exact, count: 1 }, ([v]) => {
      if (mutateDuringExpr) validation.setDraft('x', draft);
      return v === 'Z';
    });
    engine.compile({
      x: { value: 'A', validations: [{ rule: 'CHECK_EXPR(value)', message: 'Bad' }] },
    });
    mutateDuringExpr = true;
    expect(() => validation.withPreview([edit], (view) => view.getValidationStatus())).toThrow(
      rejected(mutation),
    );
    mutateDuringExpr = false;

    let emittingError: unknown;
    engine.subscribe(() => {
      try {
        validation.withPreview([oversized], () => {});
      } catch (error) {
        emittingError = error;
      }
    });
    engine.dispatch(edit);
    expect(emittingError).toMatchObject({ code: ErrorCode.ReentrantTransaction });
    engine.destroy();
  });
});
