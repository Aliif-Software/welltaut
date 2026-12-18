import { appendFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CommandType, WtEngine, WtValidation, type WtSchema } from '../src';
import { getAdapterSnapshot, subscribeAdapter, type AdapterEvent } from '../src/adapter';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { getEngineInternalHost } from '../src/core/engine-internal';
import { StateVersion } from '../src/core/state-version';
import { measure } from './order-work';

const sizes = [256, 1024, 4096];
const subscribers = [1, 32, 1024];
const timeout = 30_000;
const fieldPaths = Symbol.for('welltaut.adapter.fields.v1');

function report(record: object) {
  if (process.env.WT_ADAPTER_COUNTS)
    appendFileSync(process.env.WT_ADAPTER_COUNTS, JSON.stringify(record) + '\n');
}

function fixture(n: number) {
  const blackboard = new InMemoryBlackboard();
  const engine = new WtEngine({ blackboard });
  engine.compile({
    factor: { value: 1 },
    items: {
      collection: {
        itemSchema: {
          price: { value: 1 },
          total: {
            rule: 'price * factor',
            validations: [{ rule: 'value > 0', message: 'Positive' }],
          },
        },
      },
    },
  });
  engine.importState({
    version: StateVersion.Legacy,
    errors: {},
    values: {},
    rowKeys: { items: Array.from({ length: n }, (_, index) => ({ index, key: String(index) })) },
  });
  return { engine, validation: new WtValidation(engine), blackboard };
}

function count(
  { engine, validation, blackboard }: ReturnType<typeof fixture>,
  n: number,
  listeners: number,
  kind: 'local' | 'fanout' | 'rollback',
  payload: number,
) {
  const path = kind === 'fanout' ? 'factor' : 'items[0].price';
  const command = { type: CommandType.SetValue, path, payload } as const;
  const initial = getAdapterSnapshot(engine, validation);
  let calls = 0,
    broken = 0,
    copies = 0,
    snapshots = 0,
    events = 0;
  let previous: AdapterEvent | undefined;
  const listener = (event: AdapterEvent) => {
    calls++;
    if (previous && event !== previous) broken++;
    previous = event;
    if (
      getAdapterSnapshot(engine, validation) !== event.snapshot ||
      !Object.isFrozen(event.snapshot)
    )
      broken++;
  };
  const stops = Array.from({ length: listeners }, () =>
    subscribeAdapter(engine, listener, validation),
  );
  const freeze = Object.freeze;
  const snapshot = blackboard.snapshot;
  try {
    blackboard.snapshot = () => {
      copies++;
      return snapshot.call(blackboard);
    };
    Object.freeze = ((value: unknown) => {
      if (value && typeof value === 'object') {
        if ('version' in value && 'draft' in value && 'validation' in value && 'state' in value)
          snapshots++;
        if ('snapshot' in value && 'compiled' in value) events++;
      }
      return freeze(value);
    }) as typeof Object.freeze;
    const work = measure(engine, 'adapter-' + kind, n, () => {
      if (kind === 'rollback') {
        const cancelled = new Error('rollback');
        try {
          engine.batch((send) => {
            send(command);
            if (getAdapterSnapshot(engine, validation) !== initial) broken++;
            throw cancelled;
          });
        } catch (error) {
          if (error !== cancelled) throw error;
        }
      } else engine.dispatch(command);
      for (let i = 0; i < 64; i++) {
        const expected = previous?.snapshot ?? initial;
        if (getAdapterSnapshot(engine, validation) !== expected) broken++;
      }
    });
    const changes = Object.keys(previous?.changeSet?.changes ?? {});
    const affected =
      previous && (Reflect.get(previous, fieldPaths) as readonly string[] | undefined);
    const record = {
      kind,
      n,
      listeners,
      calls,
      broken,
      copies,
      snapshots,
      events,
      changed: changes.length,
      affected: affected?.length ?? 0,
      ...work,
    };
    report(record);
    return record;
  } finally {
    Object.freeze = freeze;
    delete (blackboard as Partial<InMemoryBlackboard>).snapshot;
    for (const stop of stops) stop();
  }
}

describe('committed adapter work', () => {
  it.each(sizes)('routes a bare metadata edit to one of %i field subscriptions', (n) => {
    const engine = new WtEngine();
    const schema: WtSchema = {};
    const listeners = new Map<string, () => void>();
    const target = 'field' + (n - 1);
    let events = 0;
    let lookups = 0;
    let calls = 0;
    let unrelated = 0;
    for (let i = 0; i < n; i++) {
      const path = 'field' + i;
      schema[path] = { value: i };
      listeners.set(path, () => {
        calls++;
        if (path !== target) unrelated++;
      });
    }
    engine.compile(schema);
    // Mirror the field subscription hub. An absent path list means refresh all.
    const stop = subscribeAdapter(engine, (event) => {
      events++;
      const affected = Reflect.get(event, fieldPaths) as readonly string[] | undefined;
      for (const path of affected ?? listeners.keys()) {
        lookups++;
        listeners.get(path)?.();
      }
    });
    try {
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: target,
        payload: { validations: [] },
      });
      const counts = { events, lookups, calls, unrelated };
      report({ kind: 'bare-metadata', n, ...counts });
      expect(counts).toEqual({ events: 1, lookups: 1, calls: 1, unrelated: 0 });
    } finally {
      stop();
      engine.destroy();
    }
  });

  it.each(subscribers)(
    'scales with the changed fields and %i live registrations',
    (listeners) => {
      let small: ReturnType<typeof count> | undefined;
      let wide: ReturnType<typeof count> | undefined;
      for (const n of sizes) {
        const pair = fixture(n);
        try {
          const local = count(pair, n, listeners, 'local', 2);
          const fanout = count(pair, n, listeners, 'fanout', 3);
          const rollback = count(pair, n, listeners, 'rollback', 4);
          expect(rollback).toMatchObject({
            calls: 0,
            broken: 0,
            events: 0,
            snapshots: 0,
            copies: 0,
            affected: 0,
          });
          for (const work of [local, fanout]) {
            expect(work).toMatchObject({
              calls: listeners,
              broken: 0,
              snapshots: 1,
              events: 1,
              copies: 0,
              schema: 0,
              schemaScans: 0,
              resultLists: 0,
              rowCopies: 0,
              checkpoints: 0,
              exports: 0,
            });
          }
          expect(local).toMatchObject({ changed: 2, affected: 2, evaluations: 1 });
          expect(fanout).toMatchObject({ changed: n + 1, affected: n + 1, evaluations: n });
          for (const key of [
            'maps',
            'sets',
            'evaluations',
            'edges',
            'plans',
            'validations',
            'visibility',
            'affected',
            'changed',
          ] as const) {
            if (small) expect(local[key], 'local ' + key).toBe(small[key]);
            if (wide) expect(fanout[key], 'fanout ' + key).toBeLessThanOrEqual(5 * wide[key]);
          }
          small = local;
          wide = fanout;
        } finally {
          pair.engine.destroy();
        }
      }
    },
    timeout,
  );

  it(
    'visits two changed fields once with 50,000 fields and no whole-state copies',
    () => {
      const schema: WtSchema = { a: { value: 1 }, b: { rule: 'a + 1' } };
      const n = 50_000;
      for (let i = 2; i < n; i++) schema['sibling' + i] = { value: i };
      const blackboard = new InMemoryBlackboard();
      const engine = new WtEngine({ blackboard });
      engine.compile(schema);
      const validation = new WtValidation(engine);
      let calls = 0,
        copies = 0,
        affected = 0;
      const stop = subscribeAdapter(
        engine,
        (event) => {
          calls++;
          const fields = Reflect.get(event, fieldPaths) as readonly string[];
          affected += fields.length;
        },
        validation,
      );
      const snapshot = blackboard.snapshot;
      try {
        blackboard.snapshot = () => {
          copies++;
          return snapshot.call(blackboard);
        };
        const work = measure(engine, 'adapter-large', n, () => {
          engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
        });
        const record = { kind: 'large', n, calls, copies, affected, ...work };
        report(record);
        expect(record).toMatchObject({
          calls: 1,
          affected: 2,
          evaluations: 1,
          copies: 0,
          sibling: 0,
          schemaScans: 0,
          resultLists: 0,
        });
      } finally {
        delete (blackboard as Partial<InMemoryBlackboard>).snapshot;
        stop();
        engine.destroy();
      }
    },
    timeout,
  );

  it.each(sizes)(
    'releases all registrations through %i owner swaps including late handles',
    (n) => {
      const stops: (() => void)[] = [];
      let visits = 0,
        retained = 0;
      const visit = () => {
        visits++;
      };
      for (let i = 0; i < n; i++) {
        const engine = new WtEngine();
        engine.compile({ x: { value: 0 } });
        const validation = new WtValidation(engine);
        const publisher = getEngineInternalHost(engine).adapters;
        const live = Reflect.get(publisher, 'listeners') as ReadonlySet<unknown>;
        stops.push(subscribeAdapter(engine, visit), subscribeAdapter(engine, visit, validation));
        validation.destroy();
        retained += Math.abs(live.size - 1);
        engine.destroy();
        retained += live.size;
        engine.compile({ x: { value: i } });
        engine.destroy();
      }
      for (const stop of stops) {
        stop();
        stop();
      }
      report({ kind: 'owners', n, retained, visits });
      expect({ retained, visits }).toEqual({ retained: 0, visits: 0 });
    },
    timeout,
  );
});
