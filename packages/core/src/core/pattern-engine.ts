import { ErrorCode } from '../constants';
import type { EvalResult } from './model';
import type { PatternCache } from './pattern-cache';
import { PatternIssue, PatternLimit, PatternReason, type PatternProblem } from './pattern-limits';
import { PatternMachine } from './pattern-machine';
import { planPattern } from './pattern-parser';
import { emitPattern } from './pattern-program';

function failure(patternProblem: PatternProblem): EvalResult<boolean> {
  return {
    ok: false,
    error: {
      code: ErrorCode.EvalInvalidArgument,
      patternProblem,
      message: `MATCH failed (${patternProblem}).`,
    },
  };
}

export function matchPattern(
  input: unknown,
  pattern: unknown,
  cache?: PatternCache,
): EvalResult<boolean> {
  if (typeof input !== 'string' || typeof pattern !== 'string')
    return {
      ok: false,
      error: { code: ErrorCode.EvalTypeMismatch, message: 'MATCH expected two strings' },
    };
  if (pattern.length > PatternLimit.Source) return failure(PatternReason.Length);
  if (input.length > PatternLimit.Input) return failure(PatternReason.Input);
  const hit = cache?.get(pattern);
  let program = hit;
  if (!program) {
    const plan = planPattern(pattern);
    program = 'root' in plan ? emitPattern(plan) : plan;
  }
  if (!(program instanceof Uint16Array)) {
    if (!hit) cache?.put(pattern, program);
    return failure(program.reason);
  }
  try {
    const value = new PatternMachine(program).run(input);
    if (!hit) cache?.put(pattern, program);
    return { ok: true, value };
  } catch (error) {
    if (!(error instanceof PatternIssue)) throw error;
    return failure(error.reason);
  }
}

export function testPattern(input: string, pattern: string): EvalResult<boolean> {
  return matchPattern(input, pattern);
}
