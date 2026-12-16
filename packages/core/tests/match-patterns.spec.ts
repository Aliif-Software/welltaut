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

  it('reuses the checked pattern and its disjoint class scan across input edits', () => {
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
      expect(compiled.filter((source) => source === pattern)).toHaveLength(1);
      expect(compiled.filter((source) => source === String.raw`(?=[A-Q])\d`)).toHaveLength(1);
      const setPattern = (payload: string) =>
        engine.dispatch({ type: CommandType.SetValue, path: 'pattern', payload });
      for (let i = 0; i < 256; i += 1) setPattern(`^unique${i}$`);
      setPattern(pattern);
      expect(compiled.filter((source) => source === pattern)).toHaveLength(2);
      expect(engine.exportState().values.matched).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      engine.destroy();
    }
  });

  it.each([
    '(a|aa)'.repeat(26) + '!',
    'a?'.repeat(26) + 'a'.repeat(26),
    'a{0,1}'.repeat(26) + 'a'.repeat(26),
    '(?=' + '(a|aa)'.repeat(26) + '!)',
    '(a|aa|aaa)'.repeat(6) + '!',
    '(ab)?'.repeat(9) + '!',
    '(a)?a+',
    'a+(a)?',
    String.raw`^(\d)?\d+$`,
    String.raw`^\d+([0-9])?$`,
    'a+(bc)?a+',
    'a+(?:[a-z]){0,1}',
    '(?:a)??a+',
    '.*x(x)?(x)?(x)?(x)?(x)?(x)?(x)?y',
    '^(a)?(b)?(c)?(d)?(e)?(f)?(g)?(h)?(i)?$',
    'a?b?c?d?e?f?g?h?i?!',
    'a?a+!',
    'a+[a-z]{0,1}!',
    'a+(a+){1}(a+){1}$',
    'a+(a+)?(a+)?$',
    '(a+)?a+b',
    'a+(?:)a+(?:)a+$',
    'a+b?a+b?a+$',
    'a+aa+$',
    '[A-Z]+AB[A-Z]+$',
    '[A-Z]+(?:A)[A-Z]+$',
    '[A-Z]+(?:-|A)[A-Z]+$',
    'a+(?:(?=a)a+)(?:(?=a)a+)$',
    '[a-z]+[a-z0-9]+[a-z0-9_]+$',
    'a+(b|)a+$',
    'a+(?:b|a+){0,1}$',
    'a+b{0,3}a+$',
    'a+b*a+$',
    'a+(?:b?a+)$',
    'a+(?!b)a+$',
    'a+(?<=a)a+$',
    'a+(?<!b)a+$',
    String.raw`\d+\w+!`,
    String.raw`\w+[^0-9]+!`,
    String.raw`\W+\s+!`,
    String.raw`\S+\D+!`,
    String.raw`a+\x61+!`,
    '.*a+!',
    'a+.*!',
    '.*(a+)!',
    'a+(.*)!',
    '(.*)a+!',
    '.*(?:a+)!',
    '.*((a+))!',
    '.*(a+b)!',
    'a+(?:.*b)!',
    '.*(?:x|a+)!',
    '(?:a+|x).*!',
    'a+(?:x|(?:.*))!',
    '(?:(?:.*)|x)a+!',
    'a+a{1,100}a+a{1,100}a+$',
    'a{1,100}a{1,100}$',
    `${'a{1,100}'.repeat(10)}$`,
    `${'a{0,100}'.repeat(10)}$`,
    'a{1,100}.a{1,100}.a{1,100}.a{1,100}$',
    '(ab){1,10}(ab){1,10}$',
    '^([A-Z])+([A-F])+$',
  ])('rejects overlapping wildcard repeats in %s', (pattern) => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: 'aaa!' },
      pattern: { value: pattern },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    expect(engine.exportState().errors.matched?.code).toBe(ErrorCode.EvalInvalidArgument);
    engine.destroy();
  });

  it('rejects chains of repeating MATCH tokens while retaining bounded formats', () => {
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
      expect(engine.exportState().errors.matched?.code).toBe(ErrorCode.EvalInvalidArgument);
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

  it('rejects ReDoS patterns in MATCH, validates emails in linear time, and bounds recursion/depth', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      nested: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "((a)+)+$")' },
      alt: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "(a|a)+$")' },
      brace: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+){20}$")' },
      backref: { rule: 'MATCH("aa", "(a+)\\\\1")' },
      openOver: { rule: 'MATCH("a", "a{101,}")' },
      openHuge: { rule: 'MATCH("a", "a{999999999,}")' },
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

    for (const key of ['nested', 'alt', 'brace', 'backref', 'openOver', 'openHuge']) {
      const node = engine.getBlackboard().get(key);
      expect(node?.kind).toBe('error');
      if (node?.kind === 'error') {
        expect(node.error.code).toBe(ErrorCode.EvalInvalidArgument);
      }
    }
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

  it('rejects nested alternation, non-repeating wrapper, and optional quantifier ReDoS patterns in MATCH()', () => {
    const engine = new WtEngine();
    engine.compile({
      wrappedAlt: { rule: 'MATCH("a!", "^((a|aa))+$")' },
      optionalPlus: { rule: 'MATCH("a!", "((a+)?)+$")' },
      exactOnePlus: { rule: 'MATCH("a!", "((a+){1})+$")' },
      optionalAlt: { rule: 'MATCH("a!", "((a|aa)?)+$")' },
      chainedBrace: { rule: 'MATCH("a", "((a{100}){1}){100}")' },
      optionalInsidePlus: { rule: 'MATCH("a!", "^(a?a)+$")' },
      braceOptInsidePlus: { rule: 'MATCH("a!", "^(a{0,1}a)+$")' },
      nonCaptureSafe: { rule: 'MATCH("ab", "^(?:ab)+$")' },
      namedSafe: { rule: 'MATCH("12", "^(?<num>\\\\d{2})$")' },
      optionalGroupSafe: { rule: 'MATCH("+12345678901", "^(\\\\+1)?\\\\d{10}$")' },
    });
    for (const bad of [
      'wrappedAlt',
      'optionalPlus',
      'exactOnePlus',
      'optionalAlt',
      'chainedBrace',
      'optionalInsidePlus',
      'braceOptInsidePlus',
    ]) {
      const node = engine.getBlackboard().get(bad);
      expect(node?.kind).toBe('error');
      if (node?.kind === 'error') {
        expect(node.error.code).toBe(ErrorCode.EvalInvalidArgument);
      }
    }
    expect(engine.getBlackboard().get('nonCaptureSafe')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('namedSafe')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('optionalGroupSafe')).toEqual({ kind: 'value', value: true });
  });
});
