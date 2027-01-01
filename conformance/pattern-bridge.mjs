import { appendFileSync } from 'node:fs';

import { runNative, runWasm } from './targets.mjs';
export { ErrorCode } from '../packages/core/src/constants.ts';

function units(text, limit) {
  const result = [];
  for (let i = 0; i < text.length && i <= limit; i++) result.push(text.charCodeAt(i));
  return result;
}
function call(operation, pattern, input = '') {
  const request = { operation, source: units(pattern, 200), subject: units(input, 16384) };
  const data = Buffer.from(JSON.stringify(request));
  const invoke = process.env.WT_TARGET === 'native' ? runNative : runWasm;
  const response = invoke('pattern', data, operation === 'alphabet' ? 65537 : 256);
  if (process.env.WT_PATTERN_REPLAY)
    appendFileSync(process.env.WT_PATTERN_REPLAY, JSON.stringify([request, response]) + '\n');
  return response;
}

export function checkPattern(pattern) {
  if (typeof pattern !== 'string') return { ok: false, reason: 'syntax', offset: 0 };
  const result = call('size', pattern);
  if (!result.includes(':')) return { ok: true };
  const [reason, offset] = result.split(':');
  return { ok: false, reason, offset: Number(offset) };
}
export function testPattern(input, pattern) {
  if (typeof input !== 'string' || typeof pattern !== 'string')
    return { ok: false, error: { code: 'EVAL_TYPE_MISMATCH' } };
  const result = call('search', pattern, input);
  if (result === 'true' || result === 'false') return { ok: true, value: result === 'true' };
  const [reason] = result.split(':');
  return {
    ok: false,
    error: { code: 'EVAL_INVALID_ARGUMENT', patternProblem: reason, message: `MATCH failed (${reason}).` },
  };
}

export function planPattern(pattern) {
  const check = checkPattern(pattern);
  return check.ok ? { root: pattern } : check;
}
export function emitPattern({ root }) {
  return { source: root, length: Number(call('size', root)) };
}

// The retained exhaustive alphabet test makes 720,896 calls. Batch the
// one-unit searches into a single Blood call per compiled source.
export class PatternMachine {
  constructor(program) {
    this.program = program;
  }
  run(input) {
    if (input.length !== 1) return testPattern(input, this.program.source).value;
    this.program.alphabet ??= call('alphabet', this.program.source);
    return this.program.alphabet[input.charCodeAt(0)] === '1';
  }
}
