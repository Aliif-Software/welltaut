import { describe, expect, it, vi } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  Parser,
  SchemaTransform,
  ValidationRuleName,
  WtEngine,
  WtProtocolError,
  WtValidation,
  type EngineValue,
} from '../src';
import { PatternCache } from '../src/core/pattern-cache';
import { PatternReason } from '../src/core/pattern-limits';
describe('match patterns', () => {
  it.each([
    ['DE89370400440532013000', String.raw`^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$`],
    ['name@example.org', String.raw`^\w+@\w+\.\w+$`],
    ['abc-12', '^[a-z]+-[0-9]+$'],
    ['A-1', '^([A-Z]){1,2}-([0-9]){1,2}$'],
    ['AA-AB', '^[A-Z]+-[A-Z]+$'],
    ['AA-AB', '^[A-Z]+(?:-|/)[A-Z]+$'],
    ['ABC123', String.raw`^(?:[A-Z])+(\d)+$`],
    ['abc12', '^[a-z]+[0-9]+$'],
    ['AB1234', String.raw`^[A-Z]{1,3}\d{1,4}$`],
    ['-12.34', String.raw`^[+-]?\d+(\.\d+)?$`],
    ['+1 212-555-0198', String.raw`^(\+1 )?\d{3}-?\d{3}-?\d{4}$`],
    ['12345-6789', String.raw`^\d{5}(-\d{4})?$`],
    ['abcdefgh', '^a?b?c?d?e?f?g?h?$'],
    ['abcdefgh', '^(a)?(b)?(c)?(d)?(e)?(f)?(g)?(h)?$'],
    ['a42', String.raw`^(a)?\d+$`],
    ['42', String.raw`^\d+(?:a){0,1}$`],
    ['abcdefgh', '^(a|b)(b|c)(c|d)(d|e)(e|f)(f|g)(g|h)(h|i)$'],
    ['abc12', String.raw`^\D+\d+$`],
    ['abc12', '^[^0-9]+[0-9]+$'],
    ['abc  ', String.raw`^\S+\s+$`],
    ['2026-12-15', String.raw`^\d{4}-\d{2}-\d{2}$`],
    ['12-345-6', String.raw`^\d{1,3}-\d{1,3}-\d{1,3}$`],
    [
      'a42b177e-85c2-49fb-b747-bfdc62c7d74b',
      '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',
    ],
  ])('allows disjoint or bounded repeats for %s', (input, pattern) => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: input },
      pattern: { value: pattern },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    expect(engine.exportState().values.matched).toBe(true);
    engine.destroy();
  });

  it.each([
    [String.raw`^\d+(px)?$`, '12px', '12'],
    [String.raw`^\d+(\.00)?$`, '25.00', '25'],
    [String.raw`^\d+(-\d{4})?$`, '12345-6789', '12345'],
    [String.raw`^(pre)?\w+$`, 'prefix', 'fix'],
    [String.raw`^(\+1 )?\d+$`, '+1 2125550198', '2125550198'],
    [String.raw`^\w+(@example\.com)?$`, 'name@example.com', 'name'],
  ])('allows an optional prefix or suffix in %s', (pattern, included, omitted) => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: included },
      pattern: { value: pattern },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    expect(engine.exportState().values.matched).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'input', payload: omitted });
    expect(engine.exportState().values.matched).toBe(true);
    engine.destroy();
  });

  it('reuses programs across edits and evicts in FIFO order without native compilation', () => {
    const writes = vi.spyOn(PatternCache.prototype, 'put');
    const engine = new WtEngine();
    const pattern = String.raw`^[A-Q]{1,3}\d{1,4}$`;
    const compiled: unknown[] = [];
    vi.stubGlobal(
      'RegExp',
      new Proxy(RegExp, {
        construct(target, args) {
          compiled.push(args[0]);
          return Reflect.construct(target, args);
        },
      }),
    );
    try {
      engine.compile({
        input: { value: 'AB12' },
        pattern: { value: pattern },
        matched: { rule: 'MATCH(input, pattern)' },
      });
      for (const payload of ['A123', 'XYZ', 'Q1']) {
        engine.dispatch({ type: CommandType.SetValue, path: 'input', payload });
        expect(engine.exportState().values.matched).toBe(payload !== 'XYZ');
      }
      expect(writes.mock.calls.filter(([source]) => source === pattern)).toHaveLength(1);
      const setPattern = (payload: string) =>
        engine.dispatch({ type: CommandType.SetValue, path: 'pattern', payload });
      for (let i = 0; i < 256; i += 1) setPattern(`^unique${i}$`);
      setPattern(pattern);
      expect(engine.exportState().values.matched).toBe(true);
      expect(writes.mock.calls.filter(([source]) => source === pattern)).toHaveLength(2);
      expect(compiled).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      writes.mockRestore();
      engine.destroy();
    }
  });

  it.each([
    ['(a|aa)'.repeat(26) + '!', false],
    ['a?'.repeat(26) + 'a'.repeat(26), false],
    ['a{0,1}'.repeat(26) + 'a'.repeat(26), false],
    ['(?=' + '(a|aa)'.repeat(26) + '!)', PatternReason.Unsupported],
    ['(a|aa|aaa)'.repeat(6) + '!', false],
    ['(ab)?'.repeat(9) + '!', true],
    ['(a)?a+', true],
    ['a+(a)?', true],
    [String.raw`^(\d)?\d+$`, false],
    [String.raw`^\d+([0-9])?$`, false],
    ['a+(bc)?a+', true],
    ['a+(?:[a-z]){0,1}', true],
    ['(?:a)??a+', PatternReason.Unsupported],
    ['.*x(x)?(x)?(x)?(x)?(x)?(x)?(x)?y', false],
    ['^(a)?(b)?(c)?(d)?(e)?(f)?(g)?(h)?(i)?$', false],
    ['a?b?c?d?e?f?g?h?i?!', true],
    ['a?a+!', true],
    ['a+[a-z]{0,1}!', true],
    ['a+(a+){1}(a+){1}$', false],
    ['a+(a+)?(a+)?$', false],
    ['(a+)?a+b', false],
    ['a+(?:)a+(?:)a+$', false],
    ['a+b?a+b?a+$', false],
    ['a+aa+$', false],
    ['[A-Z]+AB[A-Z]+$', false],
    ['[A-Z]+(?:A)[A-Z]+$', false],
    ['[A-Z]+(?:-|A)[A-Z]+$', false],
    ['a+(?:(?=a)a+)(?:(?=a)a+)$', PatternReason.Unsupported],
    ['[a-z]+[a-z0-9]+[a-z0-9_]+$', false],
    ['a+(b|)a+$', false],
    ['a+(?:b|a+){0,1}$', false],
    ['a+b{0,3}a+$', false],
    ['a+b*a+$', false],
    ['a+(?:b?a+)$', false],
    ['a+(?!b)a+$', PatternReason.Unsupported],
    ['a+(?<=a)a+$', PatternReason.Unsupported],
    ['a+(?<!b)a+$', PatternReason.Unsupported],
    [String.raw`\d+\w+!`, false],
    [String.raw`\w+[^0-9]+!`, true],
    [String.raw`\W+\s+!`, false],
    [String.raw`\S+\D+!`, true],
    [String.raw`a+\x61+!`, true],
    ['.*a+!', true],
    ['a+.*!', true],
    ['.*(a+)!', true],
    ['a+(.*)!', true],
    ['(.*)a+!', true],
    ['.*(?:a+)!', true],
    ['.*((a+))!', true],
    ['.*(a+b)!', false],
    ['a+(?:.*b)!', false],
    ['.*(?:x|a+)!', true],
    ['(?:a+|x).*!', true],
    ['a+(?:x|(?:.*))!', true],
    ['(?:(?:.*)|x)a+!', true],
    ['a+a{1,100}a+a{1,100}a+$', false],
    ['a{1,100}a{1,100}$', false],
    [`${'a{1,100}'.repeat(10)}$`, PatternReason.States],
    [`${'a{0,100}'.repeat(10)}$`, PatternReason.States],
    ['a{1,100}.a{1,100}.a{1,100}.a{1,100}$', PatternReason.States],
    ['(ab){1,10}(ab){1,10}$', false],
    ['^([A-Z])+([A-F])+$', false],
  ] as const)('evaluates a former overlap rejection %s', (pattern, expected) => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: 'aaa!' },
      pattern: { value: pattern },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    const state = engine.exportState();
    if (typeof expected === 'boolean') expect(state.values.matched).toBe(expected);
    else
      expect(state.errors.matched).toMatchObject({
        code: ErrorCode.EvalInvalidArgument,
        patternProblem: expected,
      });
    engine.destroy();
  });

  it('evaluates chains of repeating MATCH tokens and bounded formats', () => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: '2026-12-15' },
      pattern: { value: 'a+a+a+a+a+b' },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    const setPattern = (payload: string) =>
      engine.dispatch({ type: CommandType.SetValue, path: 'pattern', payload });
    for (const pattern of [
      'a+a+a+a+a+b',
      '.*.*.*.*!',
      String.raw`\w+\w+\w+!`,
      '(a{1,})(a+)(a*)!',
      'a+b+c+d+!',
    ]) {
      setPattern(pattern);
      expect(engine.exportState().values.matched).toBe(false);
    }
    for (const pattern of [
      String.raw`^\d{4}-\d{2}-\d{2}$`,
      String.raw`^\d+-\d+-\d+$`,
      String.raw`^\d+(-\d+)(-\d+)$`,
      String.raw`^.*(-\d+)$`,
      String.raw`^(\d+)(-\d+)(-\d+)$`,
      String.raw`^(?:\d+-\d+|\d+-\d+-\d+)$`,
    ]) {
      setPattern(pattern);
      expect(engine.exportState().values.matched).toBe(true);
    }
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'input',
      payload: '9cfc25fe-9be9-4c7e-9b4f-878d544d581d',
    });
    setPattern('^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$');
    expect(engine.exportState().values.matched).toBe(true);
  });

  it.each([
    [String.raw`(a+)\1`, PatternReason.Unsupported],
    ['a{101,}', PatternReason.Repeat],
    ['a{999999999,}', PatternReason.Repeat],
    ['((a{100}){1}){100}', PatternReason.Expansion],
    [String.raw`^(?<num>\d{2})$`, PatternReason.Unsupported],
  ] as const)('rejects literal %s during compilation', (source, reason) => {
    const engine = new WtEngine();
    expect(() =>
      engine.compile({ bad: { rule: 'MATCH("a", ' + JSON.stringify(source) + ')' } }),
    ).toThrowError(
      expect.objectContaining({
        code: ErrorCode.CompileInvalidSyntax,
        details: expect.objectContaining({ reason, path: 'bad' }),
      }),
    );
  });
  it('handles overlapping MATCH without backtracking and preserves email and depth guards', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      nested: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "((a)+)+$")' },
      alt: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "(a|a)+$")' },
      brace: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+){20}$")' },

      openMinOk: { rule: 'MATCH("aa", "a{1,}")' },
      openEdgeOk: { rule: `MATCH("${'a'.repeat(100)}", "a{100,}")` },
      safe: { rule: 'MATCH("DE89370400440532013000", "^[A-Z]{2}\\\\d{2}[A-Z0-9]{11,30}$")' },
      emailBadDots: {
        value: 'a@b..c',
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      emailBadLead: {
        value: 'a@..b',
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      emailLong: {
        value: `a@${'.'.repeat(30_000)} `,
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      emailOk: {
        value: 'user.name+tag@example.co.uk',
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      arr: { value: [] },
    });

    expect(engine.exportState().values).toMatchObject({ nested: false, alt: false, brace: false });
    expect(engine.getBlackboard().get('openMinOk')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('openEdgeOk')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('safe')).toEqual({ kind: 'value', value: true });
    expect(validation.validateField('emailBadDots').valid).toBe(false);
    expect(validation.validateField('emailBadLead').valid).toBe(false);
    expect(validation.validateField('emailLong').valid).toBe(false);
    expect(validation.validateField('emailOk').valid).toBe(true);

    expect(() => new Parser({ maxDepth: Number.NaN })).toThrowError(WtProtocolError);
    expect(() => new Parser({ maxDepth: 0 })).toThrowError(WtProtocolError);
    const parser = new Parser();
    const longBinary = parser.parse(Array(500).fill('1').join('+'));
    expect(longBinary.ok).toBe(false);
    if (!longBinary.ok) {
      expect(longBinary.error.code).toBe(ErrorCode.ParseMaxDepthExceeded);
    }
    const longChain = parser.parse(`a${'.b'.repeat(500)}`);
    expect(longChain.ok).toBe(false);
    if (!longChain.ok) {
      expect(longChain.error.code).toBe(ErrorCode.ParseMaxDepthExceeded);
    }

    expect(() =>
      new SchemaTransform({
        schemaRegistry: {
          Node: {
            version: '1.0',
            fields: { children: { type: 'collection', collection: { itemSchema: 'Node' } } },
          },
        },
      }).transform({
        version: '1.0',
        fields: { root: { type: 'collection', collection: { itemSchema: 'Node' } } },
      }),
    ).toThrowError(WtProtocolError);

    const circular: EngineValue[] = [];
    circular.push(circular);
    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'arr',
        payload: circular,
        origin: CommandOrigin.User,
      }),
    ).toThrowError(WtProtocolError);
  });

  it('handles nested nullable repetitions and non-capturing alternatives', () => {
    const engine = new WtEngine();
    engine.compile({
      wrappedAlt: { rule: 'MATCH("a!", "^((a|aa))+$")' },
      optionalPlus: { rule: 'MATCH("a!", "((a+)?)+$")' },
      exactOnePlus: { rule: 'MATCH("a!", "((a+){1})+$")' },
      optionalAlt: { rule: 'MATCH("a!", "((a|aa)?)+$")' },

      optionalInsidePlus: { rule: 'MATCH("a!", "^(a?a)+$")' },
      braceOptInsidePlus: { rule: 'MATCH("a!", "^(a{0,1}a)+$")' },
      nonCaptureSafe: { rule: 'MATCH("ab", "^(?:ab)+$")' },

      optionalGroupSafe: { rule: 'MATCH("+12345678901", "^(\\\\+1)?\\\\d{10}$")' },
    });
    expect(engine.exportState().values).toMatchObject({
      wrappedAlt: false,
      optionalPlus: true,
      exactOnePlus: false,
      optionalAlt: true,
      optionalInsidePlus: false,
      braceOptInsidePlus: false,
      nonCaptureSafe: true,
      optionalGroupSafe: true,
    });
    engine.destroy();
  });
});
