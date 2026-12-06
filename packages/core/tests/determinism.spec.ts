import { describe, expect, it } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, TimeZone } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { WtProtocolError } from '../src/core/errors';
import { PrecisionMode, type ActionCommand, type WtSchema } from '../src/core/model';

function createSequenceIdGenerator(prefix: string): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    return `${prefix}-${seq}`;
  };
}

function createSteppingClock(startMs: number, stepMs: number): () => number {
  let current = startMs;
  return () => {
    const value = current;
    current += stepMs;
    return value;
  };
}

describe('Determinism contract', () => {
  it('replays identical ChangeSets and exported state across two engines with injected runtime sources', () => {
    const schema: WtSchema = {
      rate: { value: '100', precision: PrecisionMode.Decimal },
      qty: { value: '2', precision: PrecisionMode.Decimal },
      today: { rule: 'TODAY()' },
      daysSinceEpochDate: { rule: "DATE_DIFF(TODAY(), '2026-06-01')" },
      total: { rule: 'rate * qty', precision: PrecisionMode.Decimal },
      items: {
        collection: {
          itemSchema: {
            amount: { value: 0 },
            doubled: { rule: 'amount * 2' },
          },
        },
      },
      itemsTotal: { rule: 'SUM(items[*].doubled)' },
    };

    const commands: ActionCommand[] = [
      { type: CommandType.SetValue, path: 'qty', payload: '5', origin: CommandOrigin.User },
      { type: CommandType.AppendItem, path: 'items', payload: { amount: 12 } },
      { type: CommandType.SetValue, path: 'rate', payload: '125.5', origin: CommandOrigin.User },
    ];

    const startMs = Date.UTC(2026, 5, 15, 1, 30, 0);
    const engineA = new WtEngine({
      clock: createSteppingClock(startMs, 1000),
      timeZone: TimeZone.Utc,
      idGenerator: createSequenceIdGenerator('txn'),
    });
    const engineB = new WtEngine({
      clock: createSteppingClock(startMs, 1000),
      timeZone: TimeZone.Utc,
      idGenerator: createSequenceIdGenerator('txn'),
    });

    try {
      engineA.compile(schema, { schemaVersion: '1.0' });
      engineB.compile(schema, { schemaVersion: '1.0' });

      const resultsA = commands.map((cmd) => engineA.dispatch(cmd));
      const resultsB = commands.map((cmd) => engineB.dispatch(cmd));

      expect(resultsA).toEqual(resultsB);
      expect(resultsA[0]?.transactionId).toBe('txn-1');
      expect(resultsA[1]?.transactionId).toBe('txn-2');
      expect(resultsA[2]?.transactionId).toBe('txn-3');
      expect(engineA.exportState()).toEqual(engineB.exportState());

      const emptyA = engineA.removeItemByKey('items', 'items#missing');
      const emptyB = engineB.removeItemByKey('items', 'items#missing');
      expect(emptyA).toEqual(emptyB);
      expect(emptyA.transactionId).toBe('txn-4');
    } finally {
      engineA.destroy();
      engineB.destroy();
    }
  });

  it('evaluates TODAY() consistently across IANA time zone boundaries', () => {
    // 2026-06-15T01:30:00Z -> LA is 2026-06-14 (UTC-7), UTC is 2026-06-15, Tokyo is 2026-06-15 (UTC+9)
    const earlyUtcMs = Date.UTC(2026, 5, 15, 1, 30, 0);
    // 2026-06-15T22:30:00Z -> LA is 2026-06-15 (UTC-7), UTC is 2026-06-15, Tokyo is 2026-06-16 (UTC+9)
    const lateUtcMs = Date.UTC(2026, 5, 15, 22, 30, 0);

    const readToday = (epochMs: number, timeZone?: string): unknown => {
      const engine = new WtEngine({
        clock: () => epochMs,
        ...(timeZone !== undefined ? { timeZone } : {}),
      });
      try {
        engine.compile({
          today: { rule: 'TODAY()' },
          decimalToday: { rule: 'TODAY()', precision: PrecisionMode.Decimal },
        });
        const std = engine.getBlackboard().get('today');
        const dec = engine.getBlackboard().get('decimalToday');
        expect(std).toEqual(dec);
        return std?.kind === 'value' ? std.value : undefined;
      } finally {
        engine.destroy();
      }
    };

    expect(readToday(earlyUtcMs)).toBe('2026-06-15');
    expect(readToday(earlyUtcMs, TimeZone.Utc)).toBe('2026-06-15');
    expect(readToday(earlyUtcMs, 'America/Los_Angeles')).toBe('2026-06-14');
    expect(readToday(earlyUtcMs, 'Asia/Tokyo')).toBe('2026-06-15');

    expect(readToday(lateUtcMs, TimeZone.Utc)).toBe('2026-06-15');
    expect(readToday(lateUtcMs, 'America/Los_Angeles')).toBe('2026-06-15');
    expect(readToday(lateUtcMs, 'Asia/Tokyo')).toBe('2026-06-16');
  });

  it('rejects invalid or blank IANA timeZone values with WtProtocolError at construction', () => {
    for (const badZone of ['', '   ', ' UTC ', 'Mars/Olympus_Mons', 'Invalid/Zone']) {
      let thrown: unknown;
      try {
        new WtEngine({ timeZone: badZone });
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(WtProtocolError);
      expect((thrown as WtProtocolError).code).toBe(ErrorCode.InvalidTimeZone);
    }
  });

  it('returns EvalInvalidArgument if an injected clock produces a non-finite timestamp', () => {
    const engine = new WtEngine({
      clock: () => Number.NaN,
      timeZone: TimeZone.Utc,
    });
    try {
      engine.compile({ today: { rule: 'TODAY()' } });
      const node = engine.getBlackboard().get('today');
      expect(node?.kind).toBe('error');
      if (node?.kind === 'error') {
        expect(node.error.code).toBe(ErrorCode.EvalInvalidArgument);
      }
    } finally {
      engine.destroy();
    }
  });

  it('does not implicitly recalculate TODAY() when the injected clock advances across midnight', () => {
    let nowMs = Date.UTC(2026, 5, 15, 23, 59, 0);
    const engine = new WtEngine({
      clock: () => nowMs,
      timeZone: TimeZone.Utc,
    });

    try {
      engine.compile({
        unrelated: { value: 1 },
        effectiveDate: { value: '2026-06-15' },
        todaySnapshot: { rule: 'TODAY()' },
        reactiveDays: { rule: "DATE_DIFF(effectiveDate, '2026-06-01')" },
        triggeredByDep: { rule: 'IF(unrelated > 0, TODAY(), TODAY())' },
      });

      expect(engine.getBlackboard().get('todaySnapshot')).toEqual({
        kind: 'value',
        value: '2026-06-15',
      });
      expect(engine.getBlackboard().get('reactiveDays')).toEqual({
        kind: 'value',
        value: 14,
      });

      // Advance clock across UTC midnight to 2026-06-16.
      nowMs = Date.UTC(2026, 5, 16, 0, 5, 0);

      // TODAY() does not subscribe to clock changes; existing value remains unchanged.
      expect(engine.getBlackboard().get('todaySnapshot')).toEqual({
        kind: 'value',
        value: '2026-06-15',
      });

      // Updating an unrelated field only recomputes rules depending on it, not todaySnapshot.
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'unrelated',
        payload: 2,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('todaySnapshot')).toEqual({
        kind: 'value',
        value: '2026-06-15',
      });
      expect(engine.getBlackboard().get('triggeredByDep')).toEqual({
        kind: 'value',
        value: '2026-06-16',
      });

      // Reactive date updates work explicitly through an input field such as effectiveDate.
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'effectiveDate',
        payload: '2026-06-16',
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('reactiveDays')).toEqual({
        kind: 'value',
        value: 15,
      });
    } finally {
      engine.destroy();
    }
  });
});
