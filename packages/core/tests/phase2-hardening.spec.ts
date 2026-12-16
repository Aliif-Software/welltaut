import { describe, expect, it } from 'vitest';

import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  Parser,
  PrecisionMode,
  Evaluator,
  FunctionRegistry,
  SchemaLintCode,
  SchemaTransform,
  TimeZone,
  WtEngine,
  WtProtocolError,
  WtValidation,
  lintSchema,
  type EvaluationTraceEvent,
} from '../src';

describe('Phase 2 hardening: strict booleans, paths, validation caches, precision & linter', () => {
  it('enforces strict boolean semantics on visibility rules and reports EVAL_TYPE_MISMATCH', () => {
    const traces: EvaluationTraceEvent[] = [];
    const engine = new WtEngine({ onTrace: (event) => traces.push(event) });
    engine.compile({
      flag: { value: 'false' },
      num: { value: 1 },
      a: {
        value: 'hi',
        visibility: { rule: 'flag', onHide: HiddenValueBehavior.Preserve },
      },
      b: {
        value: 'hi',
        visibility: { rule: 'num', onHide: HiddenValueBehavior.Preserve },
      },
    });
    expect(engine.isFieldVisible('a')).toBe(false);
    expect(engine.isFieldVisible('b')).toBe(false);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'flag',
      payload: 'true',
      origin: CommandOrigin.User,
    });
    expect(engine.isFieldVisible('a')).toBe(false);
    const visError = traces.at(-1)?.visibilityErrors?.find((entry) => entry.path === 'a');
    expect(visError?.code).toBe(ErrorCode.EvalTypeMismatch);
  });

  it('enforces strict === true semantics on expression and custom validation rules', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    validation.registerValidator('truthyString', (() => 'yes') as unknown as () => boolean);
    engine.compile({
      items: { collection: { itemSchema: { flag: { value: false } } } },
      'items[0].flag': { value: false },
      strRule: { value: 'ok', validations: [{ rule: '"false"', message: 'must be bool' }] },
      numRule: { value: 'ok', validations: [{ rule: '1', message: 'must be bool' }] },
      arrRule: { value: 'ok', validations: [{ rule: 'items[*].flag', message: 'must be bool' }] },
      customRule: {
        value: 'ok',
        validations: [{ rule: 'truthyString', message: 'must be true' }],
      },
      validRule: { value: 5, validations: [{ rule: 'value > 0', message: 'positive' }] },
    });
    expect(validation.validateField('strRule').valid).toBe(false);
    expect(validation.validateField('numRule').valid).toBe(false);
    expect(validation.validateField('arrRule').valid).toBe(false);
    expect(validation.validateField('customRule').valid).toBe(false);
    expect(validation.validateField('validRule').valid).toBe(true);
  });

  it('resolves concrete indexed collection paths such as items[0].price and nested groups[0].items[1].price', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 10 } } } },
      'items[0].price': { value: 42 },
      firstPrice: { rule: 'items[0].price' },
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { price: { value: 0 } } } },
          },
        },
      },
      'groups[0].items': { collection: { itemSchema: { price: { value: 0 } } } },
      'groups[0].items[1].price': { value: 99 },
      nestedPick: { rule: 'groups[0].items[1].price' },
    });
    expect(engine.getBlackboard().get('firstPrice')).toEqual({ kind: 'value', value: 42 });
    expect(engine.getBlackboard().get('nestedPick')).toEqual({ kind: 'value', value: 99 });
  });

  it('supports flattened nested objects inside collections, collections inside objects, and rejects missing [*]', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { 'tax.amount': { value: 5 } } } },
      'order.items': { collection: { itemSchema: { price: { value: 12 } } } },
      taxSum: { rule: 'SUM(items[*].tax.amount)' },
      orderSum: { rule: 'SUM(order.items[*].price)' },
    });
    engine.appendItem('items', { 'tax.amount': 7 });
    engine.appendItem('items', { 'tax.amount': 3 });
    engine.appendItem('order.items', { price: 25 });
    expect(engine.getBlackboard().get('taxSum')).toEqual({ kind: 'value', value: 10 });
    expect(engine.getBlackboard().get('orderSum')).toEqual({ kind: 'value', value: 25 });

    const badEngine = new WtEngine();
    expect(() =>
      badEngine.compile({
        items: { collection: { itemSchema: { price: { value: 5 } } } },
        bad: { rule: 'items.price' },
      }),
    ).toThrowError(WtProtocolError);

    const lintMissingWildcard = lintSchema({
      items: { collection: { itemSchema: { price: { value: 5 } } } },
      bad: { rule: 'items.price' },
    });
    expect(lintMissingWildcard.ok).toBe(false);
    expect(
      lintMissingWildcard.issues.some((i) => i.code === SchemaLintCode.UndefinedDependency),
    ).toBe(true);
  });

  it('allows explicitly parenthesized comparisons on the left while rejecting unparenthesized chaining', () => {
    const parser = new Parser();
    expect(parser.parse('(a == b) == true').ok).toBe(true);
    expect(parser.parse('(a > 0) != (b > 0)').ok).toBe(true);
    expect(parser.parse('true == (a == b)').ok).toBe(true);
    expect(parser.parse('a == b == c').ok).toBe(false);
    expect(parser.parse('a > b > c').ok).toBe(false);
  });

  it('preserves object-group visibility in SchemaTransform as a non-editable group node', () => {
    const transformed = new SchemaTransform().transform({
      version: '1.0',
      fields: {
        show: { type: 'checkbox', value: false },
        billing: {
          type: 'object',
          visibility: { rule: 'show == true', onHide: HiddenValueBehavior.Preserve },
          fields: {
            street: { type: 'text', value: '123 Main' },
          },
        },
      },
    });
    expect(transformed.coreSchema['billing']?.group).toBe(true);

    const engine = new WtEngine();
    engine.compile(transformed.coreSchema);
    expect(engine.isFieldVisible('billing')).toBe(false);
    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'billing',
        payload: 'x',
        origin: CommandOrigin.User,
      }),
    ).toThrowError(WtProtocolError);
    expect(() =>
      engine.dispatch({
        type: CommandType.Delete,
        path: 'billing',
        origin: CommandOrigin.User,
      }),
    ).toThrowError(WtProtocolError);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'show',
      payload: true,
      origin: CommandOrigin.User,
    });
    expect(engine.isFieldVisible('billing')).toBe(true);
    expect(Object.hasOwn(engine.exportState().values, 'billing')).toBe(false);
  });

  it('invalidates cross-field custom validators, indexed array deps, RemoveItem rollback sibling deps, literal value field, and promoted decimal validation', () => {
    // Cross-field custom validator
    const e1 = new WtEngine();
    const v1 = new WtValidation(e1);
    v1.registerValidator(
      'matchesPw',
      (val, ctx) =>
        val ===
        (ctx.engine.getBlackboard().get('pw')?.kind === 'value'
          ? (ctx.engine.getBlackboard().get('pw') as { kind: 'value'; value: unknown }).value
          : undefined),
    );
    e1.compile({
      pw: { value: 'abc' },
      confirm: { value: 'abc', validations: [{ rule: 'matchesPw', message: 'mismatch' }] },
      'user.tags': { value: ['x', 'y'] },
      tagCheck: {
        value: 'ok',
        validations: [{ rule: 'user.tags[0] == "x"', message: 'must start with x' }],
      },
    });
    expect(v1.validateField('confirm').valid).toBe(true);
    e1.dispatch({
      type: CommandType.SetValue,
      path: 'pw',
      payload: 'xyz',
      origin: CommandOrigin.User,
    });
    expect(v1.validateField('confirm').valid).toBe(false);

    // Indexed array dependency invalidation (including dotted flattened array key)
    expect(v1.validateField('tagCheck').valid).toBe(true);
    e1.dispatch({
      type: CommandType.SetValue,
      path: 'user.tags',
      payload: ['z', 'y'],
      origin: CommandOrigin.User,
    });
    expect(v1.validateField('tagCheck').valid).toBe(false);

    // validateFieldValue sibling override shadowed by root field of same name
    const e2 = new WtEngine();
    const v2 = new WtValidation(e2);
    e2.compile({
      price: { value: 10 },
      max: { value: 100 },
      items: {
        collection: {
          itemSchema: {
            price: { value: 50, validations: [{ rule: 'price > 100', message: 'low' }] },
            qty: { value: 10, validations: [{ rule: 'qty <= max', message: 'exceeds max' }] },
            max: { value: 20 },
          },
        },
      },
    });
    e2.appendItem('items');
    expect(v2.validateFieldValue('items[0].price', 200).valid).toBe(true);

    // RemoveItem rollback restores sibling reverse dependency binding to items[0].max
    expect(() =>
      e2.batch((dispatch) => {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'items',
          index: 0,
          origin: CommandOrigin.User,
        });
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(v2.validateField('items[0].qty').valid).toBe(true);
    e2.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].max',
      payload: 5,
      origin: CommandOrigin.User,
    });
    expect(v2.validateField('items[0].qty').valid).toBe(false);

    // Literal schema field named 'value'
    const e3 = new WtEngine();
    const v3 = new WtValidation(e3);
    e3.compile({
      value: { value: 100, validations: [{ rule: 'value > 0', message: 'positive' }] },
      discount: { value: 200, validations: [{ rule: 'discount <= value', message: 'too high' }] },
    });
    expect(v3.validateField('value').valid).toBe(true);
    expect(v3.validateField('discount').valid).toBe(false);
    e3.dispatch({
      type: CommandType.SetValue,
      path: 'value',
      payload: 250,
      origin: CommandOrigin.User,
    });
    expect(v3.validateField('discount').valid).toBe(true);

    // Promoted decimal computed field validation using `value` alias
    const e4 = new WtEngine();
    const v4 = new WtValidation(e4);
    e4.compile({
      price: { value: '0.1', precision: PrecisionMode.Decimal },
      total: {
        rule: 'price + 0.2',
        validations: [{ rule: 'value == 0.1 + 0.2', message: 'decimal mismatch' }],
      },
    });
    expect(e4.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: '0.3' });
    expect(v4.validateField('total').valid).toBe(true);
  });

  it('keeps exact aggregates independent of order and preserves small divisors', () => {
    const parser = new Parser();
    const evaluator = new Evaluator(
      FunctionRegistry.createWithBuiltins(),
      undefined,
      undefined,
      {},
    );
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

  it('catches itemSchema undefined deps/cycles, wildcard cycles, and avoids false-positive UNUSED_COMPUTED in lintSchema()', () => {
    const itemLint = lintSchema({
      items: {
        collection: {
          itemSchema: {
            a: { rule: 'b + missing' },
            b: { rule: 'a' },
          },
        },
      },
    });
    expect(itemLint.ok).toBe(false);
    expect(itemLint.issues.some((i) => i.code === SchemaLintCode.UndefinedDependency)).toBe(true);
    expect(itemLint.issues.some((i) => i.code === SchemaLintCode.CycleDetected)).toBe(true);

    const wildcardCycle = lintSchema({
      items: { collection: { itemSchema: { price: { value: 1 } } } },
      'items[0].price': { rule: 'total * 0.5' },
      total: { rule: 'SUM(items[*].price)' },
    });
    expect(wildcardCycle.ok).toBe(false);
    expect(wildcardCycle.issues.some((i) => i.code === SchemaLintCode.CycleDetected)).toBe(true);

    const noFalseUnused = lintSchema({
      rate: { value: 2 },
      sharedFactor: { rule: 'rate * 10' },
      limitCheck: { rule: 'rate + 5' },
      input: { value: 1, validations: [{ rule: 'value <= limitCheck', message: 'over' }] },
      items: {
        collection: {
          itemSchema: {
            qty: { value: 1 },
            sub: { rule: 'qty * sharedFactor' },
          },
        },
      },
      'items[0].qty': { value: 2 },
      'items[0].sub': { rule: 'qty * sharedFactor' },
      grandTotal: { rule: 'SUM(items[*].sub)' },
    });
    const unusedPaths = noFalseUnused.issues
      .filter((i) => i.code === SchemaLintCode.UnusedComputed)
      .map((i) => i.path);
    expect(unusedPaths).toEqual(['grandTotal']);
  });
});
