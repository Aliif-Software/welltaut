import assert from 'node:assert/strict';

import { describe, it, vi } from 'vitest';

import { CommandType, WtEngine } from '../src';
import { PatternCache } from '../src/core/pattern-cache';
import { PatternLimit as limit, PatternReason, WordBytes } from '../src/core/pattern-limits';
import { record } from './pattern-work';

const source = (i: number, invalid = false) =>
  'key' + String(i).padStart(4, '0') + (invalid ? '[' : '');
const set = (payload: string, path = 'p') =>
  ({ type: CommandType.SetValue, path, payload }) as const;
const timeout = 60000;

interface Storage {
  arena?: Uint16Array;
  slots: number[];
  depth: number;
}
function observe(cache: PatternCache) {
  const storage = cache as unknown as Storage;
  let arena: Uint16Array | undefined;
  let entries = 0,
    encoded = 0,
    program = 0,
    writes = 0;
  const slots = storage.slots;
  const original = cache.put.bind(cache);
  const spy = vi.spyOn(cache, 'put').mockImplementation((key, result) => {
    writes++;
    original(key, result);
    const words = storage.arena;
    assert(words && words.byteLength === limit.CacheBytes);
    if (!arena) arena = words;
    assert(arena === words && slots === storage.slots && slots.length <= limit.Entries);
    let used = 0;
    for (const offset of slots) {
      const length: number = Number(words[offset]);
      const keyLength: number = Number(words[offset + 1]);
      assert(offset >= 0 && offset + length <= words.length && keyLength <= limit.Source);
      const bytes = (length - 4 - keyLength) * WordBytes;
      assert(bytes >= 0 && bytes <= limit.ProgramBytes);
      if (words[offset + 2]) assert.equal(bytes, 0);
      program = Math.max(program, bytes);
      used += length * WordBytes;
    }
    assert(used <= limit.CacheBytes);
    entries = Math.max(entries, slots.length);
    encoded = Math.max(encoded, used);
  });
  return {
    storage,
    report: () => ({ entries, encoded, program, writes, arena: arena?.byteLength ?? 0 }),
    restore: () => spy.mockRestore(),
  };
}

describe('instance pattern cache under pressure', () => {
  for (const invalid of [true, false]) {
    for (const n of [64, limit.Entries, 512, 4096]) {
      it(
        (invalid ? 'rejections ' : 'programs ') + n,
        () => {
          const engine = new WtEngine();
          const cache = (engine as unknown as { tx: { patterns: PatternCache } }).tx.patterns;
          const { storage, report, restore } = observe(cache);
          try {
            const key = (i: number) => source(i, invalid);
            engine.compile({
              p: { value: key(0) },
              s: { value: '' },
              result: { rule: 'MATCH(s,p)' },
            });
            for (let i = 1; i < n; i++) engine.dispatch(set(key(i)));
            assert.equal(report().writes, n);
            assert.equal(report().entries, Math.min(n, limit.Entries));
            const kept = Math.min(n, limit.Entries - 1);
            assert.equal(storage.slots.length, kept);
            const oldest = key(n - kept);
            if (n > kept) assert.equal(cache.get(key(n - kept - 1)), undefined);
            for (let i = n - kept; i < n; i++) {
              const hit = cache.get(key(i));
              if (invalid)
                assert.deepEqual(hit, {
                  ok: false,
                  reason: PatternReason.Syntax,
                  offset: key(i).length,
                });
              else assert(hit instanceof Uint16Array && hit.buffer === storage.arena?.buffer);
            }
            for (let i = 0; i < 64; i++) engine.dispatch(set(String(i), 's'));
            assert.equal(report().writes, n);
            const retained = storage.arena?.slice();
            const slots = storage.slots.slice();
            engine.preview([set('[')]);
            const cancel = new Error('cancel');
            assert.throws(
              () =>
                engine.withPreview([set('transient')], () => {
                  assert(cache.get('transient') && cache.get(oldest));
                  throw cancel;
                }),
              cancel,
            );
            assert.throws(
              () =>
                engine.batch((dispatch) => {
                  dispatch(set('parent'));
                  engine.explain('result');
                  engine.batch((inner) => {
                    inner(set('['));
                    assert.equal(
                      engine.explain('result').error?.patternProblem,
                      PatternReason.Syntax,
                    );
                  });
                  assert(cache.get(oldest));
                  throw cancel;
                }),
              cancel,
            );
            assert.deepEqual(storage.slots, slots);
            assert.deepEqual(storage.arena, retained);
            assert.equal(storage.depth, 0);
            assert.equal(cache.get('transient'), undefined);
            assert.equal(cache.get('parent'), undefined);
            assert.equal(cache.get('['), undefined);
            const writes = report().writes;
            engine.dispatch(set('x'.repeat(limit.Source + 1)));
            assert.equal(report().writes, writes);
            assert.equal(engine.explain('result').error?.patternProblem, PatternReason.Length);
            engine.dispatch(set('^64$'));
            engine.dispatch(set('64', 's'));
            assert.equal(engine.exportState().values.result, true);
            if (n >= limit.Entries) assert.equal(cache.get(oldest), undefined);
            record({ name: 'cache', invalid, n, kept, warm: 64, ...report() });
          } finally {
            restore();
            engine.destroy();
          }
          assert.equal(storage.arena, undefined);
          assert.equal(storage.slots.length, 0);
        },
        timeout,
      );
    }
  }

  it('wraps the arena by bytes before the entry cap and preserves all live programs', () => {
    const cache = new PatternCache();
    const { report, storage, restore } = observe(cache);
    const live = new Map<string, number>();
    let wraps = 0;
    try {
      for (let i = 1; i <= 256; i++) {
        const key = source(i).padEnd(limit.Source, 'a');
        const program = new Uint16Array(limit.ProgramBytes / WordBytes - (i % 7) * 128).fill(i);
        const previous = storage.slots.at(-1);
        const mark = cache.begin();
        cache.put(key, program);
        assert(cache.get(key));
        for (const [prior, value] of live) {
          const view = cache.get(prior);
          assert(view instanceof Uint16Array && view[0] === value && view.at(-1) === value);
        }
        const commit = i % 3 !== 0;
        cache.end(mark, commit);
        if (!commit) {
          assert.equal(cache.get(key), undefined);
          continue;
        }
        if (previous !== undefined && Number(storage.slots.at(-1)) < previous) wraps++;
        live.set(key, i);
        for (const prior of live.keys()) {
          if (cache.get(prior)) break;
          live.delete(prior);
        }
        assert.equal(live.size, storage.slots.length);
      }
      const excessive = new Uint16Array(limit.ProgramBytes / WordBytes + 1);
      const snapshot = storage.arena?.slice();
      cache.put('excess', excessive);
      assert.deepEqual(storage.arena, snapshot);
      assert.equal(report().program, limit.ProgramBytes);
      assert(wraps > 0 && report().entries < limit.Entries);
      record({ name: 'byte wrap', wraps, ...report() });
    } finally {
      restore();
      cache.clear();
    }
  });
});
