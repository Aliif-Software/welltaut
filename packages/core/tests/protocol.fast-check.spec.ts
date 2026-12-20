import fc from 'fast-check';
import { assert, describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, ValidationRuleName } from '../src/constants';
import { listCollectionIndices } from '../src/core/collection-runtime';
import { WtEngine } from '../src/core/engine';
import { WtProtocolError } from '../src/core/errors';
import { EngineHistory } from '../src/core/history';
import { AsyncValidationService, type AsyncValidationResponse } from '../src/validation/async-validation';
import { WtValidation } from '../src/validation/wt-validation';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve: ((value: T) => void) | null = null;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return {
    promise,
    resolve: (value: T) => {
      resolve?.(value);
    },
  };
}

interface PendingAsyncCheck {
  readonly deferred: Deferred<AsyncValidationResponse>;
  readonly epoch: number;
  readonly tag: string;
}

const BASE_SCHEMA = {
  a: { value: 0 },
  b: { value: 0 },
  sum: { rule: 'a + b' },
  items: { collection: { itemSchema: { name: { value: '' } } } },
};

function createHarness() {
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  let forceDerivationCycle = false;
  engine.registerPlugin({
    name: 'protocol-cycle',
    init: () => {},
    onDestroy: () => {},
    deriveCommands: (command) => (forceDerivationCycle ? [command] : []),
  });

  engine.compile(BASE_SCHEMA);
  const history = new EngineHistory(engine);
  history.attach();
  const asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
  const pending: PendingAsyncCheck[] = [];
  let checkSeq = 0;

  asyncService.registerAsyncValidator('a', ({ value }) => {
    const deferred = createDeferred<AsyncValidationResponse>();
    const epoch = asyncService.getPathEpoch('a');
    checkSeq += 1;
    pending.push({ deferred, epoch, tag: `err-${checkSeq}-${String(value)}` });
    return deferred.promise;
  });

  let emissions = 0;
  let validationNotifications = 0;
  engine.subscribe(() => {
    emissions += 1;
  });
  validation.subscribeToValidations(() => {
    validationNotifications += 1;
  });

  return {
    engine,
    validation,
    history,
    asyncService,
    pending,
    get emissions() {
      return emissions;
    },
    get validationNotifications() {
      return validationNotifications;
    },
    setForceDerivationCycle(value: boolean) {
      forceDerivationCycle = value;
    },
    destroy() {
      asyncService.destroy();
      validation.destroy();
      history.detach();
      engine.destroy();
    },
  };
}

function setValue(h: ReturnType<typeof createHarness>, path: string, value: number): void {
  h.engine.dispatch({
    type: CommandType.SetValue,
    path,
    payload: value,
    origin: CommandOrigin.User,
  });
}

async function flushTimersAndMicrotasks(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
  await Promise.resolve();
}

describe('real WellTaut engine protocol invariants (fast-check)', () => {
  it('enforces I1-I6 under randomized interleavings', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant('set' as const),
              field: fc.constantFrom('a', 'b'),
              value: fc.integer({ min: -5, max: 5 }),
            }),
            fc.record({ kind: fc.constant('batch' as const), a: fc.integer({ min: -5, max: 5 }) }),
            fc.record({
              kind: fc.constant('nested-throw' as const),
              a: fc.integer({ min: -5, max: 5 }),
              b: fc.integer({ min: -5, max: 5 }),
            }),
            fc.record({ kind: fc.constant('abort' as const), a: fc.integer({ min: 1, max: 5 }) }),
            fc.record({ kind: fc.constant('append' as const) }),
            fc.record({
              kind: fc.constant('remove' as const),
              index: fc.integer({ min: 0, max: 4 }),
            }),
            fc.record({ kind: fc.constant('undo' as const) }),
            fc.record({ kind: fc.constant('redo' as const) }),
            fc.record({ kind: fc.constant('recompile' as const) }),
            fc.record({ kind: fc.constant('start-async' as const) }),
            fc.record({
              kind: fc.constant('resolve-async' as const),
              index: fc.integer({ min: 0, max: 5 }),
              valid: fc.boolean(),
            }),
          ),
          { minLength: 8, maxLength: 30 },
        ),
        async (ops) => {
          const h = createHarness();
          for (const op of ops) {
            if (op.kind === 'set') {
              setValue(h, op.field, op.value);
            } else if (op.kind === 'batch') {
              const before = h.emissions;
              h.engine.batch((dispatch) => {
                dispatch({
                  type: CommandType.SetValue,
                  path: 'a',
                  payload: op.a,
                  origin: CommandOrigin.User,
                });
                h.engine.batch((nested) => {
                  nested({
                    type: CommandType.SetValue,
                    path: 'b',
                    payload: op.a,
                    origin: CommandOrigin.User,
                  });
                });
              });
              // I1: outermost batch emits at most one ChangeSet
              expect(h.emissions - before).toBeLessThanOrEqual(1);
            } else if (op.kind === 'nested-throw') {
              const before = h.emissions;
              const bBefore = h.engine.getBlackboard().get('b');
              const rowsBefore = h.engine.getCollectionRows('items');
              h.engine.batch((dispatch) => {
                dispatch({
                  type: CommandType.SetValue,
                  path: 'a',
                  payload: op.a,
                  origin: CommandOrigin.User,
                });
                try {
                  h.engine.batch((nested) => {
                    nested({
                      type: CommandType.SetValue,
                      path: 'b',
                      payload: op.b,
                      origin: CommandOrigin.User,
                    });
                    nested({
                      type: CommandType.AppendItem,
                      path: 'items',
                      payload: { name: 'rolled-back' },
                      origin: CommandOrigin.User,
                    });
                    throw new Error('inner savepoint rollback');
                  });
                } catch {
                  // Outer catches inner failure; inner savepoint must be cleanly rolled back
                }
              });
              expect(h.emissions - before).toBeLessThanOrEqual(1);
              expect(h.engine.getBlackboard().get('b')).toEqual(bBefore);
              expect(h.engine.getCollectionRows('items')).toEqual(rowsBefore);
            } else if (op.kind === 'abort') {
              const before = h.emissions;
              const beforeHistory = h.history.getSnapshot();
              const beforeRows = h.engine.getCollectionRows('items');
              const currentA = h.engine.getBlackboard().get('a');
              const nextA = currentA?.kind === 'value' ? Number(currentA.value) + op.a : op.a;
              h.setForceDerivationCycle(true);
              expect(() => setValue(h, 'a', nextA)).toThrow(ErrorCode.MaxDerivationPassesExceeded);
              h.setForceDerivationCycle(false);
              expect(h.emissions).toBe(before);
              expect(h.history.getSnapshot()).toEqual(beforeHistory);
              expect(h.engine.getCollectionRows('items')).toEqual(beforeRows);
            } else if (op.kind === 'append') {
              h.engine.appendItem('items', { name: 'row' });
            } else if (op.kind === 'remove') {
              const rows = h.engine.getCollectionRows('items');
              if (rows.length > 0) {
                const chosen = rows[op.index % rows.length];
                assert.isDefined(chosen);
                h.engine.removeItem('items', chosen.index);
                expect(h.engine.resolveCollectionPath('items', chosen.key, 'name')).toBe('');
              }
            } else if (op.kind === 'undo') {
              h.history.undo();
            } else if (op.kind === 'redo') {
              h.history.redo();
            } else if (op.kind === 'recompile') {
              h.engine.compile(BASE_SCHEMA);
              expect(h.history.canUndo()).toBe(false);
              expect(h.history.canRedo()).toBe(false);
            } else if (op.kind === 'start-async') {
              const nodeA = h.engine.getBlackboard().get('a');
              const val = nodeA?.kind === 'value' ? nodeA.value : 0;
              void h.asyncService.validateAsync('a', val);
              await flushTimersAndMicrotasks();
            } else if (op.kind === 'resolve-async' && h.pending.length > 0) {
              const task = h.pending.splice(op.index % h.pending.length, 1)[0];
              if (!task) continue;
              const isCurrent = task.epoch === h.asyncService.getPathEpoch('a');
              const beforeHistory = h.history.getSnapshot();
              const beforeEmissions = h.emissions;
              const beforeValidationCount = h.validationNotifications;
              task.deferred.resolve({
                path: 'a',
                valid: op.valid,
                ...(op.valid ? {} : { message: task.tag }),
              });
              await flushTimersAndMicrotasks();
              // I5: async validation settlement never emits ChangeSet or mutates history
              expect(h.history.getSnapshot()).toEqual(beforeHistory);
              expect(h.emissions).toBe(beforeEmissions);
              if (isCurrent) {
                expect(h.validationNotifications).toBeGreaterThan(beforeValidationCount);
              } else {
                // I4: stale async completion must never taint validation results
                const allMessages = h.validation.getValidationResults().flatMap((r) => r.errors.map((e) => e.message));
                expect(allMessages).not.toContain(task.tag);
              }
            }

            // DAG consistency invariant: sum === a + b
            const a = h.engine.getBlackboard().get('a');
            const b = h.engine.getBlackboard().get('b');
            const sum = h.engine.getBlackboard().get('sum');
            expect(a?.kind === 'value' && typeof a.value === 'number').toBe(true);
            expect(b?.kind === 'value' && typeof b.value === 'number').toBe(true);
            if (a?.kind === 'value' && b?.kind === 'value' && sum?.kind === 'value') {
              expect(sum.value).toBe(Number(a.value) + Number(b.value));
            }

            // Row identity invariant: exact match with concrete schema indices, unique keys
            const rows = h.engine.getCollectionRows('items');
            const schemaIndices = listCollectionIndices(h.engine.getSchema(), 'items');
            expect(rows.map((row) => row.index)).toEqual(schemaIndices);
            expect(new Set(rows.map((row) => row.key)).size).toBe(rows.length);
            for (const row of rows) {
              expect(h.engine.resolveCollectionPath('items', row.key, 'name')).toBe(`items[${row.index}].name`);
            }
          }

          // I6: getValidationSummary() awaits pending checks and never deadlocks
          const summaryPromise = h.validation.getValidationSummary();
          while (h.pending.length > 0) {
            const task = h.pending.shift();
            if (!task) break;
            task.deferred.resolve({ path: 'a', valid: true });
          }
          await flushTimersAndMicrotasks();
          const summary = await summaryPromise;
          expect(typeof summary.valid).toBe('boolean');
          h.destroy();
        },
      ),
      { numRuns: 30 },
    );
  });

  it('suppresses no-op SetValue and net-no-op A->B->A batches without emitting or checkpointing', () => {
    const h = createHarness();
    setValue(h, 'a', 4);
    const emissions = h.emissions;
    const depth = h.history.getSnapshot().depth.undo;

    setValue(h, 'a', 4);
    expect(h.emissions).toBe(emissions);
    expect(h.history.getSnapshot().depth.undo).toBe(depth);

    h.engine.batch((dispatch) => {
      dispatch({ type: CommandType.SetValue, path: 'a', payload: 99, origin: CommandOrigin.User });
      dispatch({ type: CommandType.SetValue, path: 'a', payload: 4, origin: CommandOrigin.User });
    });
    expect(h.emissions).toBe(emissions);
    expect(h.history.getSnapshot().depth.undo).toBe(depth);
    h.destroy();
  });

  it('rejects reentrant batch, execute, compile, importState, undo, and redo during emit', () => {
    const h = createHarness();
    setValue(h, 'a', 1);
    const snapshot = h.engine.exportState();

    const errors: Array<{ op: string; code: string }> = [];
    let observedEmitting = false;

    h.engine.subscribe(() => {
      observedEmitting = h.engine.isEmitting();
      const checks: Array<[string, () => unknown]> = [
        ['batch', () => h.engine.batch(() => {})],
        ['execute', () => h.engine.execute([])],
        ['compile', () => h.engine.compile(BASE_SCHEMA)],
        ['importState', () => h.engine.importState(snapshot)],
        ['removeItemByKey', () => h.engine.removeItemByKey('items', 'items#missing')],
        ['undo', () => h.history.undo()],
        ['redo', () => h.history.redo()],
      ];
      for (const [op, fn] of checks) {
        try {
          fn();
        } catch (err) {
          if (err instanceof WtProtocolError) {
            errors.push({ op, code: err.code });
          }
        }
      }
    });

    setValue(h, 'a', 2);
    expect(observedEmitting).toBe(true);
    expect(h.engine.isEmitting()).toBe(false);
    expect(errors).toEqual([
      { op: 'batch', code: ErrorCode.ReentrantTransaction },
      { op: 'execute', code: ErrorCode.ReentrantTransaction },
      { op: 'compile', code: ErrorCode.ReentrantTransaction },
      { op: 'importState', code: ErrorCode.ReentrantTransaction },
      { op: 'removeItemByKey', code: ErrorCode.ReentrantTransaction },
      { op: 'undo', code: ErrorCode.ReentrantTransaction },
      { op: 'redo', code: ErrorCode.ReentrantTransaction },
    ]);
    h.destroy();
  });

  it('rejects compile, undo, and redo inside an active batch with WtProtocolError', () => {
    const h = createHarness();
    setValue(h, 'a', 1);

    h.engine.batch(() => {
      expect(() => h.engine.compile(BASE_SCHEMA)).toThrow(WtProtocolError);
      try {
        h.engine.compile(BASE_SCHEMA);
      } catch (err) {
        expect((err as WtProtocolError).code).toBe(ErrorCode.RecompileInsideBatch);
      }
      try {
        h.history.undo();
      } catch (err) {
        expect((err as WtProtocolError).code).toBe(ErrorCode.UndoInsideBatch);
      }
      try {
        h.history.redo();
      } catch (err) {
        expect((err as WtProtocolError).code).toBe(ErrorCode.RedoInsideBatch);
      }
    });
    h.destroy();
  });

  it('exposes consistent history stacks to commit listeners during undo and captures reentrant dispatches', () => {
    const h = createHarness();
    setValue(h, 'a', 1);
    setValue(h, 'a', 2);

    let observedDuringUndo: {
      canUndo: boolean;
      canRedo: boolean;
      undo: number;
      redo: number;
    } | null = null;
    let triggered = false;
    h.engine.subscribe(() => {
      if (triggered) return;
      triggered = true;
      observedDuringUndo = {
        canUndo: h.history.canUndo(),
        canRedo: h.history.canRedo(),
        undo: h.history.depth().undo,
        redo: h.history.depth().redo,
      };
      // Re-entrant dispatch queued during undo commit must still be recorded as a new checkpoint
      h.engine.dispatch({
        type: CommandType.SetValue,
        path: 'b',
        payload: 7,
        origin: CommandOrigin.System,
      });
    });

    expect(h.history.undo()).toBe(true);
    expect(observedDuringUndo).toEqual({ canUndo: true, canRedo: true, undo: 1, redo: 1 });
    expect(h.engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 1 });
    expect(h.engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 7 });
    // After the queued re-entrant dispatch commits, undo stack has a new checkpoint and redo is cleared
    expect(h.history.depth()).toEqual({ undo: 2, redo: 0 });
    h.destroy();
  });

  it('isolates reentrant queue when a listener throws after enqueuing', () => {
    const h = createHarness();
    let secondRan = false;
    h.engine.subscribe(() => {
      if (secondRan) return;
      h.engine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 999,
        origin: CommandOrigin.System,
      });
      throw new Error('listener-1 failed');
    });
    h.engine.subscribe(() => {
      if (secondRan) return;
      secondRan = true;
      h.engine.dispatch({
        type: CommandType.SetValue,
        path: 'b',
        payload: 42,
        origin: CommandOrigin.System,
      });
    });

    setValue(h, 'a', 1);
    // Listener 1's queued command was isolated/rolled back; listener 2's command still drained
    expect(h.engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 1 });
    expect(h.engine.getBlackboard().get('b')).toEqual({ kind: 'value', value: 42 });
    h.destroy();
  });

  it('preserves sparse-index-safe row keys across removal, failed batch rollback, undo, and redo', () => {
    const h = createHarness();
    h.engine.appendItem('items', { name: 'first' });
    h.engine.appendItem('items', { name: 'second' });
    const rows = h.engine.getCollectionRows('items');
    expect(rows.map((r) => r.index)).toEqual([0, 1]);
    const [first, second] = rows;
    assert.isDefined(first);
    assert.isDefined(second);

    h.engine.removeItem('items', 0);
    expect(h.engine.getCollectionRows('items')).toEqual([second]);
    expect(h.engine.resolveCollectionPath('items', first.key, 'name')).toBe('');
    expect(h.engine.resolveCollectionPath('items', second.key, 'name')).toBe('items[1].name');

    // Failed batch appending a row must roll back row keys and rowKeySeq cleanly
    expect(() => {
      h.engine.batch((dispatch) => {
        dispatch({
          type: CommandType.AppendItem,
          path: 'items',
          payload: { name: 'ghost' },
          origin: CommandOrigin.User,
        });
        throw new Error('abort batch');
      });
    }).toThrow('abort batch');
    expect(h.engine.getCollectionRows('items')).toEqual([second]);
    expect(h.engine.resolveCollectionPath('items', second.key, 'name')).toBe('items[1].name');

    h.history.undo();
    expect(h.engine.getCollectionRows('items')).toEqual([first, second]);
    expect(h.engine.resolveCollectionPath('items', first.key, 'name')).toBe('items[0].name');
    expect(h.engine.resolveCollectionPath('items', second.key, 'name')).toBe('items[1].name');

    h.history.redo();
    expect(h.engine.getCollectionRows('items')).toEqual([second]);
    expect(h.engine.resolveCollectionPath('items', second.key, 'name')).toBe('items[1].name');

    // Importing identical field values with different rowKeys still emits so adapters stay in sync
    const exported = h.engine.exportState();
    const renamedSnapshot = {
      ...exported,
      rowKeys: { items: [{ key: 'items#99', index: 1 }] },
      order: { items: ['items#99'] },
    };
    const emissionsBefore = h.emissions;
    h.engine.importState(renamedSnapshot);
    expect(h.emissions).toBe(emissionsBefore + 1);
    expect(h.engine.getCollectionRows('items')).toEqual([{ key: 'items#99', index: 1 }]);
    expect(h.engine.resolveCollectionPath('items', 'items#99', 'name')).toBe('items[1].name');
    h.destroy();
  });

  it('never deadlocks getValidationSummary() across undo, compile, or engine.destroy() (I6)', async () => {
    for (const action of ['undo', 'compile', 'destroy'] as const) {
      const h = createHarness();
      setValue(h, 'a', 1);
      void h.asyncService.validateAsync('a', 1);
      await flushTimersAndMicrotasks();
      expect(h.pending).toHaveLength(1);

      const summaryPromise = h.validation.getValidationSummary();
      if (action === 'undo') h.history.undo();
      else if (action === 'compile') h.engine.compile(BASE_SCHEMA);
      else h.engine.destroy();

      const summary = await summaryPromise;
      expect(summary.valid).toBe(true);
      if (action !== 'destroy') h.destroy();
    }
  });

  it('does not duplicate sync errors when both sync and async rules fail on the same field', async () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      name: {
        value: '',
        validations: [{ rule: ValidationRuleName.Required, message: 'Name is required' }],
      },
    });
    const asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
    asyncService.registerAsyncValidator('name', async () => ({
      path: 'name',
      valid: false,
      message: 'Remote rejected',
    }));

    await asyncService.validateAsync('name', '');
    const summary = await validation.getValidationSummary();
    expect(summary.errorsByPath['name']).toEqual(['Name is required', 'Remote rejected']);
    expect(validation.getFieldSlice('name').validation?.errors.map((e) => e.message)).toEqual([
      'Name is required',
      'Remote rejected',
    ]);

    asyncService.destroy();
    validation.destroy();
    engine.destroy();
  });
});
