import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  canonicalDecimal,
  CommandType,
  EngineLimit,
  ErrorCode,
  FunctionName,
  lintSchema,
  SchemaLintCode,
  HiddenValueBehavior,
  migrateLegacyDecimalState,
  normalizeNumericText,
  parseNumericDraft,
  PrecisionMode,
  WtEngine,
  FunctionRegistry,
  ArityKind,
  WtValidation,
  roundFixed,
  EngineHistory,
} from '../src';
import { roundDefinition } from '../src/core/builtins';

const precision = PrecisionMode.Decimal;

describe('exact decimal engine', () => {
  it('accepts typed Decimal configuration instances and still validates their values', () => {
    class Config {
      constructor(readonly maxScale: number) {}
    }
    expect(canonicalDecimal('1.20', new Config(2))).toBe('1.2');
    expect(lintSchema({}, { decimal: new Config(2) }).ok).toBe(true);
    expect(() => canonicalDecimal('1', new Config(-1))).toThrow(RangeError);
    expect(() => canonicalDecimal('1', new Map() as never)).toThrow(TypeError);
  });

  it('checks terminating AVG output against the digit budget after explicit rounding', () => {
    const engine = new WtEngine({
      decimal: { maxInputDigits: 4, maxIntermediateDigits: 4, maxScale: 2, divisionScale: 2 },
    });
    engine.compile({
      tooLarge: { precision, rule: 'AVG(1000, 1, 0, 0)' },
      rounded: { precision, rule: 'ROUND(AVG(1000, 1, 0, 0), 1)' },
    });
    const board = engine.getBlackboard();
    expect(board.get('tooLarge')).toMatchObject({ error: { code: ErrorCode.EvalNumericOverflow } });
    expect(board.get('rounded')).toMatchObject({ value: '250.3' });
  });

  it('retains bounded AVG headroom until rounding with zero fractional scale', () => {
    const engine = new WtEngine({
      decimal: { maxInputDigits: 4, maxIntermediateDigits: 4, maxScale: 0 },
    });
    engine.compile({
      halfUp: { precision, rule: "ROUND(AVG(9999, 9998), 0, 'half-up')" },
      halfEven: { precision, rule: "ROUND(AVG(9999, 9998), 0, 'half-even')" },
      mixedSign: { precision, rule: 'AVG(9999, -9998)' },
    });
    expect(engine.getBlackboard().get('halfUp')).toMatchObject({ value: '9999' });
    expect(engine.getBlackboard().get('halfEven')).toMatchObject({ value: '9998' });
    expect(engine.getBlackboard().get('mixedSign')).toMatchObject({ value: '1' });
  });

  it('keeps AVG headroom through materialization, ROUND, and SQRT at positive scales', () => {
    const engine = new WtEngine({
      decimal: { maxInputDigits: 4, maxIntermediateDigits: 4, maxScale: 1, divisionScale: 1 },
    });
    engine.compile({
      rows: { collection: { itemSchema: { amount: { precision } } } },
      average: { rule: 'AVG(rows[*].amount)' },
      rounded: { rule: 'ROUND(AVG(rows[*].amount), 1)' },
      squareRoot: { rule: 'SQRT(AVG(rows[*].amount))' },
      rootRounded: { rule: 'ROUND(SQRT(AVG(rows[*].amount)), 1)' },
    });
    engine.batch((dispatch) => {
      for (let index = 0; index < 101; index += 1) {
        dispatch({
          type: CommandType.AppendItem,
          path: 'rows',
          payload: { amount: index === 100 ? '999.7' : '999.9' },
        });
      }
    });
    const board = engine.getBlackboard();
    expect(board.get('average')).toMatchObject({ value: '999.9' });
    expect(board.get('rounded')).toMatchObject({ value: '999.9' });
    expect(board.get('squareRoot')).toMatchObject({ value: '31.6' });
    expect(board.get('rootRounded')).toMatchObject({ value: '31.6' });
  });

  it('preserves numeric-looking text in computed scalar and array validation candidates', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      xs: { value: ['123'] },
      label: { precision, rule: 'IF(true,"123","0")', validations: [{ rule: 'value == "123"', message: 'label' }] },
      longer: { precision, rule: 'IF(true,xs,xs)', validations: [{ rule: 'value[1] == "456"', message: 'longer' }] },
      labels: { precision, rule: 'IF(true,xs,xs)', validations: [{ rule: 'value[0] == "123"', message: 'labels' }] },
    });
    expect(validation.validateFieldValue('label', '123').valid).toBe(true);
    expect(validation.validateFieldValue('longer', ['123', '456']).valid).toBe(true);
    expect(validation.validateFieldValue('labels', ['123']).valid).toBe(true);
    expect(validation.validateFieldValue('labels', ['124']).valid).toBe(false);
  });

  it('keeps computed text overrides as text when the stored result is null', () => {
    const engine = new WtEngine({ defaultPrecision: precision });
    const validation = new WtValidation(engine);
    engine.compile({
      total: { precision, value: '50' },
      badge: {
        rule: "IF(total > 100, 'VIP', null)",
        validations: [{ rule: "LEN(value) == 3 && value == 'VIP'", message: 'Invalid badge' }],
      },
    });
    expect(engine.getBlackboard().get('badge')).toMatchObject({ value: null });
    expect(validation.validateFieldValue('badge', 'VIP').valid).toBe(true);
    expect(validation.validateFieldValue('badge', 'OTHER').valid).toBe(false);
  });

  it('types validation overrides when the stored decimal result is absent, errored or an array', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const validations = [{ rule: 'value < 20', message: 'Outside bounds' }];
    engine.compile({
      input: { precision, value: '1' },
      nullable: { precision, rule: 'IF(true, null, input)', validations },
      errored: { rule: 'input / 0', validations },
      rows: { collection: { itemSchema: { amount: { precision } } } },
      array: {
        rule: 'rows[*].amount',
        validations: [{ rule: 'SUM(value) < 20', message: 'Outside bounds' }],
      },
    });
    engine.appendItem('rows', { amount: '4' });
    expect(validation.validateFieldValue('nullable', '10').valid).toBe(true);
    expect(validation.validateFieldValue('errored', '10').valid).toBe(true);
    expect(validation.validateFieldValue('array', ['10']).valid).toBe(true);
  });

  it('does not fuse a custom SQRT registered by the caller', () => {
    const registry = new FunctionRegistry();
    registry.register(roundDefinition);
    registry.registerFunction(FunctionName.Sqrt, { kind: ArityKind.Exact, count: 1 }, () => 7);
    const engine = new WtEngine({ registry });
    engine.compile({ result: { precision, rule: 'ROUND(SQRT(4), 0)' } });
    expect(engine.getBlackboard().get('result')).toMatchObject({ value: '7' });
  });

  it('preserves computed decimal types when a recompile fails and clears tags when a rule is removed', () => {
    const engine = new WtEngine();
    const schema = {
      input: { precision, value: '2' },
      delta: { precision, value: '4' },
      subtotal: { rule: 'input + 1' },
      total: { rule: 'subtotal + delta' },
    };
    engine.compile(schema);
    expect(() => engine.compile({ cycle: { rule: 'cycle + 1' } })).toThrow();
    engine.dispatch({ type: CommandType.SetValue, path: 'delta', payload: '5' });
    expect(engine.getBlackboard().get('total')).toMatchObject({ value: '8' });

    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'subtotal',
      payload: { rule: undefined, precision: PrecisionMode.Standard },
    });
    const fresh = new WtEngine();
    fresh.compile({ ...schema, subtotal: { value: '3', precision: PrecisionMode.Standard } });
    fresh.importState(engine.exportState());
    expect(engine.getBlackboard().get('total')).toEqual(fresh.getBlackboard().get('total'));
    expect(engine.getBlackboard().get('total')).toMatchObject({
      error: { code: ErrorCode.EvalTypeMismatch },
    });
  });

  it('rounds square roots once, preserves operand errors, and accepts negative scales', () => {
    const engine = new WtEngine({ decimal: { maxScale: 3, divisionScale: 2 } });
    engine.compile({
      empty: { value: null, precision },
      order: { rule: "ROUND(empty / 3, 2, 'bad')" },
      root: { rule: 'ROUND(SQRT(1.552), 1)', precision },
      impact: { rule: 'ROUND(SQRT(22500), -2)', precision },
      negativeScale: { rule: 'ROUND(1234, -3)', precision },
      invalidScale: { rule: 'ROUND(1234, 4)', precision },
    });
    const board = engine.getBlackboard();
    expect(board.get('order')).toMatchObject({ error: { code: ErrorCode.EvalNullOperand } });
    expect(board.get('root')).toMatchObject({ value: '1.2' });
    expect(board.get('impact')).toMatchObject({ value: '200' });
    expect(board.get('negativeScale')).toMatchObject({ value: '1000' });
    expect(board.get('invalidScale')).toMatchObject({
      error: { code: ErrorCode.EvalInvalidArgument },
    });

    const wider = new WtEngine();
    wider.compile({ power: { rule: 'POWER(0.1, -40)', precision } });
    expect(wider.getBlackboard().get('power')).toMatchObject({ value: '1' + '0'.repeat(40) });
  });

  it('keeps positive fractional powers exact until rounding or cancellation', () => {
    const engine = new WtEngine({ defaultPrecision: precision });
    const exponent = EngineLimit.MaxDecimalScale + 1;
    const power = FunctionName.Power;
    const round = FunctionName.Round;
    engine.compile({
      half: { rule: `${round}(${power}(0.5, ${exponent}), 2)` },
      tenth: { rule: `${round}(${power}(0.1, ${exponent}), 2)` },
      reciprocal: { rule: `${round}(${power}(2, -${exponent}), 2)` },
      cancelled: { rule: `${power}(0.1, ${exponent}) * ${power}(10, ${exponent})` },
    });
    const board = engine.getBlackboard();
    for (const path of ['half', 'tenth', 'reciprocal']) {
      expect(board.get(path)).toMatchObject({ value: '0' });
    }
    expect(board.get('cancelled')).toMatchObject({ value: '1' });
  });

  it('bounds the reduced power numerator and denominator while preserving signs', () => {
    const engine = new WtEngine({
      defaultPrecision: precision,
      decimal: { maxInputDigits: 2, maxIntermediateDigits: 2, maxScale: 2, divisionScale: 0 },
    });
    const power = FunctionName.Power;
    const round = FunctionName.Round;
    engine.compile({
      negative: { rule: `${round}(${power}(-0.5, 3), 2)` },
      reduced: { rule: `${power}(0.5, 9) * 8 * 8 * 8` },
      atLimit: { rule: `${round}(${power}(0.1, 5), 2)` },
      denominator: { rule: `${round}(${power}(0.1, 6), 2)` },
      numerator: { rule: `${power}(9.9, 4) / ${power}(9.9, 4)` },
    });
    const board = engine.getBlackboard();
    expect(board.get('negative')).toMatchObject({ value: '-0.13' });
    expect(board.get('reduced')).toMatchObject({ value: '1' });
    expect(board.get('atLimit')).toMatchObject({ value: '0' });
    for (const path of ['denominator', 'numerator']) {
      expect(board.get(path)).toMatchObject({ error: { code: ErrorCode.EvalNumericOverflow } });
    }
  });

  it('applies input limits to validation overrides and keeps the type of computed decimal values', () => {
    const engine = new WtEngine({ decimal: { maxInputDigits: 6 } });
    const validation = new WtValidation(engine);
    const validations = [{ rule: 'value < 20', message: 'Too many' }];
    engine.compile({
      input: { precision, value: '1', validations },
      computed: { rule: 'input + 1', validations },
    });
    expect(validation.validateFieldValue('input', 10).valid).toBe(false);
    expect(validation.validateFieldValue('input', '1234567').valid).toBe(false);
    expect(validation.validateFieldValue('input', '10.00').valid).toBe(true);
    expect(validation.validateFieldValue('computed', '10').valid).toBe(true);
    expect(roundFixed('0.' + '0'.repeat(999) + '1', 2)).toBe('0.00');
  });

  it('retains literals, aggregates and products through comparisons', () => {
    const engine = new WtEngine({ decimal: { divisionScale: 2 } });
    engine.compile({
      estate: { precision, value: '900000000' },
      requested: { precision, value: '400000000' },
      consentRequired: { rule: 'requested * 3 > estate' },
      mean: { precision, rule: `${FunctionName.Avg}(600000000, 600000000)` },
      distinct: { precision, rule: '100000000000000000001 != 100000000000000000000' },
      recovered: { precision, rule: '1e30 + 1e-18 - 1e30' },
      remainder: { precision, rule: `${FunctionName.Mod}(0.3, 0.1)` },
      directlyRounded: { precision, rule: `${FunctionName.Round}(1249 / 1000, 1)` },
      text: { value: '100' },
      badOperand: { precision, rule: 'text + 2' },
      goodOperand: { precision, rule: `${FunctionName.Decimal}(text) + 2` },
      escapedToText: { precision, rule: `${FunctionName.Text}(requested)` },
      concatenated: { rule: `${FunctionName.Concat}(escapedToText, ' units')` },
      oversizedPower: { precision, rule: `${FunctionName.Power}(9, 999999)` },
      oversizedLiteral: { precision, rule: '1e50000 + 1e-50000' },
    });
    const board = engine.getBlackboard();
    expect(board.get('consentRequired')).toMatchObject({ value: true });
    expect(board.get('mean')).toMatchObject({ value: '600000000' });
    expect(board.get('distinct')).toMatchObject({ value: true });
    expect(board.get('recovered')).toMatchObject({ value: '0.000000000000000001' });
    expect(board.get('remainder')).toMatchObject({ value: '0' });
    expect(board.get('directlyRounded')).toMatchObject({ value: '1.2' });
    expect(board.get('badOperand')).toMatchObject({ error: { code: ErrorCode.EvalTypeMismatch } });
    expect(board.get('goodOperand')).toMatchObject({ value: '102' });
    expect(board.get('concatenated')).toMatchObject({ value: '400000000 units' });
    expect(board.get('oversizedPower')).toMatchObject({
      error: { code: ErrorCode.EvalNumericOverflow },
    });
    expect(board.get('oversizedLiteral')).toMatchObject({
      error: { code: ErrorCode.EvalNumericOverflow },
    });
  });

  it('reports use of the default division scale in explicitly decimal rules', () => {
    const lint = lintSchema({
      unrounded: { precision, rule: '1 / 3' },
      rounded: { precision, rule: `${FunctionName.Round}(1 / 3, 2)` },
      mean: { precision, rule: `${FunctionName.Avg}(1, 3)` },
      standard: { precision: PrecisionMode.Standard, rule: '1 / 3' },
    });
    expect(
      lint.issues.filter((issue) => issue.code === SchemaLintCode.UnroundedDecimalDivision).map((issue) => issue.path),
    ).toEqual(['unrounded', 'mean']);
  });

  it('rounds exact quotients only at explicit rounding or the output boundary', () => {
    const engine = new WtEngine({ decimal: { divisionScale: 2 } });
    engine.compile({
      floor: { precision, rule: `${FunctionName.Floor}(999 / 1000)` },
      ceil: { precision, rule: `${FunctionName.Ceil}(1 / 1000)` },
      mean: { precision, rule: `${FunctionName.Round}(${FunctionName.Avg}(1.24, 1.25), 1)` },
      nested: {
        precision,
        rule: `${FunctionName.Round}(${FunctionName.If}(true, 1249 / 1000, 0) + 0, 1)`,
      },
      comparison: { precision, rule: '999 / 1000 < 1' },
      total: { precision, rule: '(1 / 3) + (1 / 3) + (1 / 3)' },
    });
    const board = engine.getBlackboard();
    expect(board.get('floor')).toMatchObject({ value: '0' });
    expect(board.get('ceil')).toMatchObject({ value: '1' });
    expect(board.get('mean')).toMatchObject({ value: '1.2' });
    expect(board.get('nested')).toMatchObject({ value: '1.2' });
    expect(board.get('comparison')).toMatchObject({ value: true });
    expect(board.get('total')).toMatchObject({ value: '1' });
  });

  it('averages and cancels large terms without depending on row order', () => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: '9'.repeat(64), precision },
      square: { rule: 'input * input' },
      average: { rule: `${FunctionName.Avg}(square, square)` },
      forward: { rule: `${FunctionName.Sum}(square, square, -square)` },
      reversed: { rule: `${FunctionName.Sum}(square, -square, square)` },
      tooLarge: { rule: `${FunctionName.Sum}(square, square)` },
      items: { collection: { itemSchema: { amount: { precision } } } },
      filtered: { rule: `${FunctionName.SumIf}(items[*].amount, $item != 0)` },
    });
    const board = engine.getBlackboard();
    const exact = (BigInt('9'.repeat(64)) ** 2n).toString();
    for (const path of ['average', 'forward', 'reversed']) {
      expect(board.get(path)).toMatchObject({ value: exact });
    }
    expect(board.get('tooLarge')).toMatchObject({ error: { code: ErrorCode.EvalNumericOverflow } });

    engine.batch((dispatch) => {
      for (const amount of [exact, exact, '-' + exact]) {
        // Declare large terms as computed row amounts, since writable decimals have a smaller input limit.
        dispatch({ type: CommandType.AppendItem, path: 'items', payload: { amount: '1' } });
        const index = engine.getCollectionRows('items').length - 1;
        dispatch({
          type: CommandType.PatchMetadata,
          path: `items[${index}].amount`,
          payload: { rule: amount.startsWith('-') ? '-square' : 'square' },
        });
      }
    });
    expect(board.get('filtered')).toMatchObject({ value: exact });
  });

  it('keeps unary arithmetic and membership in the exact type domain', () => {
    const engine = new WtEngine();
    engine.compile({
      qty: { value: 2, precision: PrecisionMode.Standard },
      balance: { value: '2', precision },
      unary: { rule: '-qty', precision },
      binary: { rule: '0 - qty', precision },
      items: { collection: { itemSchema: { amount: { precision } } } },
      hasDecimal: { rule: `${FunctionName.Contains}(items[*].amount, balance)` },
      hasText: { rule: `${FunctionName.Contains}(items[*].amount, '2')` },
      count: { rule: `${FunctionName.Count}(items[*].amount)`, precision },
    });
    engine.appendItem('items', { amount: '2.00' });
    const board = engine.getBlackboard();
    expect(board.get('unary')).toMatchObject({ value: '-2' });
    expect(board.get('binary')).toMatchObject({ value: '-2' });
    expect(board.get('hasDecimal')).toMatchObject({ value: true });
    expect(board.get('hasText')).toMatchObject({ value: false });
    expect(board.get('count')).toMatchObject({ value: '1' });
  });

  it('compares an exact threshold and preserves equivalent split valuations', () => {
    const engine = new WtEngine();
    engine.compile({
      balance: { precision, value: '85' },
      price: { precision, value: '1.001' },
      threshold: { rule: 'price * 85' },
      eligible: { rule: 'balance >= threshold' },
      rows: { collection: { itemSchema: { amount: { precision } } } },
      valuation: { rule: `${FunctionName.Sum}(rows[*].amount)` },
    });
    engine.batch((dispatch) => {
      for (let i = 0; i < 20; i++) {
        dispatch({ type: CommandType.AppendItem, path: 'rows', payload: { amount: '0.49' } });
      }
    });
    expect(engine.getBlackboard().get('threshold')).toMatchObject({ value: '85.085' });
    expect(engine.getBlackboard().get('eligible')).toMatchObject({ value: false });
    expect(engine.getBlackboard().get('valuation')).toMatchObject({ value: '9.8' });
  });

  it.each([0, 2, 3])('uses portable estate formulas above the legacy ceiling at scale %d', (scale) => {
    const engine = new WtEngine();
    engine.compile({
      assets: { collection: { itemSchema: { amount: { precision } } } },
      digits: { value: scale, precision: PrecisionMode.Standard },
      debt: { value: '0.12', precision },
      requested: { value: '8000000000000.01', precision },
      gross: { rule: `${FunctionName.Sum}(assets[*].amount)` },
      net: { rule: `${FunctionName.Round}(gross - debt, digits)` },
      consentRequired: { rule: 'net > 0 && requested * 3 > net' },
    });
    for (let i = 0; i < 3; i++) engine.appendItem('assets', { amount: '8000000000000' });
    expect(engine.getBlackboard().get('gross')).toMatchObject({ value: '24000000000000' });
    expect(engine.getBlackboard().get('net')).toMatchObject({
      value: scale === 0 ? '24000000000000' : '23999999999999.88',
    });
    expect(engine.getBlackboard().get('consentRequired')).toMatchObject({ value: true });
  });

  it('normalizes writes before history comparison and rejects invalid batches atomically', () => {
    const engine = new WtEngine();
    engine.compile({ cash: { precision, value: '100.00' }, note: { value: 'original' } });
    const history = new EngineHistory(engine);
    const before = engine.exportState();
    const noOp = engine.dispatch({ type: CommandType.SetValue, path: 'cash', payload: '100.000' });
    expect(noOp.changes).toEqual({});
    expect(history.canUndo()).toBe(false);
    expect(() =>
      engine.execute([
        { type: CommandType.SetValue, path: 'note', payload: 'edited' },
        { type: CommandType.SetValue, path: 'cash', payload: 10 },
      ]),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(engine.exportState()).toEqual(before);
    const oversized = '1'.repeat(10_000);
    expect(() => engine.dispatch({ type: CommandType.SetValue, path: 'cash', payload: oversized })).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
  });

  it('rejects malformed defaults in empty collection templates without replacing the active schema', () => {
    const engine = new WtEngine();
    engine.compile({ amount: { precision, value: '5' } });
    expect(() =>
      engine.compile({
        rows: { collection: { itemSchema: { amount: { precision, value: 5 } } } },
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }));
    expect(engine.getBlackboard().get('amount')).toMatchObject({ value: '5' });
  });

  it('round trips canonical values when the configured scale exceeds the coefficient digit limit', () => {
    const options = { decimal: { maxInputDigits: 16, maxIntermediateDigits: 32, maxScale: 80 } };
    const schema = { input: { precision, value: '1e-80' }, equal: { rule: 'input == 1e-80' } };
    const engine = new WtEngine(options);
    engine.compile(schema);
    expect(engine.getBlackboard().get('equal')).toMatchObject({ value: true });

    const restored = new WtEngine(options);
    restored.compile(schema);
    restored.importState(JSON.parse(JSON.stringify(engine.exportState())));
    expect(restored.getBlackboard().get('equal')).toMatchObject({ value: true });
    expect(restored.exportState().values).toEqual(engine.exportState().values);
  });

  it('migrates sparse legacy rows and retains hidden decimal input values', () => {
    const engine = new WtEngine();
    const schema = {
      rows: {
        collection: {
          itemSchema: {
            amount: { precision, visibility: { rule: 'false', onHide: HiddenValueBehavior.Omit } },
            label: { value: '' },
          },
        },
      },
    };
    engine.compile(schema, { schemaVersion: '3' });
    const legacy = {
      version: 1 as const,
      schemaVersion: '2',
      values: { 'rows[7].amount': 12.34, 'rows[7].label': '1.20' },
      errors: {},
      rowKeys: { rows: [{ index: 7, key: 'stable-row' }] },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    engine.importState({ ...migrated, schemaVersion: '3' });
    expect(engine.getCollectionRows('rows')).toEqual(legacy.rowKeys.rows);
    expect(engine.exportState().values).toEqual({
      'rows[7].amount': '12.34',
      'rows[7].label': '1.20',
    });
    expect(legacy.values['rows[7].amount']).toBe(12.34);
  });

  it('restores legacy values using the nearest concrete collection template', () => {
    const engine = new WtEngine();
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            items: { collection: { itemSchema: { amount: { value: 0 } } } },
          },
        },
      },
      'groups[7].items': {
        collection: { itemSchema: { amount: { precision, value: '0' } } },
      },
    };
    engine.compile(schema, { schemaVersion: '3' });
    const exactPath = 'groups[7].items[2].amount';
    const standardPath = 'groups[2].items[4].amount';
    const legacy = {
      version: 1 as const,
      schemaVersion: '2',
      values: { [exactPath]: 12.34, [standardPath]: 4.25 },
      errors: {},
      rowKeys: {
        groups: [
          { index: 2, key: 'standard-group' },
          { index: 7, key: 'decimal-group' },
        ],
        'groups[7].items': [{ index: 2, key: 'decimal-item' }],
        'groups[2].items': [{ index: 4, key: 'standard-item' }],
      },
    };
    const migrated = migrateLegacyDecimalState(legacy, schema);
    engine.importState({ ...migrated, schemaVersion: '3' });
    expect(engine.exportState().values).toEqual({ [exactPath]: '12.34', [standardPath]: 4.25 });
    expect(engine.exportState().rowKeys).toEqual(legacy.rowKeys);
  });

  it('agrees with integer minor-unit arithmetic across row permutations', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: '0', precision },
      b: { value: '0', precision },
      sum: { rule: 'a + b' },
    });
    const asDecimal = (value: bigint) => canonicalDecimal(`${value}e-3`);
    fc.assert(
      fc.property(
        fc.bigInt({ min: -(10n ** 45n), max: 10n ** 45n }),
        fc.bigInt({ min: -(10n ** 45n), max: 10n ** 45n }),
        (a, b) => {
          for (const [left, right] of [
            [a, b],
            [b, a],
          ] as const) {
            engine.execute([
              { type: CommandType.SetValue, path: 'a', payload: asDecimal(left) },
              { type: CommandType.SetValue, path: 'b', payload: asDecimal(right) },
            ]);
            expect(engine.getBlackboard().get('sum')).toMatchObject({ value: asDecimal(a + b) });
          }
        },
      ),
      { numRuns: 1000 },
    );
  });

  it('classifies numeric drafts after normalizing and trimming surrounding whitespace', () => {
    expect(parseNumericDraft('   ')).toEqual({ kind: 'empty', value: null });
    expect(parseNumericDraft(' 42 ')).toEqual({ kind: 'value', value: 42 });
    expect(parseNumericDraft(' - ')).toEqual({ kind: 'incomplete' });
    expect(
      parseNumericDraft(' ۱۲,۵۰ ', {
        exact: true,
        normalize: (text) => normalizeNumericText(text, ','),
      }),
    ).toEqual({ kind: 'value', value: '12.5' });
  });

  it('distinguishes empty, incomplete, invalid integer and localized decimal drafts', () => {
    expect(parseNumericDraft('', { exact: true })).toEqual({ kind: 'empty', value: null });
    expect(parseNumericDraft('-', { exact: true })).toEqual({ kind: 'incomplete' });
    expect(parseNumericDraft('39.9', { integer: true })).toEqual({ kind: 'invalid' });
    expect(parseNumericDraft('1e50000', { exact: true })).toEqual({ kind: 'invalid' });
    expect(
      parseNumericDraft('۱۲,۵۰', {
        exact: true,
        normalize: (raw) => normalizeNumericText(raw, ','),
      }),
    ).toEqual({ kind: 'value', value: '12.5' });
  });
});
