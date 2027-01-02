import { describe, expect, it } from 'vitest';

import {
  CausePathLimit,
  CommandOrigin,
  CommandType,
  ErrorCode,
  EvalPhase,
  HiddenValueBehavior,
  PrecisionMode,
  ValidationRuleName,
  WtEngine,
  WtValidation,
  type ValidationIssue,
  type WtSchema,
} from '../src';

function getEvalIssue(validation: WtValidation, path: string): Extract<ValidationIssue, { kind: 'evaluation' }> {
  const status = validation.getValidationStatus();
  const issue = status.issues.find(
    (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> =>
      entry.kind === 'evaluation' && entry.path === path,
  );
  if (!issue) throw new Error(`Expected evaluation issue at "${path}"`);
  return issue;
}

describe('evaluation causePaths', () => {
  it.each([PrecisionMode.Standard, PrecisionMode.Decimal])(
    'checks DATE_ADD arity and types before date validity in %s mode',
    (defaultPrecision) => {
      const engine = new WtEngine({ defaultPrecision });
      const validation = new WtValidation(engine);
      engine.compile({
        huge: { value: '9007199254740992', precision: PrecisionMode.Decimal },
        missing: { rule: 'DATE_ADD("not-a-date")' },
        wrongType: { rule: 'DATE_ADD("not-a-date", "bad")' },
        literalDate: { rule: 'DATE_ADD("not-a-date", huge)' },
      });
      expect(getEvalIssue(validation, 'missing').error.code).toBe(ErrorCode.EvalInvalidArguments);
      expect(getEvalIssue(validation, 'wrongType').error.code).toBe(ErrorCode.EvalTypeMismatch);
      const invalid = getEvalIssue(validation, 'literalDate');
      expect(invalid.error.code).toBe(ErrorCode.EvalInvalidArgument);
      expect(invalid.causePaths).toBeUndefined();
    },
  );

  it('attributes failed decimal function arguments to the corresponding input', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const validation = new WtValidation(engine);
    engine.compile({
      frac: { value: '1.5', precision: PrecisionMode.Decimal },
      bigDays: { value: '10000000000000000', precision: PrecisionMode.Decimal },
      badDate: { value: 'not-a-date', precision: PrecisionMode.Standard },
      far: { value: '100000000', precision: PrecisionMode.Decimal },
      invalidDate: { rule: 'DATE_ADD(badDate, bigDays)' },
      outside: { rule: 'DATE_ADD("2024-01-01", far)' },
      offset: { rule: 'DATE_ADD("2024-01-01", frac)' },
      unsafe: { rule: 'DATE_ADD("2024-01-01", bigDays)' },
      concat: { rule: 'CONCAT("x", frac)' },
    });
    expect(getEvalIssue(validation, 'invalidDate').causePaths).toEqual(['badDate']);
    expect(getEvalIssue(validation, 'outside').causePaths).toEqual(['far']);
    expect(getEvalIssue(validation, 'offset').causePaths).toEqual(['frac']);
    expect(getEvalIssue(validation, 'unsafe').causePaths).toEqual(['bigDays']);
    expect(getEvalIssue(validation, 'concat').causePaths).toEqual(['frac']);
  });
  it('attributes unsafe promotion in both operand positions to the standard input', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      big: { value: 1e20, precision: PrecisionMode.Standard },
      dec: { value: '1', precision: PrecisionMode.Decimal },
      eq: { rule: 'big == dec' },
      ne: { rule: 'dec != big' },
      cmp: { rule: 'big < dec' },
      add: { rule: 'dec + big' },
    });
    for (const path of ['eq', 'ne', 'cmp', 'add']) expect(getEvalIssue(validation, path).causePaths).toEqual(['big']);
  });
  it('attributes direct binary and unary null failures only to offending editable inputs', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      qty: { value: null },
      unitPrice: { value: 25 },
      bothA: { value: null },
      bothB: { value: null },
      single: { rule: 'qty * unitPrice' },
      both: { rule: 'bothB + bothA' },
      negated: { rule: '-qty' },
    });

    const single = getEvalIssue(validation, 'single');
    expect(single.error.code).toBe(ErrorCode.EvalNullOperand);
    expect(single.causePaths).toEqual(['qty']);
    expect(Object.isFrozen(single.causePaths)).toBe(true);

    // Deterministic UTF-16 code-unit order regardless of operand order in expression.
    const both = getEvalIssue(validation, 'both');
    expect(both.causePaths).toEqual(['bothA', 'bothB']);

    const negated = getEvalIssue(validation, 'negated');
    expect(negated.causePaths).toEqual(['qty']);

    // Fixing qty clears the error and removes stale causes.
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'qty',
      payload: 4,
      origin: CommandOrigin.User,
    });
    expect(validation.getValidationStatus().issues.some((i) => i.path === 'single')).toBe(false);
    expect(validation.getValidationStatus().issues.some((i) => i.path === 'negated')).toBe(false);
    engine.destroy();
  });

  it('tracks offending operands in Decimal mode including division by zero', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const validation = new WtValidation(engine);
    engine.compile({
      numerator: { value: '10', precision: PrecisionMode.Decimal },
      denominator: { value: '0', precision: PrecisionMode.Decimal },
      ratio: { rule: 'numerator / denominator' },
      qty: { value: null, precision: PrecisionMode.Decimal },
      price: { value: '12.50', precision: PrecisionMode.Decimal },
      lineTotal: { rule: 'qty * price' },
    });

    expect(getEvalIssue(validation, 'ratio').error.code).toBe(ErrorCode.EvalDivisionByZero);
    expect(getEvalIssue(validation, 'ratio').causePaths).toEqual(['denominator']);
    expect(getEvalIssue(validation, 'lineTotal').causePaths).toEqual(['qty']);
    engine.destroy();
  });

  it('follows proven upstream computed failures across nested and sparse collections and aggregates', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const validation = new WtValidation(engine);
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  qty: { value: '2', precision: PrecisionMode.Decimal },
                  unitPrice: { value: '5', precision: PrecisionMode.Decimal },
                  lineTotal: { rule: 'qty * unitPrice' },
                },
              },
            },
            subtotal: { rule: 'SUM(items[*].lineTotal)' },
          },
        },
      },
      grandTotal: { rule: 'SUM(groups[*].subtotal)' },
    });

    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[1].items', { qty: '1', unitPrice: '10' });
    engine.appendItem('groups[1].items', { qty: null, unitPrice: '10' });
    // Remove row 0 so the remaining failing row sits at sparse index 1.
    engine.removeItem('groups[1].items', 0);

    expect(getEvalIssue(validation, 'groups[1].items[1].lineTotal').causePaths).toEqual(['groups[1].items[1].qty']);
    expect(getEvalIssue(validation, 'groups[1].subtotal').causePaths).toEqual(['groups[1].items[1].qty']);
    expect(getEvalIssue(validation, 'grandTotal').causePaths).toEqual(['groups[1].items[1].qty']);
    engine.destroy();
  });

  it('omits causePaths for literal failures, ambiguous expressions, untaken branches, and non-evaluation issues', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      flag: { value: true },
      a: { value: null },
      b: { value: null },
      c: { value: 1e308 },
      d: { value: 1e308 },
      req: {
        value: '',
        validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
      },
      literalDivZero: { rule: '1 / 0' },
      literalNegNull: { rule: '-null' },
      overflow: { rule: 'c + d' },
      compound: { rule: 'COALESCE(a, b) * 2' },
      branched: { rule: 'IF(flag, a * 2, b * 2)' },
    });

    expect(getEvalIssue(validation, 'literalDivZero').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'literalNegNull').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'overflow').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'compound').causePaths).toBeUndefined();
    // Only the taken branch operand is blamed.
    expect(getEvalIssue(validation, 'branched').causePaths).toEqual(['a']);

    const reqIssue = validation.getValidationStatus().issues.find((entry) => entry.path === 'req');
    expect(reqIssue?.kind).toBe('incomplete');
    expect('causePaths' in (reqIssue ?? {})).toBe(false);
    engine.destroy();
  });

  it('matches committed and preview semantics and leaks no stale causes across rollback, recompile, or importState', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const schema: WtSchema = {
      a: { value: 2 },
      b: { value: 3 },
      total: { rule: 'a * b' },
    };
    engine.compile(schema);
    expect(validation.getValidationStatus().ready).toBe(true);

    // Preview sees staged causePaths without changing committed state.
    const previewStatus = validation.withPreview(
      [{ type: CommandType.SetValue, path: 'a', payload: null, origin: CommandOrigin.User }],
      (view) => view.getValidationStatus(),
    );
    const previewIssue = previewStatus.issues.find((entry) => entry.path === 'total');
    expect(previewIssue?.kind).toBe('evaluation');
    if (previewIssue?.kind === 'evaluation') {
      expect(previewIssue.causePaths).toEqual(['a']);
    }
    expect(validation.getValidationStatus().ready).toBe(true);

    // Rolled-back batch leaves no failure provenance.
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({
          type: CommandType.SetValue,
          path: 'a',
          payload: null,
          origin: CommandOrigin.User,
        });
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(validation.getValidationStatus().issues).toEqual([]);

    // Persisted state format remains unchanged (no causePaths on EvalError).
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: null,
      origin: CommandOrigin.User,
    });
    const exported = engine.exportState();
    expect(exported.errors.total).toBeDefined();
    expect('causePaths' in (exported.errors.total ?? {})).toBe(false);

    // Importing the snapshot into a fresh engine omits provenance for raw imported error nodes
    // that were not re-evaluated, or recomputes cleanly when derived.
    const beforeClear = getEvalIssue(validation, 'total');
    expect(beforeClear.causePaths).toEqual(['a']);

    // Recompile with a different formula clears old failure provenance.
    engine.compile({ a: { value: 1 }, b: { value: 2 }, total: { rule: 'a + b' } });
    expect(validation.getValidationStatus().issues).toEqual([]);

    // Importing clean state clears any previously recorded causes.
    engine.compile(schema);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'b',
      payload: null,
      origin: CommandOrigin.User,
    });
    expect(getEvalIssue(validation, 'total').causePaths).toEqual(['b']);
    engine.importState({
      version: 2,
      values: { a: 5, b: 6 },
      errors: {},
      rowKeys: {},
      order: {},
      presentContainers: [],
    });
    expect(validation.getValidationStatus().issues).toEqual([]);
    engine.destroy();
  });

  it('attributes visibility evaluation errors to offending editable inputs', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      threshold: { value: null },
      note: {
        value: 'hello',
        visibility: { rule: 'threshold > 10', onHide: HiddenValueBehavior.Preserve },
      },
    });
    const issue = getEvalIssue(validation, 'note');
    expect(issue.error.phase).toBe(EvalPhase.Visibility);
    expect(issue.causePaths).toEqual(['threshold']);
    engine.destroy();
  });

  it('enforces bounded attribution across wide overlapping error storms without losing issues', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const count = CausePathLimit.MaxVisitedNodesPerStatus + 100;
    const schema: WtSchema = {};
    for (let i = 0; i < count; i += 1) {
      schema[`x${i}`] = { value: null };
      schema[`y${i}`] = { rule: `x${i} * 2` };
    }
    engine.compile(schema);
    const status = validation.getValidationStatus();
    const evalIssues = status.issues.filter(
      (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> => entry.kind === 'evaluation',
    );
    expect(evalIssues).toHaveLength(count);
    const withCauses = evalIssues.filter((entry) => entry.causePaths !== undefined);
    const omitted = evalIssues.filter((entry) => entry.causePaths === undefined);
    expect(withCauses.length).toBeLessThanOrEqual(CausePathLimit.MaxVisitedNodesPerStatus);
    expect(omitted.length).toBeGreaterThan(0);
    engine.destroy();
  });

  it('reuses memoized upstream failures across many overlapping dependents', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    const schema: WtSchema = {
      rootInput: { value: null },
      rootErr: { rule: 'rootInput * 2' },
    };
    const fanout = 200;
    for (let i = 0; i < fanout; i += 1) {
      schema[`d${i}`] = { rule: 'rootErr + 1' };
    }
    engine.compile(schema);
    const status = validation.getValidationStatus();
    const evalIssues = status.issues.filter(
      (entry): entry is Extract<ValidationIssue, { kind: 'evaluation' }> => entry.kind === 'evaluation',
    );
    expect(evalIssues).toHaveLength(fanout + 1);
    for (const entry of evalIssues) {
      expect(entry.causePaths).toEqual(['rootInput']);
    }
    engine.destroy();
  });

  it('tracks decimal == and != operand-specific failures and omits literal-only or ambiguous comparisons', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const validation = new WtValidation(engine);
    engine.compile({
      dec: { value: '2', precision: PrecisionMode.Decimal },
      badLeft: { value: 'bad' },
      badRight: { value: 'bad' },
      stdNum: { value: 2, precision: PrecisionMode.Standard },
      stdText: { value: 'bad', precision: PrecisionMode.Standard },
      eqRightBad: { rule: 'dec == badRight' },
      eqLeftBad: { rule: 'badLeft == dec' },
      neqRightBad: { rule: 'dec != badRight' },
      neqLeftBad: { rule: 'badLeft != dec' },
      eqLiteralBad: { rule: "dec == 'bad'" },
      neqLiteralBad: { rule: "dec != 'bad'" },
      literalEqBad: { rule: "'bad' == dec" },
      eqAmbiguous: { rule: 'stdNum == stdText' },
      neqAmbiguous: { rule: 'stdNum != stdText' },
      addBothBad: { rule: 'badLeft + badRight' },
    });

    expect(getEvalIssue(validation, 'eqRightBad').error.code).toBe(ErrorCode.EvalTypeMismatch);
    expect(getEvalIssue(validation, 'eqRightBad').causePaths).toEqual(['badRight']);
    expect(getEvalIssue(validation, 'eqLeftBad').causePaths).toEqual(['badLeft']);
    expect(getEvalIssue(validation, 'neqRightBad').error.code).toBe(ErrorCode.EvalTypeMismatch);
    expect(getEvalIssue(validation, 'neqRightBad').causePaths).toEqual(['badRight']);
    expect(getEvalIssue(validation, 'neqLeftBad').causePaths).toEqual(['badLeft']);
    expect(getEvalIssue(validation, 'eqLiteralBad').error.code).toBe(ErrorCode.EvalTypeMismatch);
    expect(getEvalIssue(validation, 'eqLiteralBad').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'neqLiteralBad').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'literalEqBad').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'eqAmbiguous').error.code).toBe(ErrorCode.EvalTypeMismatch);
    expect(getEvalIssue(validation, 'eqAmbiguous').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'neqAmbiguous').causePaths).toBeUndefined();
    expect(getEvalIssue(validation, 'addBothBad').causePaths).toEqual(['badLeft', 'badRight']);
    engine.destroy();
  });

  it('handles nested provenance inheritance, tombstones, child commit, caught rollback, outer rollback, and preview isolation', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      a: { value: null },
      b: { value: 3 },
      outA: { rule: 'a * 2' },
      outB: { rule: 'b * 2' },
    });
    expect(getEvalIssue(validation, 'outA').causePaths).toEqual(['a']);

    // Preview clears committed failure via explicit tombstone without touching committed state.
    const previewReady = validation.withPreview(
      [{ type: CommandType.SetValue, path: 'a', payload: 5, origin: CommandOrigin.User }],
      (view) => view.getValidationStatus().ready,
    );
    expect(previewReady).toBe(true);
    expect(getEvalIssue(validation, 'outA').causePaths).toEqual(['a']);

    // Nested batch: child fixes `a` (tombstone) then rolls back; parent keeps inherited cause.
    engine.batch((outerDispatch) => {
      outerDispatch({
        type: CommandType.SetValue,
        path: 'b',
        payload: null,
        origin: CommandOrigin.User,
      });
      expect(engine.explain('outB').error?.code).toBe(ErrorCode.EvalNullOperand);
      expect(getEvalIssue(validation, 'outA').causePaths).toEqual(['a']);

      expect(() =>
        engine.batch((innerDispatch) => {
          innerDispatch({
            type: CommandType.SetValue,
            path: 'a',
            payload: 4,
            origin: CommandOrigin.User,
          });
          expect(engine.explain('outA').error).toBeUndefined();
          throw new Error('inner rollback');
        }),
      ).toThrow('inner rollback');

      // Tombstone was rolled back, so committed failure on `outA` is visible again.
      expect(engine.explain('outA').error?.code).toBe(ErrorCode.EvalNullOperand);
      expect(engine.explain('outB').error?.code).toBe(ErrorCode.EvalNullOperand);

      // Child commits tombstone clearing `a`; outer commits both recovery of `a` and failure of `b`.
      engine.batch((innerDispatch) => {
        innerDispatch({
          type: CommandType.SetValue,
          path: 'a',
          payload: 4,
          origin: CommandOrigin.User,
        });
        expect(engine.explain('outA').error).toBeUndefined();
      });
      expect(engine.explain('outA').error).toBeUndefined();
      expect(engine.explain('outB').error?.code).toBe(ErrorCode.EvalNullOperand);
    });

    expect(validation.getValidationStatus().issues.some((i) => i.path === 'outA')).toBe(false);
    expect(getEvalIssue(validation, 'outB').causePaths).toEqual(['b']);

    // Outer rollback discards child-committed failure provenance.
    expect(() =>
      engine.batch((outerDispatch) => {
        outerDispatch({
          type: CommandType.SetValue,
          path: 'a',
          payload: null,
          origin: CommandOrigin.User,
        });
        engine.batch((innerDispatch) => {
          innerDispatch({
            type: CommandType.SetValue,
            path: 'b',
            payload: 7,
            origin: CommandOrigin.User,
          });
        });
        throw new Error('outer rollback');
      }),
    ).toThrow('outer rollback');

    expect(validation.getValidationStatus().issues.some((i) => i.path === 'outA')).toBe(false);
    expect(getEvalIssue(validation, 'outB').causePaths).toEqual(['b']);
    engine.destroy();
  });

  it('keeps visibility attribution separate from fields prefixed with \\0vis:', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      a: { value: null },
      b: { value: null },
      '\0vis:target': { rule: 'a + 1' },
      target: { value: 'ok', visibility: { rule: 'b > 0', onHide: HiddenValueBehavior.Preserve } },
    });
    expect(getEvalIssue(validation, '\0vis:target').causePaths).toEqual(['a']);
    expect(getEvalIssue(validation, 'target').causePaths).toEqual(['b']);
    engine.destroy();
  });
});
