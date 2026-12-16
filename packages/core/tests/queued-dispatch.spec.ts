import { describe, expect, it, vi } from 'vitest';

import { CommandType, ErrorCode, WtEngine, type ChangeSet } from '../src';

const invalid = { type: CommandType.SetValue, path: 'computed', payload: 9 } as const;
const valid = { type: CommandType.SetValue, path: 'input', payload: 3 } as const;

function enqueuePair(engine: WtEngine): ChangeSet[] {
  const queued: ChangeSet[] = [];
  engine.compile({ input: { value: 1 }, computed: { rule: 'input * 2' } });
  const unsubscribe = engine.subscribe(() => {
    unsubscribe();
    queued.push(engine.dispatch(invalid), engine.dispatch(valid));
  });
  engine.dispatch({ ...valid, payload: 2 });
  return queued;
}

describe('queued dispatch errors', () => {
  it('reports a rejected command and commits the following command', () => {
    const onQueuedDispatchError = vi.fn();
    const logger = { error: vi.fn() };
    const engine = new WtEngine({ onQueuedDispatchError, logger });
    const queued = enqueuePair(engine);
    expect(queued.map((change) => change.changes)).toEqual([{}, {}]);
    expect(engine.explain('computed').value).toBe(6);
    expect(onQueuedDispatchError).toHaveBeenCalledExactlyOnceWith(
      invalid,
      expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('validates malformed runtime entries without leaving the queue blocked', () => {
    const onQueuedDispatchError = vi.fn();
    const engine = new WtEngine({ onQueuedDispatchError });
    engine.compile({ input: { value: 1 } });
    const stop = engine.subscribe(() => {
      stop();
      engine.dispatch(null as unknown as typeof invalid);
      engine.dispatch(valid);
    });
    engine.dispatch({ ...valid, payload: 2 });
    expect(engine.explain('input').value).toBe(3);
    expect(onQueuedDispatchError).toHaveBeenCalledWith(
      null,
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
  });

  it('falls back to the logger and continues draining', () => {
    const logger = { error: vi.fn() };
    const engine = new WtEngine({ logger });
    enqueuePair(engine);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
    );
    expect(engine.explain('computed').value).toBe(6);
  });

  it('isolates a throwing error callback without resetting the dispatch limit', () => {
    const logger = { error: vi.fn() };
    const failure = new Error('observer failure');
    const engine = new WtEngine({
      maxReentrantQueueDepth: 2,
      onQueuedDispatchError: () => {
        throw failure;
      },
      logger,
    });
    let limit: unknown;
    engine.subscribe(({ changes }) => {
      if (changes['input'] !== 3) return;
      try {
        engine.dispatch({ ...valid, payload: 4 });
      } catch (error) {
        limit = error;
      }
    });
    enqueuePair(engine);
    expect(engine.explain('computed').value).toBe(6);
    expect(logger.error).toHaveBeenCalledWith(expect.any(String), failure);
    expect(limit).toMatchObject({ code: ErrorCode.ReentrantTransaction });
  });
});
