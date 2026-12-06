import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import {
  canonicalDecimal,
  CommandType,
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
  EngineHistory,
} from '../src';

const precision = PrecisionMode.Decimal;

describe('exact decimal engine', () => {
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
      lint.issues
        .filter((issue) => issue.code === SchemaLintCode.UnroundedDecimalDivision)
        .map((issue) => issue.path),
    ).toEqual(['unrounded', 'mean']);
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

  it.each([0, 2, 3])(
    'uses portable estate formulas above the legacy ceiling at scale %d',
    (scale) => {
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
    },
  );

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
    expect(() =>
      engine.dispatch({ type: CommandType.SetValue, path: 'cash', payload: oversized }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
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
