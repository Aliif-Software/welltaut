import { deepStrictEqual, strictEqual, throws } from 'node:assert';
import { appendFileSync } from 'node:fs';

import fc from 'fast-check';
import { expect, it, vi } from 'vitest';

import {
  AsyncValidationService,
  CommandType,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  importStructuredData,
} from '../src';
import {
  getAdapterSnapshot,
  subscribeAdapter,
  type AdapterEvent,
  type AdapterSnapshot,
} from '../src/adapter';
import { metadata, patch } from './structured-fixtures';

const seeds = [23017, 78131, 12041, 20261217];
if (process.env.WT_ADAPTER_SEED) seeds.push(Number(process.env.WT_ADAPTER_SEED));
const step = fc.record({
  kind: fc.constantFrom(
    'write',
    'equal',
    'edit',
    'clear',
    'nested',
    'abort',
    'compile',
    'declare',
    'queue',
    'replace',
    'structured',
    'import',
    'preview',
    'validation-preview',
    'subscribe',
    'detach',
    'start',
    'settle',
    'cancel',
  ),
  n: fc.nat(3),
});
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;
const required = { rule: ValidationRuleName.Required, message: 'Missing' };
const remote = 'remote';

function initial() {
  return {
    clocks: { version: 1, state: 1, schema: 1, validation: 3, draft: 1 },
    value: 1 as number | string,
    draft: '',
    required: true,
    pending: false,
    failed: false,
  };
}

function source(path: string) {
  const engine = new WtEngine({ clock: () => 0, idGenerator: () => 'fixed' });
  const validation = new WtValidation(engine);
  const service = new AsyncValidationService(validation, { debounceMs: 0 });
  service.registerAsyncValidator(remote, async () => ({
    path: remote,
    valid: false,
    message: 'Unavailable',
  }));
  const schema = { [path]: { value: 1, validations: [required] }, [remote]: { value: 1 } };
  engine.compile(schema);
  return { engine, validation, service, schema };
}

// The reference tracks only primitive inputs, public clocks and registration order.
// No expected value depends on a Core change set, selector, frame or validation result.
async function trace(nested: boolean, steps: Step[], counts: Record<string, number>) {
  const path = nested ? 'q.qty' : 'qty';
  const set = (payload: string | number) =>
    ({ type: CommandType.SetValue, path, payload }) as const;
  let live = source(path);
  let model = initial();
  let owner = 0;
  let serial = 0;
  const registrations = new Map<number, boolean>();
  const stops = new Map<number, () => void>();
  const expected: unknown[] = [];
  const observed: unknown[] = [];
  const queued: number[] = [];
  const snapshots = new Map<string, AdapterSnapshot>();
  const identities = new Set<AdapterSnapshot>();
  function view() {
    return {
      owner,
      value: model.value,
      draft: model.draft,
      valid: !model.draft && !(model.required && model.value === '') && !model.failed,
      pending: model.pending,
    };
  }
  function read() {
    const { validation, service } = live;
    const slice = validation.getFieldSlice(path);
    return {
      owner,
      value: slice.value,
      draft: slice.draft?.text ?? '',
      valid: validation.getValidationStatus().valid,
      pending: service.getPendingPaths().length > 0,
    };
  }
  function inspect(paired: boolean, event?: AdapterEvent) {
    const snapshot = getAdapterSnapshot(live.engine, paired ? live.validation : undefined);
    const key = [owner, paired, snapshot.version, snapshot.validation, snapshot.draft].join('/');
    const previous = snapshots.get(key);
    if (previous) strictEqual(snapshot, previous);
    else {
      strictEqual(identities.has(snapshot), false);
      identities.add(snapshot);
      snapshots.set(key, snapshot);
    }
    if (event) strictEqual(event.snapshot, snapshot);
    return snapshot;
  }
  function subscribe(paired: boolean) {
    const id = ++serial;
    const generation = owner;
    registrations.set(id, paired);
    stops.set(
      id,
      subscribeAdapter(
        live.engine,
        (event) => {
          observed.push([
            id,
            generation,
            inspect(paired, event),
            read(),
            event.compiled,
            !!event.changeSet,
            event.draftChange?.kind,
          ]);
          while (queued.length) live.engine.dispatch(set(queued.shift() ?? 0));
        },
        paired ? live.validation : undefined,
      ),
    );
  }
  const clocks = (paired: boolean) => ({
    ...model.clocks,
    ...(paired ? {} : { validation: 0, draft: 0 }),
  });
  function publish(
    state: boolean,
    schema: boolean,
    status: boolean,
    draft?: 'edit' | 'reset',
    compiled = false,
  ) {
    if (state || schema) model.clocks.version++;
    if (state) model.clocks.state++;
    if (schema) model.clocks.schema++;
    if (status) model.clocks.validation++;
    if (draft) model.clocks.draft++;
    for (const [id, paired] of registrations) {
      if (state || schema || (paired && (status || draft)))
        expected.push([
          id,
          owner,
          clocks(paired),
          view(),
          compiled,
          state && !compiled,
          paired ? draft : undefined,
        ]);
    }
  }
  function write(next: string | number) {
    const changed = model.value !== next;
    const status = changed || !!model.draft;
    model.value = next;
    model.draft = '';
    publish(changed, false, status, 'reset');
  }
  function compare() {
    deepStrictEqual(inspect(true), clocks(true));
    deepStrictEqual(inspect(false), clocks(false));
    deepStrictEqual(read(), view());
    deepStrictEqual(observed, expected);
    observed.length = expected.length = 0;
  }
  subscribe(false);
  subscribe(true);
  try {
    compare();
    for (const { kind, n } of steps) {
      counts[kind] = (counts[kind] ?? 0) + 1;
      const { engine, validation, service, schema } = live;
      const next = n || '';
      switch (kind) {
        case 'replace': {
          engine.destroy();
          const old = [...stops.values()];
          registrations.clear();
          stops.clear();
          owner++;
          model = initial();
          live = source(path);
          subscribe(true);
          for (const stop of old) stop();
          break;
        }
        case 'subscribe':
          subscribe(n % 2 === 1);
          break;
        case 'detach': {
          const id = [...registrations.keys()][n % registrations.size];
          if (id !== undefined) {
            registrations.delete(id);
            stops.get(id)?.();
            stops.get(id)?.();
            stops.delete(id);
          }
          break;
        }
        case 'compile':
          model = { ...initial(), clocks: model.clocks };
          publish(true, true, true, 'reset', true);
          engine.compile(schema);
          break;
        case 'preview':
          engine.withPreview([set(next)], () => {
            deepStrictEqual(inspect(true), clocks(true));
            deepStrictEqual(observed, []);
          });
          break;
        case 'validation-preview':
          validation.withPreview([set(next)], () => {
            deepStrictEqual(inspect(true), clocks(true));
            deepStrictEqual(observed, []);
          });
          break;
        case 'abort':
          throws(
            () =>
              engine.batch((send) => {
                send(set(next));
                validation.setDraft(path, { text: 'staged', message: 'Invalid' });
                deepStrictEqual(inspect(true), clocks(true));
                throw new Error('discard');
              }),
            /discard/,
          );
          break;
        case 'nested':
          write(next);
          engine.batch((send) => {
            throws(
              () =>
                engine.batch((inner) => {
                  inner(metadata(path, { validations: [] }));
                  throw new Error('savepoint');
                }),
              /savepoint/,
            );
            send(set(next));
          });
          break;
        case 'queue': {
          const drain = registrations.size > 0;
          if (drain) queued.push(n + 10, n + 20);
          write(model.value === 4 ? 5 : 4);
          const payload = model.value;
          if (drain) {
            write(n + 10);
            write(n + 20);
          }
          engine.dispatch(set(payload));
          break;
        }
        case 'write':
        case 'equal': {
          const value = kind === 'write' ? next : model.value;
          write(value);
          engine.dispatch(set(value));
          break;
        }
        case 'import': {
          const status = model.pending || model.failed || !!model.draft;
          model.pending = model.failed = false;
          model.draft = '';
          publish(false, false, status, 'reset');
          engine.importState(engine.exportState());
          break;
        }
        case 'structured':
          write(next);
          importStructuredData(engine, nested ? { q: { qty: next } } : { qty: next }, patch);
          break;
        case 'declare':
          model.required = !model.required;
          model.draft = '';
          publish(false, true, true, 'reset');
          engine.dispatch(metadata(path, { validations: model.required ? [required] : [] }));
          break;
        case 'edit':
        case 'clear': {
          const text = kind === 'clear' ? '' : String(n);
          if (text !== model.draft) {
            const status = !!text !== !!model.draft;
            model.draft = text;
            publish(false, false, status, 'edit');
          }
          validation.setDraft(path, text ? { text, message: 'Invalid' } : undefined);
          break;
        }
        case 'start':
          model.pending = true;
          model.failed = false;
          publish(false, false, true);
          void service.validateAsync(remote, 1);
          break;
        case 'cancel':
          if (model.pending || model.failed) {
            model.pending = model.failed = false;
            publish(false, false, true);
          }
          service.cancelPendingValidation(remote);
          break;
        case 'settle':
          if (model.pending) {
            model.pending = false;
            model.failed = true;
            publish(false, false, true);
          }
          await vi.advanceTimersByTimeAsync(0);
          break;
      }
      compare();
    }
  } finally {
    live.engine.destroy();
  }
}

for (const nested of [false, true]) {
  it.each(seeds)(
    'matches the committed ' + (nested ? 'nested' : 'flat') + ' observer trace for seed %i',
    async (seed) => {
      const counts: Record<string, number> = {};
      const numRuns = Number(process.env.WT_ADAPTER_RUNS ?? 25);
      vi.useFakeTimers();
      try {
        await fc.assert(
          fc.asyncProperty(fc.array(step, { minLength: 40, maxLength: 40 }), async (steps) => {
            await trace(nested, steps, counts);
          }),
          { seed, numRuns, endOnFailure: !!process.env.WT_ADAPTER_DEBUG },
        );
        expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(40 * numRuns);
        if (process.env.WT_ADAPTER_TRACE)
          appendFileSync(
            process.env.WT_ADAPTER_TRACE,
            JSON.stringify({ nested, seed, numRuns, counts }) + '\n',
          );
      } finally {
        vi.useRealTimers();
      }
    },
    30_000,
  );
}
