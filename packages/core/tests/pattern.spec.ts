import assert from 'node:assert/strict';

import { describe, expect, it } from 'vitest';

import { ErrorCode, checkPattern, testPattern } from '../src';
import { PatternReason, PatternLimit } from '../src/core/pattern-limits';
import { PatternMachine } from '../src/core/pattern-machine';
import { planPattern } from '../src/core/pattern-parser';
import { emitPattern } from '../src/core/pattern-program';

describe('bounded pattern language', () => {
  it.each([
    ['', '', true],
    ['text', '', true],
    ['abcdef', 'bc', true],
    ['abc', '^bc', false],
    ['abc\n', 'c$', false],
    ['a\nb', '^b', false],
    ['ab', '^a|c$', true],
    ['xxc', '^a|c$', true],
    ['cb', '^(ab|c)b$', true],
    ['', '^(a||b)$', true],
    ['', '^(?:)()$', true],
    ['🍊', '^.$', false],
    ['🍊', '^..$', true],
    ['\ud83c', '^.$', true],
    ['\udc00', String.raw`^\uDC00$`, true],
    ['e\u0301', 'é', false],
    ['Ä', 'ä', false],
    ['abc/def', '/d', true],
    ['A\0', String.raw`^\x41\u0000$`, true],
    ['\n\r\t\f\v', String.raw`^\n\r\t\f\v$`, true],
    ['^$\\.*+?()[]{}|/', String.raw`^\^\$\\\.\*\+\?\(\)\[\]\{\}\|\/$`, true],
    ['-0', '^[-0-9]+$', true],
    ['a-', '^[a-z-]+$', true],
    ['[]-', String.raw`^[\[\]\-]+$`, true],
    ['bcZ', '^[c-fA-Zb-d]+$', true],
    ['a', '^[^a-z]$', false],
    ['42', String.raw`^[^\D]+$`, true],
    ['٣', String.raw`^\d$`, false],
    ['_4Z', String.raw`^\w+$`, true],
    ['あ', String.raw`^\W$`, true],
    ['\n', String.raw`^[\s\S]$`, true],
    ['a', String.raw`^[^\s\S]$`, false],
    ['', '^a{0}$', true],
    ['aaa', '^a{0,}$', true],
    ['aba', '^(ab){1,2}a$', true],
    ['ababa', '^(ab){1,2}a$', true],
    ['abababa', '^(ab){1,2}a$', false],
    ['abc', 'a*a+', true],
    ['10.50', String.raw`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`, true],
    ['01', String.raw`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`, false],
    ['HW-01', '^[A-Z][A-Z0-9]*-[A-Z0-9]+$', true],
    ['hw-01', '^[A-Z][A-Z0-9]*-[A-Z0-9]+$', false],
  ] as const)('searches %j with %j', (subject, pattern, value) => {
    expect(checkPattern(pattern)).toStrictEqual({ ok: true });
    expect(testPattern(subject, pattern)).toStrictEqual({ ok: true, value });
  });

  it('checks dot, shorthand sets and complements on all 65,536 UTF-16 units', () => {
    const digit = (c: string) => '0123456789'.includes(c);
    const word = (c: string) =>
      digit(c) || '_abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'.includes(c);
    const space = (c: string) => c.trim() === '';
    const patterns: Record<string, (unit: string) => boolean> = {
      '.': (c) => !'\n\r\u2028\u2029'.includes(c),
      '\\s': space,
      '\\S': (c) => !space(c),
      '\\d': digit,
      '\\D': (c) => !digit(c),
      '\\w': word,
      '\\W': (c) => !word(c),
      '[^\\s\\w]': (c) => !space(c) && !word(c),
      '[\\u0000-\\uFFFF]': () => true,
      '[^\\d\\D]': () => false,
    };
    for (const [source, accepts] of Object.entries(patterns)) {
      const plan = planPattern(source);
      assert('root' in plan);
      const program = emitPattern(plan);
      for (let i = 0; i <= 0xffff; i++) {
        const text = String.fromCharCode(i);
        if (new PatternMachine(program).run(text) !== accepts(text))
          assert.fail(source + ' at ' + i);
      }
    }
  });

  it('distinguishes line terminators, exact whitespace and non-space controls', () => {
    for (const unit of [
      9,
      10,
      11,
      12,
      13,
      32,
      0xa0,
      0x1680,
      ...Array.from({ length: 11 }, (_, i) => 0x2000 + i),
      0x2028,
      0x2029,
      0x202f,
      0x205f,
      0x3000,
      0xfeff,
    ]) {
      const text = String.fromCharCode(unit);
      expect(testPattern(text, '\\s')).toEqual({ ok: true, value: true });
      expect(testPattern(text, '.')).toEqual({
        ok: true,
        value: ![10, 13, 0x2028, 0x2029].includes(unit),
      });
    }
    for (const text of ['\u0085', '\u180e', '\u200b', '\u0000'])
      expect(testPattern(text, '\\S')).toEqual({ ok: true, value: true });
  });

  it.each([
    ['[', PatternReason.Syntax, 1],
    ['[]', PatternReason.Syntax, 1],
    ['[^]', PatternReason.Syntax, 2],
    ['[z-a]', PatternReason.Syntax, 2],
    ['[a-b-c]', PatternReason.Syntax, 4],
    ['ab]', PatternReason.Syntax, 2],
    ['a(', PatternReason.Syntax, 2],
    ['(?', PatternReason.Syntax, 2],
    ['(?:', PatternReason.Syntax, 3],
    ['[a-', PatternReason.Syntax, 3],
    ['a{', PatternReason.Syntax, 2],
    ['a{1,', PatternReason.Syntax, 4],
    [')', PatternReason.Syntax, 0],
    ['🍊)', PatternReason.Syntax, 2],
    ['\\', PatternReason.Syntax, 1],
    ['\\x1', PatternReason.Syntax, 3],
    ['\\u00xz', PatternReason.Syntax, 4],
    ['a{01}', PatternReason.Syntax, 3],
    ['a{,2}', PatternReason.Syntax, 2],
    ['a{4,2}', PatternReason.Syntax, 1],
    ['a{1,2', PatternReason.Syntax, 5],
    ['a}', PatternReason.Syntax, 1],
    ['{2}', PatternReason.Syntax, 0],
    ['^*', PatternReason.Syntax, 1],
    ['$+', PatternReason.Syntax, 1],
    ['a**', PatternReason.Syntax, 2],
    ['a?{2}', PatternReason.Syntax, 2],
    ['[[a-z]]', PatternReason.Unsupported, 1],
    ['[a&&b]', PatternReason.Unsupported, 2],
    ['[a--b]', PatternReason.Unsupported, 2],
    ['[\\d-z]', PatternReason.Unsupported, 3],
    ['[a-\\D]', PatternReason.Unsupported, 2],
    ['a(?=b)', PatternReason.Unsupported, 1],
    ['(?<=b)', PatternReason.Unsupported, 0],
    ['(?i)', PatternReason.Unsupported, 0],
    ['(?<x>.)', PatternReason.Unsupported, 0],
    ['a??', PatternReason.Unsupported, 2],
    ['a*?', PatternReason.Unsupported, 2],
    ['a++', PatternReason.Unsupported, 2],
    ['a{1,2}?', PatternReason.Unsupported, 6],
    ['a*+', PatternReason.Unsupported, 2],
    ['\\1', PatternReason.Unsupported, 0],
    ['\\0', PatternReason.Unsupported, 0],
    ['\\077', PatternReason.Unsupported, 0],
    ['\\B', PatternReason.Unsupported, 0],
    ['\\b', PatternReason.Unsupported, 0],
    ['\\p{L}', PatternReason.Unsupported, 0],
    ['\\u{41}', PatternReason.Unsupported, 0],
    ['\\a', PatternReason.Unsupported, 0],
    ['\\-', PatternReason.Unsupported, 0],
    ['x'.repeat(PatternLimit.Source + 1), PatternReason.Length, PatternLimit.Source],
    [
      '('.repeat(PatternLimit.Depth + 1) + ')'.repeat(PatternLimit.Depth + 1),
      PatternReason.Depth,
      PatternLimit.Depth,
    ],
    ['x{101}', PatternReason.Repeat, 1],
    ['a{99999999999999999999}', PatternReason.Repeat, 1],
    ['(a{100}){100}', PatternReason.Expansion, 8],
    ['a{100}'.repeat(5) + 'a{11}b', PatternReason.States, 35],
    ['a{100}'.repeat(5) + 'a{11}b?', PatternReason.States, 35],
    ['a{100}'.repeat(5) + 'a{10}|', PatternReason.States, 35],
    ['a{100}'.repeat(5) + 'a{10}|b', PatternReason.States, 35],
    ['a{100}'.repeat(5) + 'a{10}b?', PatternReason.States, 36],
  ] as const)('rejects %j with %s at %i', (pattern, reason, offset) => {
    expect(checkPattern(pattern)).toStrictEqual({ ok: false, reason, offset });
    expect(testPattern('', pattern)).toMatchObject({
      ok: false,
      error: { code: ErrorCode.EvalInvalidArgument, patternProblem: reason },
    });
  });

  it('checks runtime types and limits even for empty searches', () => {
    const wrong = 1 as unknown as string;
    expect(checkPattern(wrong)).toStrictEqual({
      ok: false,
      reason: PatternReason.Syntax,
      offset: 0,
    });
    for (const result of [testPattern(wrong, ''), testPattern('', wrong)])
      expect(result).toMatchObject({ ok: false, error: { code: ErrorCode.EvalTypeMismatch } });
    const subject = 'a'.repeat(PatternLimit.Input);
    expect(testPattern(subject, '')).toStrictEqual({ ok: true, value: true });
    expect(testPattern(subject + 'a', '')).toMatchObject({
      ok: false,
      error: { patternProblem: PatternReason.Input },
    });
    expect(testPattern(subject, 'a{100}b')).toMatchObject({
      ok: false,
      error: { patternProblem: PatternReason.Steps },
    });
  });

  it('deduplicates failed unanchored starts and nullable cycles', () => {
    const subject = 'a'.repeat(PatternLimit.Input - 1) + '!';
    for (const pattern of ['(a*)*b', '(a+)+$', '((a?)*)*b', '(a|aa)+b', '(|a?)*b'])
      expect(testPattern(subject, pattern)).toStrictEqual({ ok: true, value: false });
  });

  it('drops dead character class intervals when a {0} quantifier replaces the node', () => {
    const compileProgram = (source: string) => {
      const planned = planPattern(source);
      assert.equal('root' in planned, true);
      if (!('root' in planned)) throw new Error('Expected compiled pattern plan');
      return emitPattern(planned);
    };
    const empty = compileProgram('');
    const zeroClass = compileProgram('[a-z0-9]{0}');
    const zeroGroup = compileProgram('([a-z]|[0-9]){0}');
    expect(zeroClass.length).toBe(empty.length);
    expect(zeroGroup.length).toBe(empty.length);
    expect(testPattern('abc', '[a-z0-9]{0}[0-9]+')).toStrictEqual({ ok: true, value: false });
    expect(testPattern('123', '[a-z0-9]{0}[0-9]+')).toStrictEqual({ ok: true, value: true });
  });
});
