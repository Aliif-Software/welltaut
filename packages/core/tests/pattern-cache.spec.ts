import { describe, expect, it, vi } from 'vitest';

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
import type { PatternCache } from '../src/core/pattern-cache';
import { PatternLimit, PatternReason } from '../src/core/pattern-limits';

const formula = 'MATCH(text, source)';
const schema = (source: string) => ({
  text: { value: 'a' },
  source: { value: source },
  matched: { rule: formula },
});
const change = (payload: string, path = 'source') =>
  ({ type: CommandType.SetValue, path, payload }) as const;
function cache(engine: WtEngine): PatternCache {
  return (engine as unknown as { tx: { patterns: PatternCache } }).tx.patterns;
}
function storage(engine: WtEngine) {
  return cache(engine) as unknown as { arena?: Uint16Array; slots: number[]; depth: number };
}

describe('pattern cache isolation', () => {
  it('preserves builtin identity through engine and adapter callback registration', () => {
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
    expect(() =>
      compileWithExtensions(validation, aliased, { functions, plugins: [factory] }),
    ).toThrowError(rejection);
    expect(factory).not.toHaveBeenCalled();
    expect(engine.getFunctionRegistry().get('RX')).toBeUndefined();
    engine.registerFunction('RX', def.arity, def.evaluate);
    expect(() => engine.compile(aliased)).toThrowError(rejection);
    engine.compile({ ...schema('a'), check: { rule: 'RX(text,source)' } });
    expect(engine.exportState().values.check).toBe(true);
    expect(storage(engine).slots).toHaveLength(1);
  });

  it('rechecks aliases using the custom registry lookup after adapter registration', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const match = registry.get(FunctionName.Match);
    if (match?.mode !== FunctionMode.Eager) throw new Error('Expected MATCH');
    const engine = new WtEngine({
      registry: {
        get: (name) => registry.get(name.toUpperCase()),
        register: (def) => registry.register(def),
        registerFunction: (name, ...args) => registry.registerFunction(name.toUpperCase(), ...args),
        freeze: () => registry.freeze(),
        isFrozen: () => registry.isFrozen(),
        captureRegistrationRollback: () => registry.captureRegistrationRollback(),
      },
    });
    const validation = new WtValidation(engine);
    const functions = [{ name: 'rx', arity: match.arity, evaluate: match.evaluate }];
    expect(() =>
      compileWithExtensions(validation, { x: { rule: "false && RX('a','[')" } }, { functions }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }));
    expect(registry.get('RX')).toBeUndefined();
    expect(engine.isCompiled()).toBe(false);
    engine.destroy();
  });

  it('shares a registry without sharing positive, negative or speculative entries', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const left = new WtEngine({ registry });
    const right = new WtEngine({ registry });
    left.compile(schema('['));
    right.compile(schema('a'));
    expect(storage(left).arena).not.toBe(storage(right).arena);
    expect(cache(left).get('[')).toStrictEqual({
      ok: false,
      reason: PatternReason.Syntax,
      offset: 1,
    });
    expect(cache(right).get('[')).toBeUndefined();
    expect(cache(left).get('a')).toBeUndefined();
    const spy = vi.spyOn(cache(left), 'put');
    try {
      for (let i = 0; i < 10; i++) {
        expect(left.dispatch(change(String(i), 'text')).errors.matched).toBeUndefined();
        expect(left.explain('matched').error?.patternProblem).toBe(PatternReason.Syntax);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    left.withPreview([change('temp')], () => {
      expect(cache(left).get('temp')).toBeInstanceOf(Uint16Array);
      expect(cache(right).get('temp')).toBeUndefined();
    });
    left.destroy();
    expect(storage(left).arena).toBeUndefined();
    expect(storage(left).slots).toHaveLength(0);
    expect(cache(right).get('a')).toBeInstanceOf(Uint16Array);
    right.batch((dispatch) => {
      dispatch(change('next'));
      right.explain('matched');
      right.destroy();
    });
    expect(storage(right).arena).toBeUndefined();
    expect(storage(right).depth).toBe(0);
  });

  it('rolls back initial and replacement compilation after matching, including negative writes', () => {
    const engine = new WtEngine();
    const lookup = cache(engine);
    const abort = new Error('after evaluation');
    let candidate = 'first';
    let observed = 0;
    engine.registerFunction('ABORT', { kind: ArityKind.Exact, count: 1 }, () => {
      observed++;
      expect(lookup.get(candidate)).toBeDefined();
      throw abort;
    });
    const failing = () =>
      engine.compile({ ...schema(candidate), late: { rule: 'ABORT(MATCH(text,source))' } });
    expect(failing).toThrow(abort);
    expect(storage(engine).arena).toBeUndefined();
    engine.compile(schema('a'));
    const before = engine.exportState();
    const arena = storage(engine).arena;
    candidate = 'later';
    expect(failing).toThrow(abort);
    expect(observed).toBe(2);
    expect(engine.exportState()).toStrictEqual(before);
    expect(lookup.get(candidate)).toBeUndefined();
    engine.compile(schema('['));
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Syntax);
    expect(lookup.get('[')).toBeUndefined();
    expect(lookup.get('a')).toBeInstanceOf(Uint16Array);
    expect(storage(engine).arena).toBe(arena);
    expect(storage(engine).depth).toBe(0);
  });

  it('discards only the suffix owned by a failed savepoint, or the entire suffix on abort', () => {
    const engine = new WtEngine();
    engine.compile(schema('seed'));
    const lookup = cache(engine);
    const arena = storage(engine).arena;
    const slots = storage(engine).slots;
    const abort = new Error('cancel');
    function run(fail: boolean) {
      engine.batch((dispatch) => {
        dispatch(change('parent'));
        engine.explain('matched');
        expect(() =>
          engine.batch((inner) => {
            inner(change('['));
            engine.explain('matched');
            expect(lookup.get('[')).toMatchObject({ reason: PatternReason.Syntax });
            throw abort;
          }),
        ).toThrow(abort);
        expect(lookup.get('parent')).toBeInstanceOf(Uint16Array);
        expect(lookup.get('[')).toBeUndefined();
        engine.batch((inner) => {
          inner(change('child'));
          engine.explain('matched');
        });
        expect(lookup.get('child')).toBeInstanceOf(Uint16Array);
        expect(storage(engine).arena).toBe(arena);
        expect(storage(engine).slots).toBe(slots);
        if (fail) throw abort;
      });
    }
    expect(() => run(true)).toThrow(abort);
    expect(lookup.get('parent')).toBeUndefined();
    expect(lookup.get('child')).toBeUndefined();
    expect(lookup.get('seed')).toBeInstanceOf(Uint16Array);
    run(false);
    expect(lookup.get('parent')).toBeInstanceOf(Uint16Array);
    expect(lookup.get('child')).toBeInstanceOf(Uint16Array);
    expect(storage(engine).depth).toBe(0);
  });

  it('never commits previews or failed patches even when calculations have run', () => {
    const engine = new WtEngine();
    engine.compile(schema('seed'));
    const before = engine.exportState();
    const revision = engine.getSchemaRevision();
    const abort = new Error('cancel');
    engine.preview([change('[')]);
    expect(() =>
      engine.withPreview([change('transient')], () => {
        expect(cache(engine).get('transient')).toBeInstanceOf(Uint16Array);
        throw abort;
      }),
    ).toThrow(abort);
    expect(() =>
      engine.batch((dispatch) => {
        dispatch(change('staged'));
        engine.explain('matched');
        dispatch({
          type: CommandType.PatchMetadata,
          path: 'matched',
          payload: { rule: "MATCH('a','[')" },
        });
      }),
    ).toThrow(expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }));
    expect(engine.getSchemaRevision()).toBe(revision);
    expect(engine.exportState()).toStrictEqual(before);
    for (const key of ['[', 'transient', 'staged']) expect(cache(engine).get(key)).toBeUndefined();
    expect(storage(engine).slots).toHaveLength(1);
    expect(storage(engine).depth).toBe(0);
  });

  it('checks source and input before lookup and recharges cached programs on every call', () => {
    const engine = new WtEngine();
    const long = 'a'.repeat(PatternLimit.Input);
    const expensive = 'a{100}b';
    const lookup = cache(engine);
    const spy = vi.spyOn(lookup, 'get');
    try {
      engine.compile(schema('x'.repeat(PatternLimit.Source + 1)));
      expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Length);
      engine.batch((dispatch) => {
        dispatch(change(long + 'a', 'text'));
        dispatch(change(expensive));
      });
      expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Input);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    engine.dispatch(change(long, 'text'));
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Steps);
    expect(storage(engine).arena).toBeUndefined();
    engine.dispatch(change('a'.repeat(PatternLimit.Repeat) + 'b', 'text'));
    expect(engine.exportState().values.matched).toBe(true);
    expect(lookup.get(expensive)).toBeInstanceOf(Uint16Array);
    engine.dispatch(change(long, 'text'));
    expect(engine.explain('matched').error?.patternProblem).toBe(PatternReason.Steps);
    expect(storage(engine).slots).toHaveLength(1);
    engine.dispatch(change('a', 'text'));
    expect(engine.exportState().values.matched).toBe(false);
  });
});
