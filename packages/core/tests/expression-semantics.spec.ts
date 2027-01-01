import { describe, expect, it } from 'vitest';

import {
  ErrorCode,
  PrecisionMode,
  Parser,
  Evaluator,
  FunctionRegistry,
  TimeZone,
  WtEngine,
  WtValidation,
  CommandType,
  HiddenValueBehavior,
  lintSchema,
} from '../src';

describe('expression semantics', () => {
  it.each([
    'a ',
    'a b',
    'items [0].price',
    ' __proto__ ',
    'a. __proto__ .b',
    ' __proto__[0].x',
    'constructor',
    'a.prototype',
    'x.constructor[0].a',
  ])('rejects invalid declaration %s', (path) => {
    const schema = { [path]: { value: 1 } };
    expect(() => new WtEngine().compile(schema)).toThrow();
    expect(lintSchema(schema).ok).toBe(false);
  });
  it('reads Unicode fields and keeps hidden calculations live', () => {
    const e = new WtEngine();
    e.compile({
      数量: { value: 3 },
      'ürün.fiyat': { value: 2 },
      show: { value: true },
      total: { rule: '数量 * ürün.fiyat', visibility: { rule: 'show', onHide: HiddenValueBehavior.Reset } },
    });
    e.dispatch({ type: CommandType.SetValue, path: 'show', payload: false });
    expect(e.getBlackboard().get('total')).toMatchObject({ value: 6 });
    e.dispatch({ type: CommandType.SetValue, path: '数量', payload: 4 });
    expect(e.getBlackboard().get('total')).toMatchObject({ value: 8 });
    expect(() => e.dispatch({ type: CommandType.PatchMetadata, path: 'ürün', payload: { value: 42 } })).toThrow();
  });
  it('tracks implicit parents across staged declarations and rollback', () => {
    const engine = new WtEngine();
    engine.compile({ 'rows[0].address.city': { value: 'Izmir' }, 'rows[1].id': { value: 1 } });
    const path = 'rows[1].address';
    expect(() =>
      engine.batch((send) => {
        send({ type: CommandType.PatchMetadata, path: path + '.city', payload: { value: 'Ankara' } });
        send({ type: CommandType.PatchMetadata, path, payload: { rule: '1' } });
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    engine.dispatch({ type: CommandType.PatchMetadata, path, payload: { value: 'Istanbul' } });
    expect(engine.exportState().values).toEqual({
      'rows[0].address.city': 'Izmir',
      'rows[1].id': 1,
      [path]: 'Istanbul',
    });
    engine.destroy();
  });
  it('checks the reset default when changing precision on a deleted input', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 'abc' } });
    engine.dispatch({ type: CommandType.Delete, path: 'x' });
    const before = engine.exportState();
    expect(() =>
      engine.dispatch({ type: CommandType.PatchMetadata, path: 'x', payload: { precision: PrecisionMode.Decimal } }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(engine.exportState()).toEqual(before);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'x',
      payload: { precision: PrecisionMode.Decimal, value: '1.20' },
    });
    expect(engine.exportState().values.x).toBe('1.2');
  });
  it('reports a template cycle alongside an unrelated parse error', () => {
    const result = lintSchema({
      broken: { rule: '(' },
      items: { collection: { itemSchema: { a: { rule: 'b' }, b: { rule: 'a' } } } },
    });
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['INVALID_RULE_SYNTAX', 'CYCLE_DETECTED']),
    );
  });
  it('keeps aggregate feedback through the template when a concrete row overrides it', () => {
    const result = lintSchema({
      broken: { rule: '(' },
      items: { collection: { itemSchema: { a: { rule: 'total' } } } },
      'items[0].a': { value: 2 },
      total: { rule: 'SUM(items[*].a)' },
    });
    expect(result.issues.map((issue) => issue.code)).toEqual(
      expect.arrayContaining(['INVALID_RULE_SYNTAX', 'CYCLE_DETECTED']),
    );
  });
  it('counts repeated nested arrays by occurrence and skips null leaves', () => {
    const e = new WtEngine();
    const pair = [1, 2];
    e.compile({
      items: { value: [pair, pair, [null, 6]] },
      total: { rule: 'SUM(items)' },
      mean: { rule: 'AVG(items)' },
      count: { rule: 'COUNT(items)' },
    });
    expect(e.exportState().values).toMatchObject({ total: 12, mean: 2.4, count: 5 });
  });
  it('rejects oversized Standard literals even inside a skipped branch', () => {
    const rule = 'IF(false,1e309,1)';
    const e = new WtEngine();
    e.compile({ x: { rule } });
    expect(e.getBlackboard().get('x')).toMatchObject({ error: { code: ErrorCode.EvalNumericOverflow } });
    expect(lintSchema({ x: { rule } }).ok).toBe(false);
    expect(new Parser().parse('1e309')).toMatchObject({
      ok: true,
      node: { value: null, raw: '1e309', numericOverflow: true },
    });
  });
  it.each(['warning', 'error'] as const)('respects %s severity for dynamic MATCH failures', (severity) => {
    const e = new WtEngine();
    const v = new WtValidation(e);
    const rule = 'MATCH(value, pat)';
    e.compile({
      pat: { value: '(' },
      x: { value: 'abc', validations: [{ rule, message: 'WarnPat', severity }] },
    });
    const warning = severity === 'warning';
    const diagnostic = { rule, code: ErrorCode.EvalInvalidArgument, message: 'MATCH failed (syntax).' };
    expect(v.validateField('x')).toEqual({
      path: 'x',
      valid: warning,
      errors: warning ? [] : [diagnostic],
      warnings: warning ? [diagnostic] : [],
    });
    expect(v.getValidationStatus().ready).toBe(warning);
    e.dispatch({ type: CommandType.SetValue, path: 'pat', payload: '^z' });
    const mismatch = { rule, message: 'WarnPat' };
    expect(v.validateField('x')).toEqual({
      path: 'x',
      valid: warning,
      errors: warning ? [] : [mismatch],
      warnings: warning ? [mismatch] : [],
    });
    e.dispatch({ type: CommandType.SetValue, path: 'pat', payload: '^a' });
    expect(v.validateField('x')).toEqual({ path: 'x', valid: true, errors: [], warnings: [] });
    expect(v.getValidationStatus().ready).toBe(true);
    e.destroy();
  });
  it('keeps independent validation errors while a computed value is unavailable', () => {
    const e = new WtEngine();
    const v = new WtValidation(e);
    const validations = [
      'required',
      'requiredTrue',
      'email',
      'value > 0',
      'total > 0',
      'value[0] > 0',
      'total[0] > 0',
      'false',
    ].map((rule) => ({
      rule,
      message: rule,
    }));
    e.compile({ total: { rule: '1 / 0', validations } });
    expect(v.validateField('total').errors.map((error) => error.rule)).toEqual(['false']);
    expect(v.getValidationStatus().ready).toBe(false);
    expect(v.validateFieldValue('total', -1).errors.map((error) => error.rule)).toContain('value > 0');
  });
  it('round-trips scientific TEXT output without accepting noncanonical exponents', () => {
    const e = new WtEngine();
    e.compile({
      tiny: { rule: 'TO_NUMBER(TEXT(-1e-7))' },
      big: { rule: 'TO_NUMBER(TEXT(1e21))' },
      bad: { rule: 'TO_NUMBER("1e+0")' },
    });
    expect(e.exportState().values).toMatchObject({ tiny: -1e-7, big: 1e21 });
    expect(e.getBlackboard().get('bad')?.kind).toBe('error');
    expect(new Parser().parse(String.raw`"a\q"`).ok).toBe(false);
  });
  it('compares nested arrays by value and rejects out-of-scope item members', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: [[1, 2]] },
      b: { value: [[1, 2]] },
      same: { rule: 'a == b' },
      different: { rule: 'a != b' },
    });
    expect(engine.exportState().values).toMatchObject({ same: true, different: false });
    expect(() => engine.compile({ x: { rule: '$item.foo' } })).toThrow(
      expect.objectContaining({ code: ErrorCode.CompileUndefinedIdentifier }),
    );
  });
  it('requires enough parser depth to parse a literal', () => {
    for (const maxDepth of [1, 2, 3]) expect(() => new Parser({ maxDepth })).toThrow();
    expect(new Parser({ maxDepth: 4 }).parse('1').ok).toBe(true);
  });
  it.each(['rows', 'rows[0]', 'rows[0][1]', 'meta'])('rejects container read %s', (rule) => {
    const engine = new WtEngine();
    expect(() =>
      engine.compile({
        rows: { collection: { itemSchema: { x: { value: 1 } } } },
        meta: { group: true },
        bad: { rule },
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.CompileUndefinedIdentifier }));
  });
  it('binds indexed iterator items only inside the predicate and projection', () => {
    const engine = new WtEngine();
    engine.compile({
      matrix: {
        value: [
          [1, 2],
          [3, 4],
        ],
      },
      total: { rule: 'SUM_IF(matrix, $item[0] > 1, $item[1])' },
    });
    expect(engine.exportState().values.total).toBe(4);
    expect(() => engine.compile({ x: { rule: '$item + 1' } })).toThrow(
      expect.objectContaining({ code: ErrorCode.CompileUndefinedIdentifier }),
    );
  });
  it('allows explicitly parenthesized comparisons on the left while rejecting unparenthesized chaining', () => {
    const parser = new Parser();
    expect(parser.parse('(a == b) == true').ok).toBe(true);
    expect(parser.parse('(a > 0) != (b > 0)').ok).toBe(true);
    expect(parser.parse('true == (a == b)').ok).toBe(true);
    expect(parser.parse('a == b == c').ok).toBe(false);
    expect(parser.parse('a > b > c').ok).toBe(false);
  });

  it('keeps exact aggregates independent of order and preserves small divisors', () => {
    const parser = new Parser();
    const evaluator = new Evaluator(FunctionRegistry.createWithBuiltins(), undefined, undefined, {});
    for (const [expression, value] of [
      ['SUM(6e8, 6e8, -5e8)', '700000000'],
      ['SUM(6e8, -5e8, 6e8)', '700000000'],
      ['AVG(6e8, 6e8)', '600000000'],
      ['AVG(6e8, 6e8, -6e8)', '200000000'],
      ['AVG(-6e8, 6e8, 6e8)', '200000000'],
      ['1 / 0.0000004', '2500000'],
      ['1 / 0.0000005', '2000000'],
    ] as const) {
      const parsed = parser.parse(expression);
      if (!parsed.ok) throw new Error(parsed.error.message);
      expect(evaluator.evaluate(parsed.node, {})).toEqual({ ok: true, value, decimal: true });
    }
  });

  it('bounds TODAY() and isolates $item.index', () => {
    // TODAY() bounds in UTC and non-UTC IANA zones
    const yearNeg = new WtEngine({
      clock: () => Date.parse('-000001-06-15T12:00:00Z'),
      timeZone: TimeZone.Utc,
    });
    yearNeg.compile({ d: { rule: 'TODAY()' } });
    expect(yearNeg.getBlackboard().get('d')?.kind).toBe('error');

    const yearZeroUtc = new WtEngine({
      clock: () => Date.parse('0000-06-15T12:00:00Z'),
      timeZone: TimeZone.Utc,
    });
    yearZeroUtc.compile({ d: { rule: 'TODAY()' } });
    expect(yearZeroUtc.getBlackboard().get('d')).toEqual({ kind: 'value', value: '0000-06-15' });

    const yearZeroNy = new WtEngine({
      clock: () => Date.parse('0000-06-15T12:00:00Z'),
      timeZone: 'America/New_York',
    });
    yearZeroNy.compile({ d: { rule: 'TODAY()' } });
    expect(yearZeroNy.getBlackboard().get('d')).toEqual({ kind: 'value', value: '0000-06-15' });

    const yearOver = new WtEngine({
      clock: () => Date.parse('+010000-01-01T12:00:00Z'),
      timeZone: TimeZone.Utc,
    });
    yearOver.compile({ d: { rule: 'TODAY()' } });
    expect(yearOver.getBlackboard().get('d')?.kind).toBe('error');

    // $item.index does not leak into ANY / ALL / SUM_IF / COUNT_IF element scope
    const itemEngine = new WtEngine();
    itemEngine.compile({
      groups: {
        collection: {
          itemSchema: {
            nums: { value: [10, 20] },
            check: { rule: 'ANY(nums, $item.index == 2)' },
          },
        },
      },
      'groups[2].nums': { value: [10, 20] },
      'groups[2].check': { rule: 'ANY(nums, $item.index == 2)' },
    });
    const leakNode = itemEngine.getBlackboard().get('groups[2].check');
    expect(leakNode?.kind).toBe('error');
    if (leakNode?.kind === 'error') {
      expect(leakNode.error.code).toBe(ErrorCode.EvalNullAccess);
    }
  });
});
