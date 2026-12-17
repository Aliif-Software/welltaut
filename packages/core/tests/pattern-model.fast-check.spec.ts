import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';

import fc from 'fast-check';
import { describe, it } from 'vitest';

import { checkPattern, ErrorCode, testPattern } from '../src';
import { PatternLimit } from '../src/core/pattern-limits';
import { common, expression, recognize, render, subject } from './pattern-reference';

const seeds = [23017, 78131, 12041, 20261217];
if (process.env.WT_PATTERN_SEED) seeds.push(Number(process.env.WT_PATTERN_SEED));
const runs = Number(process.env.WT_PATTERN_RUNS ?? 25);
const trace = { minLength: 40, maxLength: 40 };
const raw = fc
  .array(fc.constantFrom(...'abc0129-,:|^$.{}[]()\\*?+!usdx&', '\ud800', '\udc00'), {
    maxLength: PatternLimit.Source,
  })
  .map((xs) => xs.join(''));

describe('generated pattern checks', () => {
  for (const seed of seeds) {
    for (const [name, generator] of [
      ['nullable', expression(4)],
      ['common', common],
    ] as const) {
      it(name + ' reference seed ' + seed, () => {
        let matches = 0;
        fc.assert(
          fc.property(fc.array(fc.tuple(generator, subject), trace), (cases) => {
            for (const [tree, text] of cases) {
              const source = render(tree);
              const expected = recognize(tree, text);
              if (name === 'common')
                assert.equal(
                  new RegExp(source).test(text),
                  expected,
                  JSON.stringify({ source, text }),
                );
              assert.deepEqual(
                testPattern(text, source),
                { ok: true, value: expected },
                JSON.stringify({ source, text }),
              );
              if (expected) matches++;
            }
          }),
          { seed, numRuns: runs },
        );
        record({ seed, name, matches });
      });
    }

    it('arbitrary source seed ' + seed, () => {
      let accepted = 0;
      fc.assert(
        fc.property(fc.array(fc.tuple(raw, subject), trace), (cases) => {
          for (const [pattern, text] of cases) {
            const check = checkPattern(pattern);
            const result = testPattern(text, pattern);
            if (check.ok) {
              accepted++;
              assert.equal(result.ok, true, pattern);
            } else {
              assert(check.offset >= 0 && check.offset <= pattern.length);
              assert(!result.ok && result.error.code === ErrorCode.EvalInvalidArgument);
              assert.equal(result.error.patternProblem, check.reason);
            }
          }
        }),
        { seed, numRuns: runs },
      );
      record({ seed, name: 'arbitrary', accepted });
    });
  }
});

function record(result: Record<string, number | string>) {
  if (process.env.WT_PATTERN_COUNTS)
    appendFileSync(
      process.env.WT_PATTERN_COUNTS,
      JSON.stringify({ ...result, cases: runs * trace.minLength }) + '\n',
    );
}
