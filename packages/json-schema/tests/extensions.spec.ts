import {
  CommandType,
  ErrorCode,
  EngineLimit,
  FieldMetadataKey,
  FunctionName,
  HiddenValueBehavior,
  importStructuredData,
  PrecisionMode,
  toStructuredData,
  ValidationRuleName,
  WtEngine,
  WtValidation,
} from '@welltaut/core';
import { describe, expect, it } from 'vitest';

import { compile, extended, field, issue, list, record, ref, rejects } from './fixtures';

const x = '/properties/x';
const at = x + '/x-welltaut';
const policy = (onHide: HiddenValueBehavior) => ({ rule: 'show', onHide });
const mode = PrecisionMode.Decimal;
const replace = { mode: 'replace' } as const;

describe('closed WellTaut extension', () => {
  it('promotes Standard visibility and validation through a Decimal dependency', () => {
    const rule = 'price >= DECIMAL("100")';
    const { coreSchema } = compile(
      record({
        price: extended({ precision: { mode } }),
        note: extended({ visibility: { rule, onHide: HiddenValueBehavior.Preserve } }),
        label: extended({ validations: [{ rule, message: 'Below minimum' }] }),
      }),
    );
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile(coreSchema);
    for (const price of ['99', '100']) {
      importStructuredData(engine, { price, note: 'n', label: 'l' }, replace);
      expect(engine.getVisibilityError('note')).toBeUndefined();
      expect(engine.isFieldVisible('note')).toBe(price === '100');
      expect(validation.validateField('label').valid).toBe(price === '100');
    }
    validation.destroy();
    engine.destroy();
  });

  it('is inert when empty and rejects other extension syntax', () => {
    expect(compile(field(extended({}))).coreSchema.x).toEqual({
      precision: PrecisionMode.Standard,
    });
    for (const bad of [true, false, '', null, [], 42]) rejects(field(extended(bad)), 'extension', 'x-welltaut', at);
    for (const [data, key, path] of [
      [{ other: true }, 'other', '/other'],
      [{ precision: { mode, scale: 2 } }, 'scale', '/precision/scale'],
      [{ precision: {} }, 'mode', '/precision'],
      [{ precision: { mode, integer: 'true' } }, 'integer', '/precision/integer'],
      [{ precision: { mode, minimum: 0 } }, 'minimum', '/precision/minimum'],
      [{ rule: ' ' }, FieldMetadataKey.Rule, '/rule'],
      [{ rule: () => true }, FieldMetadataKey.Rule, '/rule'],
      [{ visibility: { rule: 'true' } }, 'onHide', '/visibility'],
      [{ visibility: { rule: 'a', onHide: 'drop' } }, 'onHide', '/visibility/onHide'],
      [{ visibility: { ...policy(HiddenValueBehavior.Preserve), extra: 1 } }, 'extra', '/visibility/extra'],
      [{ validations: false }, FieldMetadataKey.Validations, '/validations'],
      [{ validations: [{}] }, 'message', '/validations/0'],
      [{ validations: [{ rule: 'true', message: ' ' }] }, 'message', '/validations/0/message'],
      [{ validations: [{ rule: () => true, message: 'x' }] }, FieldMetadataKey.Rule, '/validations/0/rule'],
      [{ validations: [{ rule: 'true', message: 'x', severity: 'info' }] }, 'severity', '/validations/0/severity'],
      [{ validations: [{ rule: 'true', message: 'x', async: true }] }, 'async', '/validations/0/async'],
      [{ ui: { label: true } }, 'label', '/ui/label'],
      [{ ui: { component: 'Button' } }, 'component', '/ui/component'],
      [{ ui: { props: {} } }, 'props', '/ui/props'],
    ] as const)
      rejects(field(extended(data)), 'extension', key, at + path);
    rejects(
      field(extended({ precision: { mode: PrecisionMode.Standard } })),
      'precision',
      'mode',
      at + '/precision/mode',
    );
    rejects(
      field(extended({ precision: { mode } }, 'number')),
      'conflict',
      FieldMetadataKey.Precision,
      at + '/precision',
    );
  });

  it('retains the enclosing reference trace for a required calculated property', () => {
    rejects(
      {
        ...field(ref('Order')),
        $defs: {
          Order: record({ total: ref('Total') }, ['total']),
          Total: extended({ rule: '1' }, 'number'),
        },
      },
      'conflict',
      FieldMetadataKey.Rule,
      '/$defs/Total/x-welltaut/rule',
      ['/properties/x/$ref', '/$defs/Order/properties/total/$ref'],
    );
  });

  it('detects interactions only in the relevant context', () => {
    const calculated = extended({ rule: '1' }, 'number');
    rejects(field({ ...calculated, default: 0 }), 'conflict', 'default', x + '/default');
    rejects(field({ ...calculated, readOnly: false }), 'conflict', 'readOnly', x + '/readOnly');
    rejects(record({ x: calculated }, ['x']), 'conflict', FieldMetadataKey.Rule, at + '/rule');
    rejects(
      { ...record({ x: ref('Total') }, ['x']), $defs: { Total: calculated } },
      'conflict',
      FieldMetadataKey.Rule,
      '/$defs/Total/x-welltaut/rule',
      ['/properties/x/$ref'],
    );
    rejects(
      record({ x: extended({ visibility: policy(HiddenValueBehavior.Omit) }) }, ['x']),
      'conflict',
      'onHide',
      at + '/visibility/onHide',
    );
    for (const node of [
      extended({ visibility: policy(HiddenValueBehavior.Reset) }),
      extended({ visibility: policy(HiddenValueBehavior.Reset), rule: '1' }, ['null', 'integer']),
    ])
      rejects(field(node), 'conflict', 'onHide', at + '/visibility/onHide');
  });

  it('resolves calculations, visibility and validation expressions strictly', () => {
    for (const rule of ['missing', 'unknown(1)', 'ABS(1, 2)', '1 +', 'MATCH("x","(")']) {
      rejects(field(extended({ rule })), 'expression', FieldMetadataKey.Rule, at + '/rule');
    }
    rejects(
      record({ a: extended({ rule: 'b' }), b: extended({ rule: 'a' }) }),
      'expression',
      FieldMetadataKey.Rule,
      '/properties/b/x-welltaut/rule',
    );
    rejects(
      field(extended({ visibility: policy(HiddenValueBehavior.Preserve) })),
      'expression',
      FieldMetadataKey.Rule,
      at + '/visibility/rule',
    );
    for (const rule of ['remote', 'unknown == 10', 'value + 1', '1', 'UNKNOWN(value)']) {
      rejects(
        field(
          extended({
            validations: [
              { rule: 'true', message: 'ok' },
              { rule, message: 'bad' },
            ],
          }),
        ),
        'expression',
        FieldMetadataKey.Rule,
        at + '/validations/1/rule',
      );
    }
    rejects(
      {
        ...field(list(record({ total: ref('Bad') }))),
        $defs: { Bad: extended({ rule: 'missing * 2' }) },
      },
      'expression',
      FieldMetadataKey.Rule,
      '/$defs/Bad/x-welltaut/rule',
      ['/properties/x/items/properties/total/$ref'],
    );
    rejects(
      { ...record({}), $defs: { Unused: extended({ rule: 'bad(' }) } },
      'expression',
      FieldMetadataKey.Rule,
      '/$defs/Unused/x-welltaut/rule',
    );
  });

  describe('visibility predicates', () => {
    const schema = (rule: string, validation = 'value >= 0') =>
      record({
        a: { type: 'number' },
        b: { type: 'number' },
        show: { type: 'boolean' },
        label: { type: 'string' },
        scores: list({ type: 'number' }),
        x: extended(
          {
            rule: 'a + b',
            visibility: { rule, onHide: HiddenValueBehavior.Preserve },
            validations: [{ rule: validation, message: 'Invalid total' }],
          },
          'number',
        ),
      });

    it.each([
      '42',
      '"yes"',
      'a + b',
      'a && show',
      'show || label',
      '!a',
      'a ? true : false',
      'IF(a, true, false)',
      'a',
      'label',
      `${FunctionName.If}(show, true, 1)`,
      `${FunctionName.Coalesce}(show, label)`,
    ])('rejects non-boolean %s at the visibility rule', (rule) => {
      rejects(schema(rule), 'expression', FieldMetadataKey.Rule, at + '/visibility/rule');
    });

    it.each([
      'true',
      'false',
      'show',
      'a > b',
      '!show || a == b',
      `${FunctionName.If}(show, a > b, false)`,
      `${FunctionName.Coalesce}(show, false)`,
      `${FunctionName.IsNull}(label)`,
      `${FunctionName.Contains}(label, "yes")`,
      `${FunctionName.Match}(label, "^y")`,
      `${FunctionName.Any}(scores, $item > 0)`,
      `${FunctionName.All}(scores, $item >= 0)`,
    ])('accepts boolean %s alongside a calculation and validation', (rule) => {
      expect(compile(schema(rule)).coreSchema.x?.visibility?.rule).toBe(rule);
    });

    it('distinguishes visibility and validation dependency errors on the same field', () => {
      const missing = 'missing > 0';
      rejects(schema(missing), 'expression', FieldMetadataKey.Rule, at + '/visibility/rule');
      rejects(schema('show', missing), 'expression', FieldMetadataKey.Rule, at + '/validations/0/rule');
    });
  });

  it('checks cold validators, scoped boolean references and the parser limit', () => {
    const asserted = (rule: string) => extended({ validations: [{ rule, message: 'Requires approval' }] });
    for (const rule of ['remote', '5', 'value + 1']) {
      rejects(
        { ...record({}), $defs: { Cold: asserted(rule) } },
        'expression',
        FieldMetadataKey.Rule,
        '/$defs/Cold/x-welltaut/validations/0/rule',
      );
    }
    const schema = record({
      approved: { type: 'boolean' },
      groups: list(
        record({
          allowed: { type: 'boolean' },
          items: list(
            record({
              first: asserted('$parent.allowed'),
              second: asserted('$parent2.approved'),
            }),
          ),
        }),
      ),
      enabled: asserted('groups[0].allowed'),
    });
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    try {
      engine.compile(compile(schema).coreSchema);
      const data = {
        approved: true,
        enabled: 'x',
        groups: [{ allowed: true, items: [{ first: 'a', second: 'b' }] }],
      };
      importStructuredData(engine, data, replace);
      expect(validation.getValidationStatus({}).ready).toBe(true);
      engine.dispatch({ type: CommandType.SetValue, path: 'groups[0].allowed', payload: false });
      expect(validation.getValidationStatus({}).ready).toBe(false);
    } finally {
      engine.destroy();
    }
    const rule = '('.repeat(EngineLimit.MaxExpressionDepth + 1) + '1' + ')'.repeat(EngineLimit.MaxExpressionDepth + 1);
    rejects(field(extended({ rule })), 'limit', FieldMetadataKey.Rule, at + '/rule');
  });

  it('checks dependency resolution and cycles even in unreachable definitions', () => {
    const unused = (node: unknown) => ({ ...record({}), $defs: { Unused: node } });
    const rule = (source: string) => extended({ rule: source }, 'number');
    const validation = (source: string) => extended({ validations: [{ rule: source, message: 'Check' }] });
    const suffix = '/x-welltaut/rule';
    rejects(unused(rule('missing')), 'expression', FieldMetadataKey.Rule, '/$defs/Unused' + suffix);
    rejects(
      unused(validation('missing == 1')),
      'expression',
      FieldMetadataKey.Rule,
      '/$defs/Unused/x-welltaut/validations/0/rule',
    );
    rejects(
      unused(record({ a: rule('b'), b: rule('a') })),
      'expression',
      FieldMetadataKey.Rule,
      '/$defs/Unused/properties/b' + suffix,
    );
    const source = {
      ...record({ rate: { type: 'number' } }),
      $defs: {
        Choice: validation('active'),
        Line: record({
          cost: rule('rate * qty'),
          qty: { type: 'number' },
          active: { type: 'boolean' },
          flag: ref('Choice'),
        }),
      },
    };
    const { coreSchema, annotations } = compile(source);
    expect(Object.keys(coreSchema)).toEqual(['rate']);
    expect(Object.keys(annotations)).toEqual([]);
  });

  it('restricts $item to real iterator predicates and projections', () => {
    for (const rule of ['$item', '$item.unknown', 'SUM_IF($item, true)']) {
      rejects(field(extended({ rule })), 'expression', FieldMetadataKey.Rule, at + '/rule');
    }
    const input = list({ type: 'number' });
    rejects(
      record({ input, total: extended({ rule: 'ANY(input, $item.secret)' }, 'boolean') }),
      'expression',
      FieldMetadataKey.Rule,
      '/properties/total/x-welltaut/rule',
    );
    rejects(
      field(extended({ rule: '1', validations: [{ rule: '$index > 0', message: 'row' }] })),
      'expression',
      FieldMetadataKey.Rule,
      at + '/validations/0/rule',
    );
    compile(record({ input, total: extended({ rule: 'SUM_IF(input, $item > 0, $item * 2)' }, 'number') }));
    compile(field(list(record({ idx: extended({ rule: '$item.index' }, 'integer') }))));
  });

  it('keeps UI and declared validations distinct from JSON assertions', () => {
    const ui = { label: 'Email', hint: 'Contact us', placeholder: 'a@b.test' };
    const validations = [
      { rule: ValidationRuleName.Required, message: 'Required' },
      { rule: ValidationRuleName.Email, message: 'Bad address', severity: 'warning' },
      { rule: 'LEN(value) > 2', message: 'Too short', severity: 'error' },
    ];
    const { coreSchema, check, annotations } = compile(
      record(
        {
          x: extended({ ui, validations }),
          enabled: extended({ validations: [{ rule: ValidationRuleName.RequiredTrue, message: 'Accept' }] }, 'boolean'),
        },
        ['x', 'enabled'],
      ),
    );
    expect(annotations).toEqual({ [x]: { ui } });
    expect(coreSchema.x).toEqual({ precision: PrecisionMode.Standard, validations });
    expect(Object.isFrozen(coreSchema.x?.validations)).toBe(true);
    expect(Object.isFrozen(coreSchema.x?.validations?.[0])).toBe(true);
    ui.label = 'changed';
    expect(annotations[x]?.ui?.label).toBe('Email');
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    try {
      engine.compile(coreSchema);
      const input = { x: '', enabled: false };
      expect(check(input)).toEqual([]);
      importStructuredData(engine, input, replace);
      expect(validation.getValidationStatus({}).ready).toBe(false);
      importStructuredData(engine, { x: 'a@b.test', enabled: true }, replace);
      expect(validation.getValidationStatus({}).ready).toBe(true);
    } finally {
      engine.destroy();
    }
  });

  it('gates input, recalculated output and subsequent direct writes separately', () => {
    const { coreSchema, check } = compile(
      record(
        {
          units: { type: 'integer', minimum: 1 },
          price: extended({ precision: { mode } }),
          line: {
            ...extended({ precision: { mode, maximum: '10' }, rule: 'price * units' }),
            readOnly: true,
          },
        },
        ['units', 'price'],
      ),
    );
    const engine = new WtEngine();
    try {
      engine.compile(coreSchema);
      const input = { price: '1.25', units: 3 };
      expect(check(input)).toEqual([]);
      importStructuredData(engine, input, replace);
      const output = toStructuredData(engine);
      expect(output).toEqual({ ...input, line: '3.75' });
      expect(check(output)).toEqual([]);
      expect(() => importStructuredData(engine, output, replace)).toThrow(
        expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
      );
      expect(toStructuredData(engine, { includeComputed: false })).toEqual(input);
      expect(check({ ...input, units: 9 })).toEqual([]);
      engine.dispatch({ type: CommandType.SetValue, path: 'units', payload: 9 });
      issue(
        check(toStructuredData(engine)),
        'bound',
        'maximum',
        '/properties/line/x-welltaut/precision/maximum',
        '/line',
      );
      engine.dispatch({ type: CommandType.SetValue, path: 'units', payload: 0 });
      issue(check(toStructuredData(engine)), 'bound', 'minimum', '/properties/units/minimum', '/units');
    } finally {
      engine.destroy();
    }
  });

  it('retains JSON assertions even when a field is hidden or has been reset', () => {
    const { coreSchema, check } = compile(
      record(
        {
          show: { type: 'boolean' },
          x: { ...extended({ visibility: policy(HiddenValueBehavior.Preserve) }), minLength: 1 },
          hide: extended({ visibility: policy(HiddenValueBehavior.Omit) }),
          reset: extended({ visibility: policy(HiddenValueBehavior.Reset) }, ['string', 'null']),
        },
        ['x'],
      ),
    );
    const engine = new WtEngine();
    try {
      engine.compile(coreSchema);
      importStructuredData(engine, { show: true, x: '', hide: 'secret', reset: 'was visible' }, replace);
      engine.dispatch({ type: CommandType.SetValue, path: 'show', payload: false });
      const out = toStructuredData(engine);
      expect(out).toEqual({ show: false, x: '', reset: null });
      issue(check(out), 'length', 'minLength', x + '/minLength', '/x');
    } finally {
      engine.destroy();
    }
  });

  it('checks predicate path chains, primitive boolean arrays, $item.index scope, lint pointers, unused refs, and default data', () => {
    for (const rule of ['(show ? 1 : 2)[0]', '(show ? 1 : 2)[*]', '(show ? 1 : 2).foo', 'ABS(show)[0]']) {
      rejects(
        record({
          show: { type: 'boolean' },
          x: extended({ visibility: { rule, onHide: HiddenValueBehavior.Preserve } }),
        }),
        'expression',
        FieldMetadataKey.Rule,
        at + '/visibility/rule',
      );
      rejects(
        record({
          show: { type: 'boolean' },
          x: extended({ validations: [{ rule, message: 'Bad' }] }),
        }),
        'expression',
        FieldMetadataKey.Rule,
        at + '/validations/0/rule',
      );
    }

    expect(
      compile(
        record({
          flags: list({ type: 'boolean' }),
          x: extended({
            visibility: { rule: 'flags[0]', onHide: HiddenValueBehavior.Preserve },
            validations: [{ rule: 'flags[0]', message: 'Flag required' }],
          }),
          items: list(
            record({
              flags: list({ type: 'boolean' }),
              note: extended({
                visibility: { rule: 'flags[0]', onHide: HiddenValueBehavior.Preserve },
              }),
            }),
          ),
        }),
      ).coreSchema.x,
    ).toBeDefined();

    rejects(
      record({
        x: extended({ visibility: { rule: 'value', onHide: HiddenValueBehavior.Preserve } }, 'boolean'),
      }),
      'expression',
      FieldMetadataKey.Rule,
      at + '/visibility/rule',
    );

    for (const badRule of ['$item.index.foo', '$item.index[0]']) {
      rejects(field(extended({ rule: badRule }, 'number')), 'expression', FieldMetadataKey.Rule, at + '/rule');
    }

    rejects(
      record({
        items: list(
          record({
            scores: list({ type: 'number' }),
            ok: extended({ rule: 'ANY(scores, $item.index == 0)' }, 'boolean'),
          }),
        ),
      }),
      'expression',
      FieldMetadataKey.Rule,
      '/properties/items/items/properties/ok/x-welltaut/rule',
    );

    // Concrete-index cycle preserves template schema pointer and refTrace.
    rejects(
      {
        ...record({ items: list(ref('Row')) }),
        $defs: {
          Row: record({
            a: extended({ rule: 'items[0].b' }, 'number'),
            b: extended({ rule: 'items[0].a' }, 'number'),
          }),
        },
      },
      'expression',
      FieldMetadataKey.Rule,
      '/$defs/Row/properties/a/x-welltaut/rule',
      ['/properties/items/items/$ref'],
    );

    // Scope errors attribute to the expression that referenced the out-of-scope binding.
    rejects(
      record({
        qty: extended(
          {
            validations: [{ rule: 'qty > 0', message: 'Positive' }],
            visibility: { rule: '$index > 0', onHide: HiddenValueBehavior.Preserve },
          },
          'number',
        ),
      }),
      'expression',
      FieldMetadataKey.Rule,
      '/properties/qty/x-welltaut/visibility/rule',
    );

    // Visibility cycle on a rule-bearing field attributes to visibility/rule.
    rejects(
      record({
        a: extended(
          {
            rule: '1',
            visibility: { rule: 'a > 0', onHide: HiddenValueBehavior.Preserve },
          },
          'number',
        ),
      }),
      'expression',
      FieldMetadataKey.Rule,
      '/properties/a/x-welltaut/visibility/rule',
    );

    // Unused definition referencing a reachable expression-bearing definition still gets analyzed.
    rejects(
      {
        ...record({
          items: list(
            record({
              active: { type: 'boolean' },
              used: ref('Choice'),
            }),
          ),
        }),
        $defs: {
          Choice: extended({ validations: [{ rule: 'active', message: 'Req' }] }, 'boolean'),
          UnusedBad: record({
            nested: ref('Choice'),
          }),
        },
      },
      'expression',
      FieldMetadataKey.Rule,
      '/$defs/Choice/x-welltaut/validations/0/rule',
      ['/$defs/UnusedBad/properties/nested/$ref'],
    );

    // Non-JSON value inside default annotation with key 'x-welltaut' classifies as 'schema'.
    rejects(
      record({
        x: { type: 'string', default: { 'x-welltaut': () => true } },
      }),
      'schema',
      'x-welltaut',
      x + '/default/x-welltaut',
    );

    // Property or definition literally named "default" is still a schema, not annotation data.
    rejects(
      record({
        default: extended({ bad: true }),
      }),
      'extension',
      'bad',
      '/properties/default/x-welltaut/bad',
    );
    rejects(
      {
        ...record({ x: ref('default') }),
        $defs: { default: extended({ bad: true }) },
      },
      'extension',
      'bad',
      '/$defs/default/x-welltaut/bad',
      ['/properties/x/$ref'],
    );

    // const, enum, and examples hold JSON data even when containing 'x-welltaut'.
    rejects(
      record({ x: { type: 'string', const: { 'x-welltaut': () => true } } }),
      'schema',
      'x-welltaut',
      x + '/const/x-welltaut',
    );
    rejects(
      record({ x: { type: 'string', enum: [{ 'x-welltaut': () => true }] } }),
      'schema',
      'x-welltaut',
      x + '/enum/0/x-welltaut',
    );
    rejects(
      record({ x: { type: 'string', examples: [{ 'x-welltaut': () => true }] } }),
      'schema',
      'x-welltaut',
      x + '/examples/0/x-welltaut',
    );
  });
});
