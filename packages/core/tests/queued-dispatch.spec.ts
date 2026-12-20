import { describe, expect, it, vi } from 'vitest';

import { CommandType, ErrorCode, WtEngine, type ChangeSet, type SetValueCommand } from '../src';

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

function onNextCommit(engine: WtEngine, callback: () => void): void {
  const stop = engine.subscribe(() => {
    stop();
    callback();
  });
}

describe('queued command snapshots', () => {
  it('keeps the full queue allowance after a subscriber catches a snapshot failure', () => {
    const engine = new WtEngine({ maxReentrantQueueDepth: 2 });
    engine.compile({ input: { value: 0 } });
    const failure = new Error('Cannot read payload');
    const unreadable: SetValueCommand = {
      ...valid,
      get payload(): never {
        throw failure;
      },
    };
    const errors: unknown[] = [];
    const commits: ChangeSet[] = [];
    onNextCommit(engine, () => {
      engine.subscribe((change) => commits.push(change));
      for (const command of [
        unreadable,
        { ...valid, payload: 1 },
        { ...valid, payload: 2 },
        unreadable,
      ]) {
        try {
          engine.dispatch(command);
        } catch (error) {
          errors.push(error);
        }
      }
    });
    engine.dispatch(valid);
    expect(commits.map(({ changes }) => changes.input)).toEqual([1, 2]);
    expect(errors).toEqual([
      failure,
      expect.objectContaining({ code: ErrorCode.ReentrantTransaction }),
    ]);
  });

  it('reserves capacity while a payload getter dispatches another command', () => {
    const engine = new WtEngine({ maxReentrantQueueDepth: 1 });
    engine.compile({ input: { value: 0 } });
    let nestedError: unknown;
    onNextCommit(engine, () => {
      engine.dispatch({
        ...valid,
        get payload() {
          try {
            engine.dispatch({ ...valid, payload: 2 });
          } catch (error) {
            nestedError = error;
          }
          return 1;
        },
      });
    });
    engine.dispatch(valid);
    expect(nestedError).toMatchObject({ code: ErrorCode.ReentrantTransaction });
    expect(engine.explain('input').value).toBe(1);
  });

  it('commits each submitted value when a subscriber reuses one command', () => {
    const engine = new WtEngine();
    engine.compile({ trigger: { value: false }, input: { value: 0 } });
    const command: SetValueCommand = { ...valid, payload: 1 };
    const commits: ChangeSet[] = [];
    onNextCommit(engine, () => {
      engine.subscribe((change) => commits.push(change));
      engine.dispatch(command);
      command.payload = 2;
      engine.dispatch(command);
      command.payload = 3;
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'trigger', payload: true });
    expect(commits.map(({ changes }) => changes['input'])).toEqual([1, 2]);
    expect(command.payload).toBe(3);
  });

  it('copies nested payloads but validates writes against rows created earlier in the queue', () => {
    const onQueuedDispatchError = vi.fn();
    const engine = new WtEngine({ onQueuedDispatchError });
    engine.compile({
      input: { value: 0 },
      items: { collection: { itemSchema: { tags: { value: [] }, price: { value: 0 } } } },
    });
    const tags = ['original'];
    const row = { tags: [tags] };
    onNextCommit(engine, () => {
      engine.dispatch({ type: CommandType.AppendItem, path: 'items', payload: row });
      engine.dispatch({ type: CommandType.SetValue, path: 'items[0].price', payload: 5 });
      tags.push('changed');
      row.tags.push(['extra']);
    });
    engine.dispatch(valid);
    expect(engine.explain('items[0].tags').value).toEqual([['original']]);
    expect(engine.explain('items[0].price').value).toBe(5);
    expect(onQueuedDispatchError).not.toHaveBeenCalled();
  });

  it('reports the submitted path and nested payload when a queued write fails', () => {
    const onQueuedDispatchError = vi.fn();
    const engine = new WtEngine({ onQueuedDispatchError });
    engine.compile({ input: { value: 0 }, computed: { rule: 'input * 2' } });
    const values = [1];
    const command: SetValueCommand = { ...invalid, payload: [values] };
    onNextCommit(engine, () => {
      engine.dispatch(command);
      command.path = 'input';
      values.push(2);
    });
    engine.dispatch(valid);
    expect(onQueuedDispatchError).toHaveBeenCalledExactlyOnceWith(
      { ...invalid, payload: [[1]] },
      expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
    );
    expect(engine.explain('input').value).toBe(3);
  });

  it('captures non-enumerable command properties at submission', () => {
    const engine = new WtEngine();
    engine.compile({ input: { value: 0 } });
    const command: SetValueCommand = { ...valid, payload: 1 };
    Object.defineProperty(command, 'payload', { enumerable: false });
    onNextCommit(engine, () => {
      engine.dispatch(command);
      command.payload = 2;
    });
    engine.dispatch(valid);
    expect(engine.explain('input').value).toBe(1);
  });
});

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

  it('keeps non-plain metadata invalid when taking a snapshot', () => {
    class Metadata {
      value = 2;
    }
    const onQueuedDispatchError = vi.fn();
    const engine = new WtEngine({ onQueuedDispatchError });
    engine.compile({ input: { value: 1 } });
    const payload = new Metadata();
    onNextCommit(engine, () => {
      engine.dispatch({ type: CommandType.PatchMetadata, path: 'input', payload });
      payload.value = 4;
    });
    engine.dispatch(valid);
    expect(onQueuedDispatchError).toHaveBeenCalledExactlyOnceWith(
      { type: CommandType.PatchMetadata, path: 'input', payload: { value: 2 } },
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(engine.explain('input').value).toBe(3);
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
