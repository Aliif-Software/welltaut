import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  EngineHistory,
  ErrorCode,
  FunctionMode,
  FunctionName,
  FunctionRegistry,
  HiddenValueBehavior,
  PrecisionMode,
  SchemaLintCode,
  WtEngine,
  WtValidation,
  importStructuredData,
  lintSchema,
  toStructuredData,
  type WtField,
} from '../src';
import { getEngineInternalHost } from '../src/core/engine-internal';
import { PatternReason } from '../src/core/pattern-limits';
import { cloneEvalError, evalErrorsEqual } from '../src/core/transaction';
const bad = "false && MATCH('a', '[')";
const rule = 'MATCH(text, pattern)';
const hidden = HiddenValueBehavior.Omit;
const invalid = (path: string) =>
  expect.objectContaining({
    code: ErrorCode.CompileInvalidSyntax,
    details: expect.objectContaining({ path, reason: PatternReason.Syntax, offset: 1 }),
  });
const changePattern = (payload: string) => ({ type: CommandType.SetValue, path: 'pattern', payload }) as const;

describe('MATCH diagnostics', () => {
  it.each([
    { rule: bad },
    { visibility: { rule: bad, onHide: hidden } },
    { validations: [{ rule: bad, message: 'invalid' }] },
  ] satisfies WtField[])('preflights dormant templates, patches and restored declarations %j', (field) => {
    const path = 'groups[*].rows[*].x';
    const schema = {
      groups: {
        collection: { itemSchema: { rows: { collection: { itemSchema: { x: field } } } } },
      },
    };
    expect(lintSchema(schema)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ path, code: SchemaLintCode.PatternInvalid, severity: 'error' }),
      ]),
    });
    const engine = new WtEngine();
    engine.compile({ x: { value: true } });
    const before = engine.exportState();
    const revision = engine.getSchemaRevision();
    const history = new EngineHistory(engine);
    history.attach();
    const listener = vi.fn();
    engine.subscribe(listener);
    expect(() => engine.compile(schema)).toThrowError(invalid(path));
    const patch = { type: CommandType.PatchMetadata, path: 'x', payload: field } as const;
    expect(() => engine.dispatch(patch)).toThrowError(invalid('x'));
    expect(() => engine.preview([patch])).toThrowError(invalid('x'));
    expect(() =>
      getEngineInternalHost(engine).restoreHistoryCheckpoint?.(
        { ...before, rowKeys: { groups: [] }, order: { groups: [] } },
        { x: {}, ...schema },
      ),
    ).toThrowError(invalid(path));
    expect(engine.getSchemaRevision()).toBe(revision);
    expect(engine.exportState()).toEqual(before);
    expect(listener).not.toHaveBeenCalled();
    expect(history.undo()).toBe(false);
  });

  it('uses builtin identity through aliases and custom replacements', () => {
    const registry = new FunctionRegistry();
    const def = FunctionRegistry.createWithBuiltins().get(FunctionName.Match);
    if (def?.mode !== FunctionMode.Eager) throw new Error('Expected MATCH');
    registry.register({ ...def, name: 'RX' });
    const callback = vi.fn(() => ({ ok: true as const, value: true }));
    registry.register({ ...def, evaluate: callback });
    const engine = new WtEngine({ registry });
    const schema = { x: { rule: "MATCH('a', '[')" } };
    expect(lintSchema(schema, { registry }).ok).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    engine.compile(schema);
    expect(engine.exportState().values.x).toBe(true);
    const alias = { x: { rule: "true ? true : RX('a','a{101}')" } };
    expect(lintSchema(alias, { registry }).issues).toContainEqual(
      expect.objectContaining({
        severity: 'error',
        code: SchemaLintCode.PatternLimit,
        path: 'x',
      }),
    );
    expect(() => engine.compile(alias)).toThrowError(
      expect.objectContaining({
        code: ErrorCode.CompileInvalidSyntax,
        details: expect.objectContaining({ reason: PatternReason.Repeat, offset: 1 }),
      }),
    );
    expect(callback).toHaveBeenCalledOnce();
  });

  it('preserves row diagnostics through staged reads, history and wildcard propagation', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      rows: {
        collection: {
          itemSchema: {
            text: { validations: [{ rule, message: 'No match' }] },
            pattern: {},
            matched: { rule },
            visible: { value: 1, visibility: { rule, onHide: hidden } },
          },
        },
      },
      total: { rule: 'COUNT(rows[*].matched)' },
    });
    importStructuredData(engine, { rows: [{ text: 'a', pattern: 'a' }] }, { mode: 'replace' });
    const history = new EngineHistory(engine);
    history.attach();
    const path = 'rows[0].matched';
    const key = engine.getCollectionRows('rows')[0]?.key;
    expect(key).toBeDefined();
    const edit = { ...changePattern('['), path: 'rows[0].pattern' };
    const problem = { code: ErrorCode.EvalInvalidArgument, patternProblem: PatternReason.Syntax };
    engine.withPreview([edit], (view, changes) => {
      expect(view.explain(path).error).toMatchObject({ ...problem, rowKey: key });
      expect(changes.visibilityErrorChanges?.['rows[0].visible']).toMatchObject(problem);
      expect(changes.errors.total).toMatchObject(problem);
    });
    expect(engine.explain(path).error).toBeUndefined();
    expect(history.undo()).toBe(false);
    engine.dispatch(edit);
    expect(validation.getValidationStatus().evaluationErrors[path]).toMatchObject({
      ...problem,
      rowKey: key,
    });
    expect(validation.validateField('rows[0].text').errors[0]).toMatchObject({
      code: problem.code,
      message: expect.stringContaining(problem.patternProblem),
    });
    expect(history.undo()).toBe(true);
    expect(engine.explain(path).value).toBe(true);
    expect(history.redo()).toBe(true);
    expect(engine.exportState().errors[path]).toMatchObject({ ...problem, rowKey: key });
    expect(engine.getVisibilityError('rows[0].visible')).toMatchObject(problem);
    expect(engine.explain('total').error).toMatchObject(problem);
    engine.destroy();
  });

  it('retains problems through node equality and detached cloning', () => {
    const a = {
      code: ErrorCode.EvalInvalidArgument,
      message: 'failed',
      patternProblem: PatternReason.Syntax,
    } as const;
    expect(evalErrorsEqual(a, { ...a, patternProblem: PatternReason.Unsupported })).toBe(false);
    expect(cloneEvalError(a)).toStrictEqual(a);
    expect(cloneEvalError(a)).not.toBe(a);
  });

  for (const mode of [PrecisionMode.Standard, PrecisionMode.Decimal]) {
    it('propagates dynamic failure and recovery in ' + mode, () => {
      const trace = vi.fn();
      const engine = new WtEngine({ defaultPrecision: mode, onTrace: trace });
      const validation = new WtValidation(engine);
      const schema = {
        pattern: { value: 'a' },
        text: {
          value: 'a',
          validations: [{ rule, message: 'invalid', severity: 'warning' as const }],
        },
        matched: { rule },
        inverted: { rule: '!matched' },
        another: { rule: "MATCH(text, CONCAT('',pattern))" },
        visible: { value: 1, visibility: { rule, onHide: hidden } },
      };
      engine.compile(schema);
      const observed = vi.fn();
      engine.subscribe(observed);
      for (const [source, patternProblem] of [
        ['[', PatternReason.Syntax],
        ['(?=a)', PatternReason.Unsupported],
        ['a{101}', PatternReason.Repeat],
      ] as const) {
        const change = engine.dispatch(changePattern(source));
        const problem = { code: ErrorCode.EvalInvalidArgument, patternProblem };
        for (const key of ['matched', 'another', 'inverted']) {
          expect(change.errors[key]).toMatchObject(problem);
          expect(engine.explain(key).error).toMatchObject(problem);
        }
        expect(change.visibilityErrorChanges?.visible).toMatchObject(problem);
        expect(engine.getVisibilityError('visible')).toMatchObject(problem);
        expect(engine.isFieldVisible('visible')).toBe(false);
        expect(trace).toHaveBeenLastCalledWith(
          expect.objectContaining({
            visibilityErrors: expect.arrayContaining([expect.objectContaining(problem)]),
          }),
        );
        expect(validation.validateField('text')).toMatchObject({
          valid: true,
          errors: [],
          warnings: [
            {
              code: ErrorCode.EvalInvalidArgument,
              message: expect.stringContaining(patternProblem),
            },
          ],
        });
        expect(() => toStructuredData(engine)).toThrowError(
          expect.objectContaining({
            details: expect.objectContaining({ error: expect.objectContaining(problem) }),
          }),
        );
        const state = engine.exportState();
        expect(state.errors.matched).toMatchObject(problem);
        const restored = new WtEngine({ defaultPrecision: mode });
        restored.compile(schema);
        restored.importState(JSON.parse(JSON.stringify(state)));
        expect(restored.exportState()).toEqual(state);
        const malformed = {
          ...state,
          errors: {
            ...state.errors,
            matched: { ...state.errors.matched, patternProblem: 'unknown' },
          },
        };
        expect(() => restored.importState(malformed as unknown as typeof state)).toThrowError(
          expect.objectContaining({ code: ErrorCode.InvalidCommand }),
        );
        expect(restored.exportState()).toEqual(state);
        restored.destroy();
      }
      expect(observed).toHaveBeenCalledTimes(3);
      const recovered = engine.dispatch(changePattern('a'));
      expect(recovered.visibilityErrorChanges?.visible).toBeNull();
      expect(engine.exportState().values).toMatchObject({
        matched: true,
        inverted: false,
        another: true,
      });
      expect(validation.validateField('text').valid).toBe(true);
    });
  }

  it('rejects Decimal and numeric arguments on MATCH aliases and ignores lazy aliases during static literal checks', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const match = registry.get(FunctionName.Match);
    if (!match || match.mode !== FunctionMode.Eager) throw new Error('Expected built-in MATCH');
    registry.registerFunction('RX', match.arity, match.evaluate);
    const engine = new WtEngine({ registry, defaultPrecision: PrecisionMode.Decimal });
    engine.compile({
      x: { value: '1', precision: PrecisionMode.Decimal },
      dec: { rule: 'RX(x, "^1$")' },
      div: { rule: 'RX(1 / 3, "^0\\\\.33")' },
      num: { rule: 'RX("1", 1)' },
    });
    for (const path of ['dec', 'div', 'num']) {
      expect(engine.explain(path).error?.code).toBe(ErrorCode.EvalTypeMismatch);
    }
    engine.destroy();

    const lazyRegistry = FunctionRegistry.createWithBuiltins();
    lazyRegistry.register({
      name: 'LRX',
      arity: match.arity,
      mode: FunctionMode.Lazy,
      evaluate: () => ({ ok: true, value: true }),
    });
    const lazyEngine = new WtEngine({ registry: lazyRegistry });
    expect(() => lazyEngine.compile({ ok: { rule: 'LRX("a", "[")' } })).not.toThrow();
    expect(lazyEngine.explain('ok').value).toBe(true);
    lazyEngine.destroy();
  });
});
