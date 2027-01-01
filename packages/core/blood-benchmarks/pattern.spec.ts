import { describe, expect, it } from 'vitest';

import type { Session } from '../../../bindings/typescript/protocol.mts';
import { CommandType, WtEngine, checkPattern, testPattern } from '../src';
import { PatternLimit as limit, PatternReason as problem } from '../src/core/pattern-limits';

const set = (payload: string, path = 'p') => ({ type: CommandType.SetValue, path, payload }) as const;
const literal = (n: number) => 'a{100}'.repeat(Math.floor(n / 100)) + (n % 100 ? 'a{' + (n % 100) + '}' : '');
const group = (depth: number, body: string) => '('.repeat(depth) + body + ')'.repeat(depth);

function stats(engine: WtEngine, staged = false) {
  const session = Reflect.get(engine, 'session') as Session;
  const read = { patternStats: null };
  const reply = staged ? session.execute({ stage: { read } }) : session.execute(read);
  if (!reply.ok) throw new Error(reply.code);
  return reply.stats;
}

describe('pattern programs under cache pressure', () => {
  for (const invalid of [false, true]) {
    it.each([64, limit.Entries, 512, 4096])(
      'retains a bounded FIFO for ' + (invalid ? 'rejections' : 'programs') + ' at %i keys',
      (n) => {
        const key = (i: number) => 'key' + String(i).padStart(4, '0') + (invalid ? '[' : '');
        const engine = new WtEngine();
        try {
          engine.compile({ p: { value: key(0) }, s: { value: '' }, result: { rule: 'MATCH(s,p)' } });
          for (let i = 1; i < n; i++) engine.dispatch(set(key(i)));
          const kept = Math.min(n, limit.Entries - 1);
          const cold = stats(engine);
          expect(cold).toMatchObject({ entries: kept, misses: n, failures: invalid ? kept : 0, evictions: n - kept });
          expect(cold.bytes).toBeLessThanOrEqual(limit.CacheBytes);
          for (let i = 0; i < 64; i++) engine.dispatch(set(String(i), 's'));
          const warm = stats(engine);
          expect(warm).toEqual({ ...cold, hits: cold.hits + 64 });
          engine.preview([set('[')]);
          const cancel = new Error('cancel');
          expect(() =>
            engine.withPreview([set('transient')], () => {
              expect(stats(engine, true).entries).toBe(kept + 1);
              throw cancel;
            }),
          ).toThrow(cancel);
          expect(() =>
            engine.batch((send) => {
              send(set('parent'));
              engine.explain('result');
              engine.batch((inner) => {
                inner(set('child'));
                engine.explain('result');
              });
              throw cancel;
            }),
          ).toThrow(cancel);
          expect(stats(engine)).toEqual(warm);
          engine.dispatch(set('x'.repeat(limit.Source + 1)));
          expect(engine.explain('result').error?.patternProblem).toBe(problem.Length);
          expect(stats(engine)).toEqual(warm);
          engine.dispatch(set('^64$'));
          engine.dispatch(set('64', 's'));
          expect(engine.explain('result').value).toBe(true);
          engine.dispatch(set(key(n - kept)));
          expect(stats(engine).misses).toBe(warm.misses + (kept === limit.Entries - 1 ? 2 : 1));
        } finally {
          engine.destroy();
        }
      },
      60000,
    );
  }

  it('evicts by bytes even below the entry count limit', () => {
    const engine = new WtEngine();
    const source = (i: number) => 'a{100}'.repeat(5) + 'x' + String(i).padStart(3, '0');
    try {
      engine.compile({ p: { value: source(0) }, s: { value: '' }, result: { rule: 'MATCH(s,p)' } });
      for (let i = 1; i < 100; i++) {
        engine.dispatch(set(source(i)));
        expect(stats(engine).bytes).toBeLessThanOrEqual(limit.CacheBytes);
      }
      const live = stats(engine);
      expect(live.entries).toBeLessThan(100);
      expect(live.evictions).toBe(100 - live.entries);
      engine.dispatch(set(source(99 - live.entries)));
      expect(stats(engine).misses).toBe(101);
      engine.dispatch(set(source(99)));
      expect(stats(engine).hits).toBe(1);
    } finally {
      engine.destroy();
    }
  });
});

describe('public pattern limits', () => {
  it('checks compilation, expansion and state boundaries before execution', () => {
    for (const n of [25, 50, 100]) expect(checkPattern('a{' + n + '}')).toEqual({ ok: true });
    const maximum = group(3, literal(511));
    for (const [source, reason, offset] of [
      ['x'.repeat(201), problem.Length, 200],
      [group(17, 'a'), problem.Depth, 16],
      ['a{101}', problem.Repeat, 1],
      ['a{0,101}', problem.Repeat, 1],
      ['a{99999999999999999999}', problem.Repeat, 1],
      [group(1, maximum), problem.Expansion, 0],
      [literal(511) + 'a', problem.States, literal(511).length],
      ['(a{100}){100}', problem.Expansion, 8],
    ] as const)
      expect(checkPattern(source)).toEqual({ ok: false, reason, offset });
  });

  it('accepts the last permitted step and rejects the next', () => {
    expect(testPattern('a'.repeat(1562), literal(241) + 'b')).toEqual({ ok: true, value: false });
    expect(testPattern('a'.repeat(6740), 'a{44}b|c|c|c|c')).toMatchObject({
      ok: false,
      error: { patternProblem: problem.Steps },
    });
  });
});
