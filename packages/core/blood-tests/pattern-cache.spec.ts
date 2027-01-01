import { describe, expect, it, vi } from 'vitest';

import type { Session } from '../../../bindings/typescript/protocol.mts';
import {
  ArityKind,
  CommandType,
  ErrorCode,
  FunctionMode,
  FunctionName,
  FunctionRegistry,
  WtEngine,
  WtValidation,
} from '../src';
import { compileWithExtensions } from '../src/adapter';
import { PatternLimit, PatternReason } from '../src/core/pattern-limits';

const formula = 'MATCH(text, source)';
const schema = (source: string) => ({
  text: { value: 'a' },
  source: { value: source },
  matched: { rule: formula },
});
const change = (payload: string, path = 'source') => ({ type: CommandType.SetValue, path, payload }) as const;
// Observe the actual per-session FIFO in both native and WASM. Entries and
// subject strings are private. Statistics follow the same rollback rules.
function stats(engine: WtEngine, staged = false) {
  const { session } = engine as unknown as { session: Session };
  const query = { patternStats: null };
  const result = staged ? session.execute({ stage: { read: query } }) : session.execute(query);
  if (!result.ok || !('stats' in result)) throw new Error('No pattern statistics');
  return result.stats;
}

describe('Blood pattern programs', () => {
  it('validates aliases before plugins and shares the builtin program', () => {
    const def = FunctionRegistry.createWithBuiltins().get(FunctionName.Match);
    if (def?.mode !== FunctionMode.Eager) throw new Error('Expected MATCH');
    const engine = new WtEngine();
    const field = {
      value: true,
      validations: [{ rule: "true || RX('a','[')", message: 'invalid' }],
    };
    const aliased = { rows: { collection: { itemSchema: { x: field } } } };
    const rejection = expect.objectContaining({
      code: ErrorCode.CompileInvalidSyntax,
      details: expect.objectContaining({
        reason: PatternReason.Syntax,
        path: 'rows[*].x',
        offset: 1,
      }),
    });
    const validation = new WtValidation(engine);
    const functions = [{ name: 'RX', arity: def.arity, evaluate: def.evaluate }];
    const factory = vi.fn(() => ({ name: 'observer', init() {}, onDestroy() {} }));
    expect(() => compileWithExtensions(validation, aliased, { functions, plugins: [factory] })).toThrowError(rejection);
    expect(factory).not.toHaveBeenCalled();
    expect(engine.getFunctionRegistry().get('RX')).toBeUndefined();
    engine.registerFunction('RX', def.arity, def.evaluate);
    expect(() => engine.compile(aliased)).toThrowError(rejection);
    engine.compile({ ...schema('a'), check: { rule: 'RX(text,source)' } });
    expect(engine.exportState().values.check).toBe(true);
    expect(stats(engine)).toMatchObject({ entries: 1, hits: 1, misses: 1 });
    engine.destroy();
  });

  it('keeps positive and negative entries local to each engine and releases them on destroy', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const left = new WtEngine({ registry });
    const right = new WtEngine({ registry });
    left.compile(schema('['));
    right.compile(schema('a'));
    expect(stats(left)).toMatchObject({ entries: 1, failures: 1, misses: 1 });
    const initial = stats(right);
    expect(initial).toMatchObject({ entries: 1, failures: 0, hits: 0 });
    for (let i = 0; i < 10; i++) {
      expect(left.dispatch(change(String(i), 'text')).errors.matched).toBeUndefined();
      expect(left.explain('matched').error?.patternProblem).toBe(PatternReason.Syntax);
    }
    expect(stats(left)).toMatchObject({ entries: 1, misses: 1, hits: 10 });
    left.withPreview([change('temp')], () => {
      left.explain('matched');
      expect(stats(left, true).entries).toBe(2);
      expect(stats(right)).toEqual(initial);
    });
    left.destroy();
    expect(() => stats(left)).toThrow();
    expect(stats(right)).toEqual(initial);
    right.batch((dispatch) => {
      dispatch(change('next'));
      right.explain('matched');
      right.destroy();
    });
    expect(() => stats(right)).toThrow();
  });

  it('publishes the first successful FIFO and retains it across failed and successful replacements', () => {
    const engine = new WtEngine();
    const abort = new Error('after evaluation');
    const seen: unknown[] = [];
    engine.registerFunction('ABORT', { kind: ArityKind.Exact, count: 1 }, ([matched]) => {
      seen.push(matched);
      throw abort;
    });
    const fail = (pattern: string) =>
      engine.compile({ ...schema(pattern), late: { rule: 'ABORT(MATCH(text,source))' } });
    expect(() => fail('first')).toThrow(abort);
    expect(engine.isCompiled()).toBe(false);
    engine.compile(schema('a'));
    const before = engine.exportState();
    const original = stats(engine);
    expect(original).toMatchObject({ entries: 1, failures: 0 });
    expect(() => fail('later')).toThrow(abort);
    expect(seen).toEqual([false, false]);
    expect(engine.exportState()).toEqual(before);
    expect(stats(engine)).toEqual(original);
    engine.compile(schema('['));
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Syntax);
    expect(stats(engine)).toEqual(original);
    engine.dispatch(change('a'));
    expect(stats(engine).hits).toBe(original.hits + 1);
    engine.destroy();
  });

  it('rolls back each nested suffix and publishes successful children only on outer commit', () => {
    const engine = new WtEngine();
    engine.compile(schema('seed'));
    const before = stats(engine);
    const abort = new Error('abort');
    const run = (cancel: boolean) =>
      engine.batch((dispatch) => {
        dispatch(change('parent'));
        engine.explain('matched');
        const parent = stats(engine, true);
        expect(parent.entries).toBe(2);
        expect(() =>
          engine.batch((inner) => {
            inner(change('['));
            engine.explain('matched');
            expect(stats(engine, true)).toMatchObject({ entries: 3, failures: 1 });
            throw abort;
          }),
        ).toThrow(abort);
        expect(stats(engine, true)).toEqual(parent);
        engine.batch((inner) => {
          inner(change('child'));
          engine.explain('matched');
        });
        expect(stats(engine, true)).toMatchObject({ entries: 3, failures: 0 });
        expect(stats(engine)).toEqual(before);
        if (cancel) throw abort;
      });
    expect(() => run(true)).toThrow(abort);
    expect(stats(engine)).toEqual(before);
    run(false);
    expect(stats(engine)).toMatchObject({ entries: 3, failures: 0 });
    engine.destroy();
  });

  it('discards previews and failed metadata patches after evaluating staged patterns', () => {
    const engine = new WtEngine();
    engine.compile(schema('seed'));
    const before = stats(engine);
    const revision = engine.getSchemaRevision();
    const state = engine.exportState();
    engine.preview([change('[')]);
    const cancel = new Error('abort');
    expect(() =>
      engine.withPreview([change('temp')], () => {
        engine.explain('matched');
        expect(stats(engine, true).entries).toBe(2);
        throw cancel;
      }),
    ).toThrow(cancel);
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(change('staged'));
        engine.explain('matched');
        dispatch({ type: CommandType.PatchMetadata, path: 'matched', payload: { rule: "MATCH('a','[')" } });
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }));
    expect(engine.getSchemaRevision()).toBe(revision);
    expect(engine.exportState()).toEqual(state);
    expect(stats(engine)).toEqual(before);
    engine.destroy();
  });

  it('charges limits before lookup and recharges the step budget on hits', () => {
    const engine = new WtEngine();
    const long = 'a'.repeat(PatternLimit.Input);
    const expensive = 'a{100}b';
    engine.compile(schema('x'.repeat(PatternLimit.Source + 1)));
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Length);
    engine.batch((dispatch) => {
      dispatch(change(long + 'a', 'text'));
      dispatch(change(expensive));
    });
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Input);
    expect(stats(engine)).toMatchObject({ entries: 0, hits: 0, misses: 0 });
    engine.dispatch(change(long, 'text'));
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Steps);
    expect(stats(engine).entries).toBe(0);
    engine.dispatch(change('a'.repeat(PatternLimit.Repeat) + 'b', 'text'));
    expect(engine.exportState().values.matched).toBe(true);
    engine.dispatch(change(long, 'text'));
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Steps);
    expect(stats(engine)).toMatchObject({ entries: 1, hits: 1, failures: 0 });
    engine.dispatch(change('a', 'text'));
    expect(engine.exportState().values.matched).toBe(false);
    engine.destroy();
  });

  it('bounds program storage, reuses hits and evicts the oldest entries without JS regexes', () => {
    const engine = new WtEngine();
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
      const pattern = '^[A-Q]{1,3}[0-9]{1,4}$';
      engine.compile(schema(pattern));
      for (const text of ['A123', 'XYZ', 'Q1']) {
        engine.dispatch(change(text, 'text'));
        expect(engine.exportState().values.matched).toBe(text !== 'XYZ');
      }
      expect(stats(engine)).toMatchObject({ misses: 1, hits: 3 });
      for (let i = 0; i < 256; i++) engine.dispatch(change('^unique' + i + '$'));
      const full = stats(engine);
      expect(full.entries).toBeLessThanOrEqual(PatternLimit.Entries);
      expect(full.bytes).toBeLessThanOrEqual(PatternLimit.CacheBytes);
      expect(full.evictions).toBeGreaterThan(0);
      engine.dispatch(change(pattern));
      expect(engine.exportState().values.matched).toBe(true);
      expect(stats(engine).misses).toBe(full.misses + 1);
      expect(compiled).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
      engine.destroy();
    }
  });
});
