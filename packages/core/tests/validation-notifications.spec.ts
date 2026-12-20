import { describe, it, expect, vi } from 'vitest';

import { subscribeToDraftChanges, subscribeToEditReset } from '../src/adapter';
import { CommandType, ErrorCode, InvalidNumericDraftMessage, ValidationRuleName } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { EngineHistory } from '../src/core/history';
import { HiddenValueBehavior } from '../src/core/model';
import { AsyncValidationService } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

describe('validation and hidden fields', () => {
  it('includes a visibility failure that hides a required field and clears it after recovery', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      divisor: { value: 0 },
      helper: {
        rule: '1 / divisor',
        visibility: { rule: 'false', onHide: HiddenValueBehavior.Preserve },
      },
      name: {
        value: null,
        validations: [{ rule: ValidationRuleName.Required, message: 'Name required' }],
        visibility: { rule: 'helper > 0', onHide: HiddenValueBehavior.Preserve },
      },
      total: { rule: 'divisor + 0' },
    });

    expect(engine.isFieldVisible('name')).toBe(false);
    const summary = await validation.getValidationSummary();
    expect(summary.ready).toBe(false);
    expect(summary.evaluationErrors.name).toMatchObject({
      path: 'name',
      dependencyPath: 'helper',
      code: ErrorCode.EvalDivisionByZero,
    });
    expect(summary.evaluationErrors.helper).toBeUndefined();

    engine.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: -1 });
    expect(engine.isFieldVisible('name')).toBe(false);
    expect((await validation.getValidationSummary()).ready).toBe(true);
  });

  it('reports evaluation failures in field slices and clears them when a rule recovers', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ divisor: { value: 0 }, ratio: { rule: '10 / divisor' } });

    const errored = validation.getFieldSlice('ratio');
    expect(errored.isValid).toBe(false);
    expect(errored.error).toBe('Division by zero');
    expect(validation.getFieldSlice('ratio')).toBe(errored);

    engine.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: 2 });
    expect(validation.getFieldSlice('ratio')).toMatchObject({ value: 5, isValid: true });
    expect(validation.getFieldSlice('ratio').error).toBeUndefined();
  });

  it('observes scoped pending, incomplete and invalid issues with stable row identities', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const asyncValidation = new AsyncValidationService(validation, { debounceMs: 0 });
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            amount: {
              value: null,
              validations: [{ rule: ValidationRuleName.Required, message: 'Amount required' }],
            },
          },
        },
      },
      due: { rule: '0' },
    });
    engine.appendItem('items');
    const path = 'items[0].amount';
    const rowKey = engine.getCollectionRowKey('items', 0);
    const scope = [path];
    expect(validation.getValidationStatus(scope).issues).toMatchObject([{ kind: 'incomplete', path, rowKey }]);
    expect(validation.getValidationStatus(['due']).ready).toBe(true);
    expect(engine.getBlackboard().get('due')).toEqual({ kind: 'value', value: 0 });

    engine.dispatch({ type: CommandType.SetValue, path, payload: 10 });
    asyncValidation.registerAsyncValidator(path, async (request) => ({
      path: request.path,
      valid: false,
      message: 'Remote rejection',
    }));
    const observed: string[] = [];
    const unsubscribe = validation.subscribeToValidationStatus(() => {
      observed.push(...validation.getValidationStatus(scope).issues.map((issue) => issue.kind));
    });
    const pending = asyncValidation.validateAsync(path, 10);
    expect(validation.getValidationStatus(scope).pendingPaths).toEqual([path]);
    expect(validation.getValidationStatus(['due']).ready).toBe(true);
    await pending;
    expect(observed).toEqual(['pending', 'invalid']);
    expect(validation.getValidationStatus(scope).ready).toBe(false);
    engine.removeItem('items', 0);
    expect(validation.getValidationStatus().issues).toEqual([]);
    unsubscribe();
    engine.destroy();
  });

  it.each(['edit', 'import', 'same-value import', 'compile', 'destroy'] as const)(
    'publishes one coherent readiness snapshot after async invalidation on %s',
    async (operation) => {
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      const asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
      const schema = {
        email: {
          value: 'a@example.com',
          validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
        },
      };
      engine.compile(schema);
      asyncService.registerAsyncValidator('email', () => new Promise(() => {}));
      const request = asyncService.validateAsync('email', 'a@example.com');
      const snapshots: Array<{ ready: boolean; pending: readonly string[] }> = [];
      validation.subscribeToValidationStatus(() => {
        const { ready, pendingPaths } = validation.getValidationStatus();
        snapshots.push({ ready, pending: pendingPaths });
      });

      if (operation === 'edit') {
        engine.dispatch({ type: CommandType.SetValue, path: 'email', payload: '' });
      } else if (operation === 'import') {
        const state = engine.exportState();
        engine.importState({ ...state, values: { ...state.values, email: '' } });
      } else if (operation === 'same-value import') {
        engine.importState(engine.exportState());
      } else if (operation === 'compile') {
        engine.compile({ email: { ...schema.email, value: '' } });
      } else {
        engine.destroy();
      }

      await request;
      expect(snapshots).toEqual([{ ready: operation === 'same-value import', pending: [] }]);
      engine.destroy();
    },
  );

  it('clears a rejected edit on a same-value write or absent delete and preserves drafts on rollback', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      amount: { value: 1 },
      missing: {},
      items: { collection: { itemSchema: { amount: { value: 1 } } } },
    });
    validation.setDraft('amount', { text: '1e', message: 'Bad amount' });
    validation.setDraft('missing', { text: '1e', message: 'Bad missing' });
    const resetPaths: string[] = [];
    subscribeToDraftChanges(validation, (change) => {
      if (change.kind === 'reset' && change.paths) resetPaths.push(...change.paths);
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 1 });
    engine.dispatch({ type: CommandType.Delete, path: 'missing' });
    expect(resetPaths).toEqual(['amount', 'missing']);
    expect(validation.getValidationStatus().ready).toBe(true);

    engine.appendItem('items');
    const rowPath = 'items[0].amount';
    engine.dispatch({ type: CommandType.Reset, path: rowPath });
    validation.setDraft(rowPath, { text: '1e-', message: 'Invalid row amount' });
    resetPaths.length = 0;
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({ type: CommandType.RemoveItem, path: 'items', index: 0 });
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(validation.getFieldSlice(rowPath).draft?.text).toBe('1e-');
    expect(resetPaths).toEqual([]);
  });

  it('publishes a clean terminal snapshot and ignores later draft writes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ broken: { rule: '1 / 0' }, input: { value: 1 } });
    expect(validation.getValidationStatus().evaluationErrors).toHaveProperty('broken');
    const seen: Array<ReturnType<typeof validation.getValidationStatus>> = [];
    validation.subscribeToValidationStatus(() => seen.push(validation.getValidationStatus()));
    engine.destroy();
    validation.setDraft('input', { text: '1e', message: 'Unexpected draft' });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ ready: false, issues: [], evaluationErrors: {} });
    expect(validation.getFieldSlice('input').value).toBeUndefined();
  });

  it('publishes validator changes and scoped draft resets without advancing status for no-ops', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    validation.registerValidator('accepted', () => true);
    engine.compile({
      first: { value: 1, validations: [{ rule: 'accepted', message: 'Not accepted' }] },
      second: { value: 2 },
    });
    const observed: boolean[] = [];
    validation.subscribeToValidationStatus(() => {
      observed.push(validation.getValidationStatus().ready);
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'first', payload: 1 });
    expect(observed).toEqual([]);
    validation.registerValidator('accepted', () => false);
    expect(observed).toEqual([false]);
    validation.setDraft('first', { text: '1e', message: 'Invalid first draft' });
    validation.setDraft('second', { text: '1e', message: 'Invalid second draft' });
    const snapshot = engine.exportState();
    engine.dispatch({ type: CommandType.Reset, path: 'first' });
    expect(validation.getFieldSlice('first').error).toBe('Not accepted');
    expect(validation.getFieldSlice('second').error).toBe('Invalid second draft');
    engine.importState(snapshot);
    expect(validation.getFieldSlice('second').error).toBeUndefined();
  });

  it('queues edits from readiness observers until the current changeset has been delivered', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 0 } });
    const seen: unknown[] = [];
    engine.subscribe((changes) => seen.push(changes.changes.amount));
    validation.subscribeToValidationStatus(() => {
      const node = engine.getBlackboard().get('amount');
      if (node?.kind === 'value' && node.value === 1) {
        engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 2 });
      }
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 1 });
    expect(seen).toEqual([1, 2]);
  });

  it('reports a path that disappears from a calculation scope', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ items: { collection: { itemSchema: { amount: { value: 0 } } } } });
    engine.appendItem('items');
    const path = 'items[0].amount';
    expect(validation.getValidationStatus([path]).ready).toBe(true);
    engine.removeItem('items', 0);
    expect(validation.getValidationStatus([path])).toMatchObject({
      ready: false,
      issues: [{ path, kind: 'unavailable' }],
    });
    expect(validation.getValidationStatus().ready).toBe(true);
  });

  it('reports changes to visibility diagnostics while the field stays hidden and isolates trace payloads', () => {
    const engine = new WtEngine({
      onTrace(event) {
        const first = event.visibilityErrors?.[0];
        if (first) first.message = 'Mutated by trace consumer';
      },
    });
    const validation = new WtValidation(engine);
    engine.compile({
      divisor: { value: -1 },
      amount: {
        value: 10,
        visibility: { rule: '1 / divisor > 0', onHide: HiddenValueBehavior.Preserve },
      },
    });
    const switchDivisor = { type: CommandType.SetValue, path: 'divisor', payload: 0 } as const;
    expect(engine.preview([switchDivisor]).visibilityErrorChanges?.amount?.code).toBe(ErrorCode.EvalDivisionByZero);
    expect(validation.getFieldSlice('amount').evaluationError).toBeUndefined();
    const changed = engine.dispatch(switchDivisor);
    expect(changed.visibilityChanges).toEqual({});
    expect(changed.visibilityErrorChanges?.amount?.message).toBe('Division by zero');
    expect(validation.getFieldSlice('amount').evaluationError?.message).toBe('Division by zero');
    expect(engine.dispatch({ ...switchDivisor, payload: -1 }).visibilityErrorChanges).toEqual({
      amount: null,
    });
    expect(validation.getFieldSlice('amount').evaluationError).toBeUndefined();
  });

  it('publishes committed draft resets after sync and async validation are current', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      amount: { value: 0, validations: [{ rule: 'amount > 0', message: 'Must be positive' }] },
    });
    const asyncValidation = new AsyncValidationService(validation, { debounceMs: 0 });
    asyncValidation.registerAsyncValidator('amount', async () => ({
      path: 'amount',
      valid: false,
      message: 'Old async issue',
    }));
    await asyncValidation.validateAsync('amount', 0);
    validation.setDraft('amount', { text: '1e', message: InvalidNumericDraftMessage });
    const snapshots: unknown[] = [];
    const capture = (source: string) => {
      const { value, draft, error } = validation.getFieldSlice('amount');
      snapshots.push({
        source,
        value,
        draft,
        error,
        ready: validation.getValidationStatus().ready,
      });
    };
    validation.subscribeToValidationStatus(() => capture('status'));
    subscribeToDraftChanges(validation, () => capture('draft'));
    subscribeToEditReset(validation, 'amount', () => capture('reset'));

    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 10 });

    expect(snapshots).toEqual(
      ['status', 'draft', 'reset'].map((source) => ({
        source,
        value: 10,
        draft: undefined,
        error: undefined,
        ready: true,
      })),
    );
    engine.destroy();
  });

  it('skips newly subscribed paths until the next full reset', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 10 }, late: { value: 0 } });
    const late = vi.fn();
    subscribeToEditReset(validation, 'amount', () => subscribeToEditReset(validation, 'late', late));

    engine.importState(engine.exportState());
    expect(late).not.toHaveBeenCalled();
    engine.importState(engine.exportState());
    expect(late).toHaveBeenCalledOnce();
    engine.destroy();
  });

  it('keeps rejected draft text out of the blackboard and blocks calculation status and submission', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 50 }, separate: { value: 0 } });
    validation.setDraft('amount', { text: '1e', message: InvalidNumericDraftMessage });
    expect(validation.getValidationStatus(['separate']).ready).toBe(true);
    expect(validation.getFieldSlice('amount')).toMatchObject({ value: 50, isValid: false });
    expect((await validation.getValidationSummary()).results[0]?.errors).toEqual([
      { rule: ValidationRuleName.Draft, message: InvalidNumericDraftMessage },
    ]);
    expect(validation.getValidationStatus(['amount']).ready).toBe(false);
    engine.dispatch({ type: CommandType.SetValue, path: 'amount', payload: 60 });
    expect(validation.getValidationStatus(['amount']).ready).toBe(true);
  });

  it('publishes text-only draft edits without changing status or committed state', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: 10 }, unrelated: { value: 0 } });
    const history = new EngineHistory(engine);
    history.attach();
    const state = engine.exportState();
    const unrelated = validation.getFieldSlice('unrelated');
    const onChange = vi.fn();
    const onStatus = vi.fn();
    const onDraft = vi.fn();
    engine.subscribe(onChange);
    validation.subscribeToValidationStatus(onStatus);
    subscribeToDraftChanges(validation, onDraft);

    validation.setDraft('amount', { text: '1e', message: 'Invalid number', code: 'invalidNumber' });
    const first = validation.getFieldSlice('amount');
    validation.setDraft('amount', {
      text: '1e-',
      message: 'Invalid number',
      code: 'invalidNumber',
    });
    const latest = validation.getFieldSlice('amount');

    expect(latest).not.toBe(first);
    expect(latest.draft).toEqual({ text: '1e-', message: 'Invalid number', code: 'invalidNumber' });
    expect(Object.isFrozen(latest.draft)).toBe(true);
    expect(latest.validation).toBe(first.validation);
    expect(validation.getFieldSlice('unrelated')).toBe(unrelated);
    expect(onDraft.mock.calls).toEqual([[{ kind: 'edit', path: 'amount' }], [{ kind: 'edit', path: 'amount' }]]);
    expect(onStatus).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
    expect(history.canUndo()).toBe(false);
    expect(engine.exportState()).toEqual(state);
  });

  it('keeps a draft on the surviving sparse collection row and clears it on removal', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ items: { collection: { itemSchema: { amount: { value: 0 } } } } });
    engine.appendItem('items');
    engine.appendItem('items');
    const [first, second] = engine.getCollectionRows('items');
    if (!first || !second) throw new Error('Expected two rows');
    const path = engine.resolveCollectionPath('items', second.key, 'amount');
    validation.setDraft(path, { text: '1e-', message: 'Invalid amount' });

    const changed = vi.fn();
    subscribeToDraftChanges(validation, changed);
    engine.removeItemByKey('items', first.key);
    expect(changed).toHaveBeenLastCalledWith({
      kind: 'reset',
      paths: new Set(['items[0].amount']),
      removedPaths: ['items[0].amount'],
    });
    expect(engine.resolveCollectionPath('items', second.key, 'amount')).toBe(path);
    expect(validation.getFieldSlice(path).draft?.text).toBe('1e-');
    engine.removeItemByKey('items', second.key);
    expect(validation.getFieldSlice(path).draft).toBeUndefined();
    engine.appendItem('items');
    expect(validation.getValidationStatus().ready).toBe(true);
  });

  it('reports ValidationSummary.ready as false before compile() and true once compiled validly', async () => {
    const freshEngine = new WtEngine();
    const freshValidation = new WtValidation(freshEngine);

    const beforeCompile = await freshValidation.getValidationSummary();
    expect(beforeCompile.valid).toBe(true);
    expect(beforeCompile.ready).toBe(false);
    expect(beforeCompile.evaluationErrors).toEqual({});

    freshEngine.compile({
      amount: { value: 10, validations: [{ rule: 'value > 0', message: 'Positive required' }] },
    });

    const afterCompile = await freshValidation.getValidationSummary();
    expect(afterCompile.valid).toBe(true);
    expect(afterCompile.ready).toBe(true);
    expect(afterCompile.evaluationErrors).toEqual({});

    freshValidation.destroy();
    freshEngine.destroy();
  });
});
