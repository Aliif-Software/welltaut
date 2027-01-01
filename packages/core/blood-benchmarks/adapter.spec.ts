import { describe, expect, it } from 'vitest';

import { CommandType, WtEngine, WtValidation, type WtSchema } from '../src';
import { getAdapterSnapshot, subscribeAdapter, type AdapterEvent } from '../src/adapter';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { StateVersion } from '../src/core/state-version';
import { observeTraffic } from './traffic';

const sizes = [256, 1024, 4096];
const subscribers = [1, 32, 1024];
const timeout = 30_000;
const fieldPaths = Symbol.for('welltaut.adapter.fields.v1');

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
    if (getAdapterSnapshot(engine, validation) !== event.snapshot || !Object.isFrozen(event.snapshot)) broken++;
  };
  const stops = Array.from({ length: listeners }, () => subscribeAdapter(engine, listener, validation));
  const freeze = Object.freeze;
  const snapshot = blackboard.snapshot;
  try {
    blackboard.snapshot = () => {
      copies++;
      return snapshot.call(blackboard);
    };
    Object.freeze = ((value: unknown) => {
      if (value && typeof value === 'object') {
        if ('version' in value && 'draft' in value && 'validation' in value && 'state' in value) snapshots++;
        if ('snapshot' in value && 'compiled' in value) events++;
      }
      return freeze(value);
    }) as typeof Object.freeze;
    const { counts: work } = observeTraffic(engine, () => {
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
    const affected = previous && (Reflect.get(previous, fieldPaths) as readonly string[] | undefined);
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
      work,
    };
    return record;
  } finally {
    Object.freeze = freeze;
    delete (blackboard as Partial<InMemoryBlackboard>).snapshot;
    for (const stop of stops) stop();
  }
}

describe('adapter delivery and ABI traffic', () => {
  it.each(subscribers)(
    'preserves identity and skips snapshots for %i listeners',
    (listeners) => {
      let last;
      for (const n of sizes) {
        const pair = fixture(n);
        try {
          const local = count(pair, n, listeners, 'local', 2);
          const wide = count(pair, n, listeners, 'fanout', 3);
          const abort = count(pair, n, listeners, 'rollback', 4);
          expect(abort).toMatchObject({ calls: 0, broken: 0, events: 0, snapshots: 0, copies: 0, affected: 0 });
          for (const sample of [local, wide]) {
            expect(sample).toMatchObject({ calls: listeners, broken: 0, snapshots: 1, events: 1, copies: 0 });
            expect(sample.work.rows + sample.work.snapshots).toBe(0);
          }
          expect(local).toMatchObject({ changed: 2, affected: 2, work: { values: 2, invalidations: 1 } });
          expect(wide).toMatchObject({ changed: n + 1, affected: n + 1, work: { values: n + 1, invalidations: n } });
          if (last) {
            expect(local.work).toEqual(last.local);
            for (const key of ['calls', 'requestBytes', 'replyBytes'] as const)
              expect(wide.work[key], key).toBeLessThanOrEqual(5 * last.wide[key]);
          }
          last = { local: local.work, wide: wide.work };
        } finally {
          pair.engine.destroy();
        }
      }
    },
    timeout,
  );
  it(
    'touches two paths in a form of 50,000 fields',
    () => {
      const schema: WtSchema = { a: { value: 1 }, b: { rule: 'a+1' } };
      for (let i = 2; i < 50000; i++) schema['sibling' + i] = { value: i };
      const blackboard = new InMemoryBlackboard();
      const engine = new WtEngine({ blackboard });
      engine.compile(schema);
      const validation = new WtValidation(engine);
      let calls = 0,
        affected = 0,
        copies = 0;
      const off = subscribeAdapter(
        engine,
        (event) => {
          calls++;
          affected += (Reflect.get(event, fieldPaths) as readonly string[]).length;
        },
        validation,
      );
      const original = blackboard.snapshot;
      try {
        blackboard.snapshot = () => {
          copies++;
          return original.call(blackboard);
        };
        const { counts } = observeTraffic(engine, () =>
          engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 }),
        );
        expect({ calls, affected, copies }).toEqual({ calls: 1, affected: 2, copies: 0 });
        expect(counts.values).toBe(2);
        expect(counts.snapshots + counts.rows).toBe(0);
        expect(counts.replyBytes).toBeLessThan(1024);
      } finally {
        blackboard.snapshot = original;
        off();
        engine.destroy();
      }
    },
    timeout,
  );
});
