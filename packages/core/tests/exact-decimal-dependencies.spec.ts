import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  lintSchema,
  SchemaLintCode,
  canonicalDecimal,
  compareDecimal,
  applyMigrations,
  type AuthoringSchema,
  type ExportedEngineState,
  SchemaTransform,
  CommandType,
  ErrorCode,
  HiddenValueBehavior,
  migrateLegacyDecimalState,
  PrecisionMode,
  WtEngine,
  WtValidation,
  EngineHistory,
} from '../src';
import { getEngineInternalHost } from '../src/core/engine-internal';

const precision = PrecisionMode.Decimal;

describe('builtin DECIMAL promotion', () => {
  const rule = 'DECIMAL("0.1") + DECIMAL("0.2") == DECIMAL("0.3")';
  const visibility = { rule, onHide: HiddenValueBehavior.Preserve };
  const validations = [{ rule, message: 'Inexact' }];

  it('selects exact arithmetic independently for rules, visibility and validation', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ shown: { value: 1, visibility }, checked: { value: 1, validations } });
    expect(engine.getVisibilityError('shown')).toBeUndefined();
    expect(engine.isFieldVisible('shown')).toBe(true);
    expect(validation.validateField('checked').valid).toBe(true);
    engine.compile({
      check: { rule },
      amount: { rule: 'DECIMAL("0.1")' },
      dependent: { rule: 'amount + 0.2' },
      literal: { rule: 'IF(true, 1, "DECIMAL")' },
    });
    expect(engine.exportState().values).toMatchObject({ check: true, amount: '0.1', dependent: '0.3', literal: 1 });
    validation.destroy();
    engine.destroy();
  });

  it('honors explicit Standard even when a Decimal evaluator is available', () => {
    const engine = new WtEngine({ defaultPrecision: precision });
    const validation = new WtValidation(engine);
    const standard = PrecisionMode.Standard;
    engine.compile({
      check: { precision: standard, rule },
      shown: { precision: standard, value: 1, visibility },
      checked: { precision: standard, value: 1, validations },
    });
    expect(engine.explain('check').error?.code).toBe(ErrorCode.EvalTypeMismatch);
    expect(engine.getVisibilityError('shown')?.code).toBe(ErrorCode.EvalTypeMismatch);
    expect(validation.validateField('checked').valid).toBe(false);
    const host = getEngineInternalHost(engine);
    const parsed = host.parseExpression(rule);
    if (!parsed.ok) throw new Error('Expected a valid expression');
    expect(host.evaluateFieldExpression('checked', parsed.node, [])).toMatchObject({
      ok: false,
      error: { code: ErrorCode.EvalTypeMismatch },
    });
    validation.destroy();
    engine.destroy();
  });

  it('promotes empty wildcard templates and recalculates after metadata patches', () => {
    const engine = new WtEngine();
    engine.compile({
      rows: { collection: { itemSchema: { amount: { rule: 'DECIMAL("0.1")' } } } },
      total: { rule: 'SUM(rows[*].amount) + 0.2' },
    });
    expect(engine.explain('total').value).toBe('0.2');
    engine.appendItem('rows');
    expect(engine.explain('total').value).toBe('0.3');
    engine.compile({ amount: { rule: '1' } });
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'amount', payload: { rule } });
    expect(engine.explain('amount').value).toBe(true);
    engine.destroy();
  });

  it('lints Decimal dependencies in Standard visibility and validation expressions', () => {
    const expression = 'TO_NUMBER(price / 3) > DECIMAL("1")';
    const { issues } = lintSchema({
      price: { precision },
      shown: { precision: PrecisionMode.Standard, visibility: { ...visibility, rule: expression } },
      checked: { precision: PrecisionMode.Standard, validations: [{ rule: expression, message: 'Low' }] },
    });
    expect(
      issues
        .filter((issue) => issue.code === SchemaLintCode.UnroundedDecimalDivision)
        .map((issue) => issue.path)
        .sort(),
    ).toEqual(['checked', 'shown']);
  });

  it('lints DECIMAL conversions and downstream division as exact expressions', () => {
    const { issues } = lintSchema({
      amount: { rule: 'ROUND(DECIMAL("0.12"), 1)' },
      third: { rule: 'amount / 3' },
      shown: { visibility: { ...visibility, rule: 'ROUND(DECIMAL("0.12"), 1) > 0' } },
    });
    expect(issues.some((issue) => issue.code === SchemaLintCode.NonDecimalRound)).toBe(false);
    expect(issues).toContainEqual(
      expect.objectContaining({ path: 'third', code: SchemaLintCode.UnroundedDecimalDivision }),
    );
  });
});

describe('compareDecimal', () => {
  it.each([
    ['2', '10', -1],
    ['-12.50', '-12.501', 1],
    ['+001.2500', '125e-2', 0],
    ['-0', '0.0', 0],
    ['9007199254740993', '9007199254740992', 1],
    ['0.17996', '0.18', -1],
  ] as const)('compares %s with %s without rounding', (left, right, result) => {
    expect(compareDecimal(left, right)).toBe(result);
  });

  it('applies the same parsing rules and configured bounds to both inputs', () => {
    const options = { maxScale: 2, maxInputDigits: 3 };
    expect(compareDecimal('2.000', '0.01', options)).toBe(1);
    for (const [value, code] of [
      ['1,25', ErrorCode.EvalTypeMismatch],
      ['0.001', ErrorCode.EvalNumericOverflow],
      ['1000', ErrorCode.EvalNumericOverflow],
    ] as const) {
      expect(() => compareDecimal(value, '1', options)).toThrow(expect.objectContaining({ code }));
      expect(() => compareDecimal('1', value, options)).toThrow(expect.objectContaining({ code }));
    }
  });

  it('matches promoted Decimal rules while an explicit Standard rule rejects string operands', () => {
    const engine = new WtEngine();
    engine.compile({
      left: { precision, value: '2' },
      right: { precision, value: '10' },
      promoted: { rule: 'left < right' },
      standard: { rule: 'left < right', precision: PrecisionMode.Standard },
    });
    expect(engine.explain('promoted').value).toBe(compareDecimal('2', '10') < 0);
    expect(engine.explain('standard').error?.code).toBe(ErrorCode.EvalTypeMismatch);
    engine.destroy();
  });
});

describe('exact decimal engine', () => {
  it('refreshes calculations, visibility and validation on precision changes without rows', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const expression = 'SUM(items[*].line) + 0.1 + 0.2';
    engine.compile({
      rate: { value: 0 },
      items: { collection: { itemSchema: { line: { rule: 'rate * 2' } } } },
      total: { rule: expression },
      equal: { rule: 'total == 0.3' },
      note: {
        value: 'text',
        visibility: { rule: `${expression} == 0.3`, onHide: HiddenValueBehavior.Preserve },
      },
      check: { value: 1, validations: [{ rule: `${expression} == 0.3`, message: 'Inexact' }] },
    });
    const check = (exact: boolean) => {
      expect(engine.exportState().values).toMatchObject({
        total: exact ? '0.3' : 0.1 + 0.2,
        equal: exact,
      });
      expect(engine.isFieldVisible('note')).toBe(exact);
      expect(validation.validateField('check').valid).toBe(exact);
    };
    check(false);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rate',
      payload: { precision, value: '0' },
    });
    check(true);
    engine.appendItem('items');
    check(true);
    engine.removeItem('items', 0);
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rate',
      payload: { precision: PrecisionMode.Standard, value: 0 },
    });
    check(false);
  });

  it('refreshes an empty column when another collection gains or loses a Decimal row', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const expression = 'SUM(items[*].line) + 0.1 + 0.2';
    engine.compile({
      groups: {
        collection: {
          itemSchema: { fees: { collection: { itemSchema: { rate: { value: 0 } } } } },
        },
      },
      'groups[0].fees': { collection: { itemSchema: { rate: { precision, value: '0' } } } },
      items: { collection: { itemSchema: { line: { rule: 'SUM(groups[*].fees[*].rate)' } } } },
      total: { rule: expression },
      note: {
        visibility: { rule: `${expression} == 0.3`, onHide: HiddenValueBehavior.Preserve },
      },
      check: { validations: [{ rule: `${expression} == 0.3`, message: 'Inexact' }] },
    });
    const check = (exact: boolean) => {
      expect(engine.exportState().values.total).toBe(exact ? '0.3' : 0.1 + 0.2);
      expect(engine.isFieldVisible('note')).toBe(exact);
      expect(validation.validateField('check').valid).toBe(exact);
    };
    check(false);
    engine.appendItem('groups[0].fees');
    check(true);
    const saved = engine.exportState();
    engine.removeItem('groups[0].fees', 0);
    check(false);
    engine.importState(saved);
    check(true);
    engine.destroy();
  });

  it('restores precision after deleting the last patched row used by an empty template', () => {
    const engine = new WtEngine();
    engine.compile({
      rates: { collection: { itemSchema: { amount: { value: 0 } } } },
      items: { collection: { itemSchema: { line: { rule: 'SUM(rates[*].amount)' } } } },
      total: { rule: 'SUM(items[*].line) + 0.1 + 0.2' },
    });
    const history = new EngineHistory(engine);
    history.attach();
    engine.appendItem('rates');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'rates[0].amount',
      payload: { precision, value: '0' },
    });
    expect(engine.exportState().values.total).toBe('0.3');
    engine.removeItem('rates', 0);
    expect(engine.exportState().values.total).toBe(0.1 + 0.2);
    history.undo();
    expect(engine.exportState().values.total).toBe('0.3');
    history.redo();
    expect(engine.exportState().values.total).toBe(0.1 + 0.2);
    engine.destroy();
  });

  it('refreshes a validation-only wildcard just when its precision changes', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      rate: { value: '0' },
      other: { value: '0' },
      items: { collection: { itemSchema: { line: { rule: 'rate * 2' } } } },
      check: {
        value: 1,
        validations: [
          {
            rule: 'SUM(items[*].line) + 0.1 + 0.2 == 0.3',
            message: 'Inexact',
          },
        ],
      },
    });
    expect(validation.validateField('check').valid).toBe(false);
    const before = validation.getValidationStatusRevision();
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'other', payload: { precision } });
    expect(validation.getValidationStatusRevision()).toBe(before);
    engine.dispatch({ type: CommandType.PatchMetadata, path: 'rate', payload: { precision } });
    expect(validation.getValidationStatusRevision()).toBeGreaterThan(before);
    expect(validation.validateField('check').valid).toBe(true);
    engine.destroy();
  });

  it('refreshes validation when removing a patched concrete row referenced directly', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      items: { collection: { itemSchema: { rate: {} } } },
      groups: {
        collection: {
          itemSchema: { items: { collection: { itemSchema: { rate: {} } } } },
        },
      },
      alwaysNull: { rule: 'IF(false, items[0].rate, null)' },
      nestedNull: { rule: 'IF(false, groups[0].items[0].rate, null)' },
      check: {
        value: 0,
        validations: [{ rule: 'COALESCE(alwaysNull, 0) + 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
      directCheck: {
        value: 0,
        validations: [{ rule: 'IF(false, items[0].rate, 0) + 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
      nestedCheck: {
        value: 0,
        validations: [{ rule: 'COALESCE(nestedNull, 0) + 0.1 + 0.2 == 0.3', message: 'Inexact' }],
      },
    });

    engine.appendItem('items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].rate',
      payload: { precision },
    });
    engine.appendItem('groups');
    engine.appendItem('groups[0].items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].items[0].rate',
      payload: { precision },
    });
    expect(validation.validateField('check').valid).toBe(true);
    expect(validation.validateField('directCheck').valid).toBe(true);
    expect(validation.validateField('nestedCheck').valid).toBe(true);

    const revBeforeItemRemove = validation.getValidationStatusRevision();
    engine.removeItem('items', 0);
    expect(validation.getValidationStatusRevision()).toBeGreaterThan(revBeforeItemRemove);
    expect(validation.validateField('check').valid).toBe(false);
    expect(validation.validateField('directCheck').valid).toBe(false);

    const revBeforeGroupRemove = validation.getValidationStatusRevision();
    engine.removeItem('groups', 0);
    expect(validation.getValidationStatusRevision()).toBeGreaterThan(revBeforeGroupRemove);
    expect(validation.validateField('nestedCheck').valid).toBe(false);
    engine.destroy();
  });

  it('refreshes an empty partial wildcard when a patched parent rule inherits Decimal', () => {
    const engine = new WtEngine();
    engine.compile({
      exact: { precision, value: '0' },
      groups: {
        collection: {
          itemSchema: {
            rate: { value: 0 },
            items: { collection: { itemSchema: { line: { rule: '$parent.rate * 2' } } } },
          },
        },
      },
      first: { rule: 'SUM(groups[0].items[*].line) + 0.1 + 0.2' },
      second: { rule: 'SUM(groups[1].items[*].line) + 0.1 + 0.2' },
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[1].items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].rate',
      payload: { rule: 'exact * 2' },
    });
    expect(engine.exportState().values).toMatchObject({ first: '0.3', second: 0.1 + 0.2 });
  });

  it('follows nested template scopes, parent and root dependencies and Standard opt-outs', () => {
    const engine = new WtEngine();
    engine.compile({
      rate: { value: '0', precision },
      groups: {
        collection: {
          itemSchema: {
            base: { value: '0', precision },
            children: {
              collection: {
                itemSchema: {
                  local: { rule: '$parent.base * 2' },
                  entries: { collection: { itemSchema: { cost: { rule: '$parent2.base * 2' } } } },
                  fromRoot: { rule: 'rate + 1' },
                  optOut: { rule: 'local', precision: PrecisionMode.Standard },
                },
              },
            },
            subtotal: { rule: 'SUM(children[*].local)' },
          },
        },
      },
      all: { rule: 'SUM(groups[*].subtotal) + 0.1 + 0.2' },
      rootTotal: { rule: 'SUM(groups[*].children[*].fromRoot)' },
      nestedTotal: { rule: 'SUM(groups[*].children[*].entries[*].cost) + 0.1 + 0.2' },
      standard: { rule: 'SUM(groups[*].children[*].optOut)' },
      first: { rule: 'SUM(groups[0].children[*].local) + 0.1 + 0.2' },
    });
    expect(engine.exportState().values).toMatchObject({
      all: '0.3',
      rootTotal: '0',
      standard: 0,
      first: '0.3',
      nestedTotal: '0.3',
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[1].children');
    expect(engine.exportState().values.first).toBe('0.3');
  });

  it('distinguishes invalid syntax and oversized coefficients while allowing leading zeros', () => {
    const limits = { maxInputDigits: 2, maxScale: 1 };
    expect(() => canonicalDecimal('not-a-valid-decimal-string-at-all-exceeding-limit', limits)).toThrow(
      expect.objectContaining({ code: ErrorCode.EvalTypeMismatch }),
    );
    expect(() => canonicalDecimal('9'.repeat(500), limits)).toThrow(
      expect.objectContaining({ code: ErrorCode.EvalNumericOverflow }),
    );
    expect(canonicalDecimal('000000000000001', limits)).toBe('1');
  });

  it('upgrades the complete 0.1.0 invoice with sparse nested keys and canonical amounts', async () => {
    const { legacy, schema, expectedValues, expectedV2 } = JSON.parse(
      readFileSync(resolve(__dirname, '../../../apps/shared/legacy-invoice-state.fixture.json'), 'utf8'),
    ) as {
      legacy: ExportedEngineState;
      schema: AuthoringSchema;
      expectedValues: ExportedEngineState['values'];
      expectedV2: Pick<Extract<ExportedEngineState, { version: 2 }>, 'version' | 'order' | 'presentContainers'>;
    };
    const options = { defaultPrecision: precision };
    const { coreSchema, schemaVersion } = new SchemaTransform().transform(schema);
    const { state } = applyMigrations(legacy, coreSchema, schemaVersion, [
      {
        from: '2.0',
        to: schemaVersion,
        migrate: (saved, target) => migrateLegacyDecimalState(saved, target, options),
      },
    ]);
    const engine = new WtEngine(options);
    const validation = new WtValidation(engine);
    engine.compile(schema);
    engine.importState(state);
    expect(engine.exportState()).toEqual({
      ...legacy,
      ...expectedV2,
      schemaVersion,
      values: expectedValues,
    });
    expect(engine.exportState().values.total).toBe('1878.85');
    expect((await validation.getValidationSummary()).ready).toBe(true);
    expect(legacy.values['items[0].unitPrice']).toBe(125.55);
    engine.destroy();
  });

  it('ignores legacy values omitted from the nearest nested template', () => {
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  amount: { precision },
                  extras: { collection: { itemSchema: { amount: { precision } } } },
                },
              },
            },
          },
        },
      },
      'groups[7].items': { collection: { itemSchema: { kept: { precision } } } },
    };
    const legacy = {
      version: 1 as const,
      errors: {},
      values: {
        'groups[7].items[2].amount': 'retired',
        'groups[7].items[2].extras[4].amount': 'retired',
        'groups[7].items[2].kept': 12.5,
        'groups[8].items[0].amount': 2.5,
      },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(migrated.values).toEqual({
      ...legacy.values,
      'groups[7].items[2].kept': '12.5',
      'groups[8].items[0].amount': '2.5',
    });
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.exportState().values).toEqual({
      'groups[7].items[2].kept': '12.5',
      'groups[8].items[0].amount': '2.5',
    });
  });

  it('skips a concrete nested Decimal template with no remaining parent collection', () => {
    const schema = {
      groups: { collection: { itemSchema: { name: {} } } },
      'groups[0].removed[1].fees': { collection: { itemSchema: { amount: { precision } } } },
      'groups[0].removed[1].empty': { collection: { itemSchema: {} } },
    };
    const legacy = {
      version: 1 as const,
      values: { 'groups[0].removed[1].fees[0].amount': 'retired' },
      rowKeys: { 'groups[0].removed[1].empty': [{ index: 0, key: 'removed-key' }] },
      errors: {},
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    expect(migrated).toEqual(legacy);
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrated);
    expect(engine.getCollectionRows('groups[0].removed[1].fees')).toEqual([]);
    expect(engine.getCollectionRows('groups[0].removed[1].empty')).toEqual([]);
    expect(engine.exportState().values).toEqual({});
  });

  it('migrates explicitly declared indexed inputs even without a collection template', () => {
    const schema = { 'items[1].price': { precision } };
    const legacy = {
      version: 1 as const,
      values: { 'items[1].price': 7.25 },
      errors: {},
      rowKeys: {},
    };
    const engine = new WtEngine();
    engine.compile(schema);
    engine.importState(migrateLegacyDecimalState(legacy, schema));
    expect(engine.exportState().values).toEqual({ 'items[1].price': '7.25' });
    expect(engine.getCollectionRows('items')).toEqual([]);
    engine.destroy();
  });

  it('keeps terminating quotients exact beyond the configured division scale', () => {
    const engine = new WtEngine({ decimal: { divisionScale: 2 } });
    engine.compile({
      added: { precision, rule: '1.2345 + 3 / 3' },
      multiplied: { precision, rule: '0.0025 * (1 / 2)' },
      converted: { precision, rule: '1e-36 + 3 / 3' },
      smallAverage: { precision, rule: 'AVG(1e-36, 1e-36)' },
      repeating: { precision, rule: '1 / 3' },
      cancelled: { precision, rule: '(1 / 3) * (3 / 2)' },
    });
    expect(engine.getBlackboard().get('added')).toMatchObject({ value: '2.2345' });
    expect(engine.getBlackboard().get('multiplied')).toMatchObject({ value: '0.00125' });
    expect(engine.getBlackboard().get('converted')).toMatchObject({
      value: '1.' + '0'.repeat(35) + '1',
    });
    expect(engine.getBlackboard().get('smallAverage')).toMatchObject({
      value: '0.' + '0'.repeat(35) + '1',
    });
    expect(engine.getBlackboard().get('repeating')).toMatchObject({ value: '0.33' });
    expect(engine.getBlackboard().get('cancelled')).toMatchObject({ value: '0.5' });
  });

  it('gives integer-returning builtins the intermediate result bound', () => {
    const engine = new WtEngine({ decimal: { maxInputDigits: 4 } });
    engine.compile({ difference: { precision, rule: "DATE_DIFF('2026-01-01', '1990-01-01')" } });
    expect(engine.getBlackboard().get('difference')).toMatchObject({ value: '13149' });

    const bounded = new WtEngine({ decimal: { maxInputDigits: 2, maxIntermediateDigits: 2 } });
    bounded.compile({
      text: { value: 'x'.repeat(100) },
      values: { value: Array.from({ length: 100 }, () => 1) },
      length: { precision, rule: 'LEN(text)' },
      count: { precision, rule: 'COUNT(values)' },
      selected: { precision, rule: 'COUNT_IF(values, true)' },
      dependent: { precision, rule: 'length + 1' },
    });
    for (const path of ['length', 'count', 'selected', 'dependent']) {
      expect(bounded.getBlackboard().get(path)).toMatchObject({
        error: { code: ErrorCode.EvalNumericOverflow },
      });
    }
  });
});
