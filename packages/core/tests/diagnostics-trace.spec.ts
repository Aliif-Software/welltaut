import { describe, expect, it, vi } from 'vitest';

import { CommandOrigin, CommandType, ErrorCode, EvalPhase } from '../src/constants';
import { WtEngine } from '../src/core/engine';
import { HiddenValueBehavior, type EvaluationTraceEvent } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { validatePatchMetadataCommand } from '../src/core/schema-validator';
import { Evaluator } from '../src/parser/evaluator';
import { Parser } from '../src/parser/parser';

describe('Structured diagnostics and opt-in evaluation tracing', () => {
  it('places failing evaluator references on dependencyPath rather than path', () => {
    const parser = new Parser();
    const evaluator = new Evaluator(FunctionRegistry.createWithBuiltins());

    const missingId = parser.parse('missingVar + 1');
    expect(missingId.ok).toBe(true);
    if (missingId.ok) {
      const res = evaluator.evaluate(missingId.node, {});
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
        expect(res.error.path).toBeUndefined();
        expect(res.error.dependencyPath).toBe('missingVar');
      }
    }

    const unknownFn = parser.parse('UNKNOWN_FN(1)');
    expect(unknownFn.ok).toBe(true);
    if (unknownFn.ok) {
      const res = evaluator.evaluate(unknownFn.node, {});
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.code).toBe(ErrorCode.EvalUnknownFunction);
        expect(res.error.path).toBeUndefined();
        expect(res.error.dependencyPath).toBe('UNKNOWN_FN');
      }
    }
  });

  it('populates path, phase, dependencyPath, and dependencyChain across propagated rule errors', () => {
    const engine = new WtEngine();
    engine.compile({
      numerator: { value: 100 },
      denominator: { value: 2 },
      ratio: { rule: 'numerator / denominator' },
      scaled: { rule: 'ratio * 10' },
      finalOut: { rule: 'scaled + 1' },
    });

    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'denominator',
      payload: 0,
      origin: CommandOrigin.User,
    });

    expect(cs.errors['ratio']).toMatchObject({
      code: ErrorCode.EvalDivisionByZero,
      path: 'ratio',
      phase: EvalPhase.Evaluate,
      dependencyChain: ['ratio'],
    });
    expect(cs.errors['scaled']).toMatchObject({
      code: ErrorCode.EvalDivisionByZero,
      path: 'scaled',
      dependencyPath: 'ratio',
      phase: EvalPhase.Evaluate,
      dependencyChain: ['ratio', 'scaled'],
    });
    expect(cs.errors['finalOut']).toMatchObject({
      code: ErrorCode.EvalDivisionByZero,
      path: 'finalOut',
      dependencyPath: 'scaled',
      phase: EvalPhase.Evaluate,
      dependencyChain: ['ratio', 'scaled', 'finalOut'],
    });

    // explain() returns the enriched error cleanly
    expect(engine.explain('finalOut').error).toEqual(cs.errors['finalOut']);

    engine.destroy();
  });

  it('attaches stable rowKey to collection and nested collection evaluation errors without leaking values', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            secretToken: { value: 'TOP_SECRET_999' },
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                  divisor: { value: 0 },
                  unitAvg: { rule: 'qty / divisor' },
                  badTextMath: { rule: '$parent.secretToken + 1' },
                },
              },
            },
          },
        },
      },
    });

    engine.appendItem('groups');
    const cs = engine.appendItem('groups[0].items', { qty: 10, divisor: 0 });
    const rowKey = engine.getCollectionRowKey('groups[0].items', 0);
    expect(rowKey).toBeDefined();

    const avgError = cs.errors['groups[0].items[0].unitAvg'];
    expect(avgError).toMatchObject({
      code: ErrorCode.EvalDivisionByZero,
      path: 'groups[0].items[0].unitAvg',
      phase: EvalPhase.Evaluate,
      rowKey,
      dependencyChain: ['groups[0].items[0].unitAvg'],
    });

    const textMathError = cs.errors['groups[0].items[0].badTextMath'];
    expect(textMathError).toMatchObject({
      code: ErrorCode.EvalTypeMismatch,
      path: 'groups[0].items[0].badTextMath',
      phase: EvalPhase.Evaluate,
      rowKey,
    });
    // Sensitive runtime values must never appear in error messages
    expect(textMathError?.message).not.toContain('TOP_SECRET_999');

    engine.destroy();
  });

  it('stamps EvalPhase.Compile on validatePatchMetadataCommand errors', () => {
    const parser = new Parser();
    const err = validatePatchMetadataCommand(
      {
        type: CommandType.PatchMetadata,
        path: 'total',
        payload: { rule: '' },
        origin: CommandOrigin.System,
      },
      parser,
    );
    expect(err).toMatchObject({
      code: ErrorCode.CompileInvalidMetadata,
      path: 'total',
      phase: EvalPhase.Compile,
    });
  });

  it('keeps visibility errors non-throwing and surfaces them through onTrace', () => {
    const traces: EvaluationTraceEvent[] = [];
    const engine = new WtEngine({
      onTrace: (event) => traces.push(event),
    });

    engine.compile({
      divisor: { value: 1 },
      guarded: {
        value: 42,
        visibility: {
          rule: '(10 / divisor) > 1',
          onHide: HiddenValueBehavior.Omit,
        },
      },
      total: { rule: 'COALESCE(guarded, 0) + 1' },
    });

    const cs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'divisor',
      payload: 0,
      origin: CommandOrigin.User,
    });

    // Visibility failure evaluates safely to false (omitting guarded -> total = 1)
    expect(engine.isFieldVisible('guarded')).toBe(false);
    expect(cs.changes['total']).toBe(1);

    expect(traces).toHaveLength(1);
    const trace = traces[0];
    expect(trace?.visibilityErrors).toBeDefined();
    expect(trace?.visibilityErrors?.[0]).toMatchObject({
      code: ErrorCode.EvalDivisionByZero,
      path: 'guarded',
      phase: EvalPhase.Visibility,
      dependencyChain: ['guarded'],
    });

    engine.destroy();
  });

  it('emits structured onTrace events using wall-clock durationMs even with a frozen mock clock', () => {
    const traces: EvaluationTraceEvent[] = [];
    let idSeq = 0;
    const commonOptions = {
      clock: () => 1_700_000_000_000,
      idGenerator: () => {
        idSeq += 1;
        return `trace-txn-${idSeq}`;
      },
    };

    const tracedEngine = new WtEngine({
      ...commonOptions,
      onTrace: (event) => traces.push(event),
    });

    let plainSeq = 0;
    const plainEngine = new WtEngine({
      clock: () => 1_700_000_000_000,
      idGenerator: () => {
        plainSeq += 1;
        return `trace-txn-${plainSeq}`;
      },
    });

    const schema = {
      a: { value: 5 },
      parity: { rule: 'a > 0 ? 1 : 0' },
      doubled: { rule: 'a * 2' },
      summary: { rule: 'parity + doubled' },
    };

    tracedEngine.compile(schema);
    plainEngine.compile(schema);

    // Changing a from 5 to 10 leaves parity unchanged (1 -> 1 skipped no-op) while updating doubled & summary.
    const csTraced = tracedEngine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 10,
      origin: CommandOrigin.User,
    });
    const csPlain = plainEngine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 10,
      origin: CommandOrigin.User,
    });

    // Tracing must never affect ChangeSet equality
    expect(csTraced).toEqual(csPlain);

    expect(traces).toHaveLength(1);
    const first = traces[0];
    expect(first?.transactionId).toBe('trace-txn-1');
    expect(first?.triggeredPaths).toEqual(['a']);
    expect(first?.executionPlan).toEqual(expect.arrayContaining(['parity', 'doubled', 'summary']));
    expect(first?.evaluatedPaths).toEqual(expect.arrayContaining(['parity', 'doubled', 'summary']));
    expect(first?.skippedNoOpCount).toBe(1);
    expect(first?.durationMs).toBeGreaterThanOrEqual(0);
    expect(first?.visibilityErrors).toBeUndefined();

    // No-op SetValue records skippedNoOpCount = 1 and zero evaluated paths
    tracedEngine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 10,
      origin: CommandOrigin.User,
    });
    expect(traces).toHaveLength(2);
    expect(traces[1]?.evaluatedPaths).toEqual([]);
    expect(traces[1]?.skippedNoOpCount).toBe(1);

    tracedEngine.destroy();
    plainEngine.destroy();
  });

  it('does not invoke performance.now() when onTrace is omitted', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: 1 },
      b: { rule: 'a + 1' },
    });

    const spy = vi.spyOn(performance, 'now');
    try {
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 2,
        origin: CommandOrigin.User,
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      engine.destroy();
    }
  });

  it('does not count removing an existing row from an empty itemSchema as a skipped no-op', () => {
    const traces: EvaluationTraceEvent[] = [];
    const engine = new WtEngine({
      onTrace: (event) => traces.push(event),
    });
    engine.compile({
      emptyItems: {
        collection: {
          itemSchema: {},
        },
      },
    });

    engine.appendItem('emptyItems');
    engine.removeItem('emptyItems', 0);
    engine.removeItem('emptyItems', 0);

    expect(traces).toHaveLength(3);
    expect(traces[1]?.triggeredPaths).toEqual(['emptyItems']);
    expect(traces[1]?.skippedNoOpCount).toBe(0);
    expect(traces[2]?.triggeredPaths).toEqual(['emptyItems']);
    expect(traces[2]?.skippedNoOpCount).toBe(1);

    engine.destroy();
  });

  it('propagates row evaluation errors through wildcard aggregates such as SUM(items[*].lineTotal)', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            amount: { value: 10 },
            divisor: { value: 1 },
            lineTotal: { rule: 'amount / divisor' },
          },
        },
      },
      grandTotal: { rule: 'SUM(items[*].lineTotal)' },
    });

    engine.appendItem('items', { amount: 20, divisor: 2 });
    const errCs = engine.appendItem('items', { amount: 15, divisor: 0 });

    expect(errCs.errors['items[1].lineTotal']?.code).toBe(ErrorCode.EvalDivisionByZero);
    expect(errCs.errors['grandTotal']).toMatchObject({
      code: ErrorCode.EvalDivisionByZero,
      path: 'grandTotal',
      phase: EvalPhase.Evaluate,
      dependencyPath: 'items[1].lineTotal',
      dependencyChain: ['items[1].lineTotal', 'grandTotal'],
    });
    expect(engine.getBlackboard().get('grandTotal')?.kind).toBe('error');

    // Fixing the errored row recovers grandTotal cleanly
    const fixedCs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[1].divisor',
      payload: 3,
      origin: CommandOrigin.User,
    });
    expect(fixedCs.errors).toEqual({});
    expect(engine.getBlackboard().get('grandTotal')).toEqual({ kind: 'value', value: 15 });

    engine.destroy();
  });
});
