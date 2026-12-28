import { expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  EngineHistory,
  ErrorCode,
  WtValidation,
  type ActionCommand,
  type ValidationPreviewView,
} from '../src';
import { subscribeToDraftChanges, subscribeToEditReset } from '../src/adapter';
import { PreviewCommandLimit } from '../src/validation/validation-preview';
import { metadata, rejected, rows, setup } from '../tests/structured-fixtures';

// The matching reference case examines the TypeScript parser scratch buffer
// and pattern arena. Blood checks the live graph and dirty set in stage_tests.
it('keeps committed validation evidence and host snapshots across every preview exit', async () => {
  const engine = setup({
    source: { value: '^X$' },
    x: { value: 'X', validations: [{ rule: 'MATCH(value, source)', message: 'Wrong' }] },
    calc: { rule: 'LEN(x)' },
    items: rows({ cost: { value: 1 } }),
  });
  const owner = new WtValidation(engine);
  const history = new EngineHistory(engine);
  history.attach();
  engine.appendItem('items');
  owner.setDraft('x', { text: '?', message: 'Fix' });
  const service = new AsyncValidationService(owner, { debounceMs: 0 });
  const remote = vi.fn(async () => ({ path: 'source', valid: true }));
  service.registerAsyncValidator('source', remote);
  const pending = service.validateAsync('source', '^X$');
  const job = service['pendingValidations'].get('source');
  expect(job).toBeDefined();
  const notify = vi.fn();
  for (const subscribe of [
    () => history.subscribe(notify),
    () => engine.subscribe(notify),
    () => engine.subscribeToCompiles(notify),
    () => owner.subscribeToValidationStatus(notify),
    () => owner.subscribeToValidations(notify),
    () => subscribeToDraftChanges(owner, notify),
    () => subscribeToEditReset(owner, 'x', notify),
  ])
    subscribe();
  const slice = owner.getFieldSlice('x');
  const historySnapshot = history.getSnapshot();
  const identifiers = vi.fn(() => 'test');
  engine.updateRuntimeCallbacks({ idGenerator: identifiers });
  const capture = () => ({
    schema: engine.getSchema(),
    state: engine.exportState(),
    board: engine.getBlackboard().snapshot(),
    revision: engine.getSchemaRevision(),
    epoch: service.getPathEpoch('source'),
    pending: service.getPendingPaths(),
    status: owner.getValidationStatus({}),
    clock: owner.getValidationStatusRevision(),
    drafts: owner.getDrafts(),
    fields: [...owner['rules'].fieldSliceCache],
    results: [...owner['rules'].syncResultCache],
    impure: [...owner['rules'].impureValidationPaths],
    calculation: engine.explain('calc'),
    transaction: engine.isInTransaction(),
  });
  const before = capture();
  const set = (path: string, payload: string): ActionCommand => ({ type: CommandType.SetValue, path, payload });
  const changes: ActionCommand[] = [
    set('x', 'Z'),
    set('source', '^Z$'),
    { type: CommandType.RemoveItem, path: 'items', index: 0 },
    { type: CommandType.AppendItem, path: 'items' },
    metadata('items[1].cost', { validations: [{ rule: 'value > 3', message: 'Extra' }] }),
  ];
  const read = (view: ValidationPreviewView) => {
    expect(view.getValidationStatus().errorsByPath).toEqual({ 'items[1].cost': ['Extra'] });
    return view.getCollectionRows('items');
  };
  const unused = vi.fn();
  expect(() => owner.withPreview([...changes, set('x', 'x'.repeat(PreviewCommandLimit.Units))], unused)).toThrow(
    rejected('resource'),
  );
  const next = owner.withPreview(changes, read);
  for (let i = 0; i < 4; i++) {
    expect(owner.withPreview(changes, read)).toStrictEqual(next);
    expect(() =>
      owner.withPreview(changes, (view) => {
        read(view);
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(() => owner.withPreview([...changes, set('calc', 'Z')], unused)).toThrow(
      expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
    );
    expect(capture()).toStrictEqual(before);
    expect(history.getSnapshot()).toBe(historySnapshot);
    expect(owner.getFieldSlice('x')).toBe(slice);
    expect(service['pendingValidations'].get('source')).toBe(job);
    expect(Reflect.get(job as object, 'controller').signal.aborted).toBe(false);
  }
  for (const fn of [remote, notify, identifiers, unused]) expect(fn).not.toHaveBeenCalled();
  expect((await pending).valid).toBe(true);
  expect(remote).toHaveBeenCalledOnce();
  expect(service.getPendingPaths()).toEqual([]);
  expect(history.undo()).toBe(true);
  expect(engine.getCollectionRows('items')).toEqual([]);
  engine.destroy();
});
