import assert from 'node:assert/strict';

import { describe, expect, it, vi } from 'vitest';

import { checkPattern, testPattern } from '../src';
import { mergeRanges, PatternSource } from '../src/core/pattern-classes';
import {
  PatternIssue,
  PatternLimit as limit,
  PatternReason as problem,
  WordBytes,
  programWords,
} from '../src/core/pattern-limits';
import { PatternMachine } from '../src/core/pattern-machine';
import { checkSize } from '../src/core/pattern-parser';
import { emitPattern } from '../src/core/pattern-program';
import { compile, observe, record } from './pattern-work';

const timeout = 60000;
const literal = (n: number) =>
  'a{100}'.repeat(Math.floor(n / limit.Repeat)) +
  (n % limit.Repeat ? 'a{' + (n % limit.Repeat) + '}' : '');
const group = (n: number, body: string) => '('.repeat(n) + body + ')'.repeat(n);
const expanded = (n: number) => group(3, literal((n - 2) / 2));

// Keep the program allocation test separate from the checked size pass.
function sizePass(source: string) {
  const peek = vi.spyOn(PatternSource.prototype, 'peek');
  let allocated = 0;
  const arrays = new Proxy(Uint16Array, {
    construct(target, args) {
      const array = Reflect.construct(target, args) as Uint16Array;
      allocated += array.byteLength;
      return array;
    },
  });
  try {
    vi.stubGlobal('Uint16Array', arrays);
    const result = checkPattern(source);
    const probes = peek.mock.calls.length;
    assert.equal(allocated, 0);
    assert(probes <= 20 * (source.length + 1));
    if (!result.ok) return { probes, allocated, result };
    const { plan, program } = compile(source);
    assert.equal(allocated, program.byteLength);
    return {
      probes,
      allocated,
      result,
      nodes: plan.root.nodes,
      states: plan.root.states + 1,
      intervals: plan.intervals.length / 2,
    };
  } finally {
    vi.unstubAllGlobals();
    peek.mockRestore();
  }
}

describe('pattern sizing before expansion', () => {
  for (const [name, sizes, source] of [
    ['source', [50, 100, limit.Source], (n: number) => 'a'.repeat(n)],
    [problem.Depth, [4, 8, limit.Depth], (n: number) => group(n, 'a')],
    [problem.Repeat, [25, 50, limit.Repeat], (n: number) => 'a{' + n + '}'],
    ['nodes', [256, 512, limit.Expansion], expanded],
    [problem.States, [128, 256, limit.States], (n: number) => literal(n - 1)],
  ] as const) {
    it('checks ' + name, () => {
      for (const n of sizes) {
        const work = sizePass(source(n));
        assert(work.result.ok);
        if (name === 'nodes' || name === problem.States) assert.equal(work[name], n);
        record({ name, n, ...work });
      }
    });
  }
  it('does not allocate the expanded program on rejection', () => {
    for (const [source, reason, offset] of [
      ['x'.repeat(limit.Source + 1), problem.Length, limit.Source],
      [group(limit.Depth + 1, 'a'), problem.Depth, limit.Depth],
      ['a{101}', problem.Repeat, 1],
      ['a{0,101}', problem.Repeat, 1],
      ['a{99999999999999999999}', problem.Repeat, 1],
      [group(1, expanded(limit.Expansion)), problem.Expansion, 0],
      [literal(limit.States - 1) + 'a', problem.States, literal(limit.States - 1).length],
      ['(a{100}){100}', problem.Expansion, 8],
    ] as const) {
      const work = sizePass(source);
      assert.deepEqual(work.result, { ok: false, reason, offset });
      if (reason === problem.Length) assert.equal(work.probes, 0);
      record({ name: 'excess', source, ...work });
    }
  });

  it('merges duplicates, interns site payloads and guards the larger storage limits independently', () => {
    const work = sizePass('[' + '\\s'.repeat(96) + ']{100}');
    assert.equal(work.intervals, 10);
    assert.equal(work.allocated, programWords(limit.Repeat + 1, 20) * WordBytes);
    record({ name: 'duplicates', ...work });
    // Reach the larger guards directly. Short public sources cannot contain
    // this many disjoint intervals or address this many frontier entries.
    const ranges = (n: number) => Array.from({ length: n }, (_, i) => [i * 2, i * 2] as const);
    const full = mergeRanges(ranges(limit.Intervals), false, 7);
    assert.equal(full.length, limit.Intervals);
    expect(() => mergeRanges(ranges(limit.Intervals + 1), false, 7)).toThrow(
      new PatternIssue(problem.Storage, 7),
    );
    const { root } = compile('[a]').plan;
    if (root.kind !== 'atom') throw new Error('Expected one character class');
    const widest = emitPattern({ root: { ...root, count: full.length }, intervals: full.flat() });
    const first = observe(widest, '\0');
    assert.equal(first.outcome, true);
    assert.equal(first.comparisonPeak, 9);
    assert.equal(first.comparisons, 9);
    record({ name: 'maximum intervals', ...first });
    const words = limit.ProgramBytes / WordBytes - programWords(limit.States, 0);
    const size = { states: limit.States - 1, nodes: limit.Expansion };
    checkSize(size, words, 8);
    expect(() => checkSize(size, words + 1, 8)).toThrow(new PatternIssue(problem.Storage, 8));
    const states = limit.WorkspaceBytes / (WordBytes * 4) - 1;
    const header = new Uint16Array([1, states]);
    expect(() => new PatternMachine(header)).not.toThrow();
    header[1] = states + 1;
    expect(() => new PatternMachine(header)).toThrow(new PatternIssue(problem.Storage, 0));
    record({ name: 'synthetic storage', intervals: full.length, words, states });
  });
});

describe('bounded execution', () => {
  for (const [shape, source] of [
    ['small', 'a*b'],
    ['medium', literal(30) + 'b'],
    ['maximum', 'a{0,100}a{0,100}a{0,55}b'],
    ['nullable', '((a?)*)*b'],
    ['overlap', '(a|aa)+b'],
    ['end', '(a+)+$'],
    ['assertion', '(^a|a)*b$'],
    ['class', '[ac-eg-ik-z0-9A-Z_]*!'],
    ['late', 'a*!'],
  ] as const) {
    it(
      'meters ' + shape,
      () => {
        const { program } = compile(source);
        let previous: ReturnType<typeof observe> | undefined;
        for (const n of [256, 1024, 4096, limit.Input]) {
          const input = 'a'.repeat(n - 1) + '!';
          const work = observe(program, input);
          const expected = shape === 'late' || shape === 'class';
          if (work.outcome === problem.Steps) {
            assert.equal(work.total, limit.Steps);
            assert.deepEqual(observe(program, input), work);
          } else {
            assert.equal(work.outcome, expected);
            assert.equal(work.injections, n + 1);
          }
          if (shape === 'maximum') assert.equal(work.states, limit.States);
          if (shape === 'nullable') assert(work.duplicates > 0 && work.epsilon > 0);
          if (shape === 'class') assert(work.comparisons > 0);
          if (shape === 'assertion') assert(work.assertions > 0);
          if (previous) {
            for (const key of [
              'resets',
              'injections',
              'visits',
              'tests',
              'assertions',
              'comparisons',
              'epsilon',
              'consuming',
              'duplicates',
              'probes',
              'total',
            ] as const)
              assert(work[key] <= 5 * previous[key], shape + ' ' + key);
          }
          previous = work;
          record({ name: 'execution', shape, n, ...work });
        }
      },
      timeout,
    );
  }

  it(
    'bounds the growing prefix of a 512-state literal chain by its reachable states',
    () => {
      const { program } = compile(literal(limit.States - 2) + 'b');
      for (const n of [256, 1024, 4096, limit.Input]) {
        const work = observe(program, 'a'.repeat(n - 1) + '!');
        // Before the chain fills, at most one new state becomes reachable per unit.
        assert(work.visits <= (n + 1) * Math.min(n, limit.States));
        assert.equal(work.outcome, n === 256 ? false : problem.Steps);
        record({ name: 'prefix', n, ...work });
      }
    },
    timeout,
  );

  it(
    'finishes on the last allowed unit and refuses exactly the next one',
    () => {
      // For a{m}b and k disjoint, failing one-unit alternatives on n copies
      // of a, count the ramp up, steady frontier and final boundary separately.
      for (const [m, k, n, excess] of [
        [241, 0, 1562, 0],
        [44, 4, 6740, 1],
      ] as const) {
        const source = literal(m) + 'b' + '|c'.repeat(k);
        const predicted = n * (3 * m + 4 + 5 * k) - (3 * m * m - m) / 2 + 3 + 4 * k;
        assert.equal(predicted, limit.Steps + excess);
        const input = 'a'.repeat(n);
        const { program } = compile(source);
        const work = observe(program, input);
        assert.equal(work.total, limit.Steps);
        assert.equal(work.outcome, excess ? problem.Steps : false);
        assert.deepEqual(observe(program, input), work);
        if (excess)
          expect(testPattern(input, source)).toMatchObject({
            ok: false,
            error: { patternProblem: problem.Steps },
          });
        else expect(testPattern(input, source)).toEqual({ ok: true, value: false });
        record({ name: 'last unit', m, k, n, predicted, ...work });
      }
    },
    timeout,
  );
});
