import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { hasValidationRule } from '../src/adapter';
import { CommandOrigin, CommandType, ErrorCode } from '../src/constants';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { WtEngine } from '../src/core/engine';
import { ArityKind, type EngineLogger, HiddenValueBehavior, PrecisionMode } from '../src/core/model';
import { FunctionRegistry } from '../src/core/registry';
import { WtValidation } from '../src/validation/wt-validation';

describe('WtEngine', () => {
  let engine: WtEngine;

  beforeEach(() => {
    engine = new WtEngine();
  });

  afterEach(() => {
    engine.destroy();
  });

  it('does not leak precision across unrelated fields', () => {
    const engine = new WtEngine();
    engine.compile({
      amount: { value: 0.1 },
      rootVisible: {
        value: 'root',
        visibility: { rule: 'amount + 0.2 == 0.3', onHide: HiddenValueBehavior.Preserve },
      },
      items: {
        collection: {
          itemSchema: {
            amount: { value: '0.1', precision: PrecisionMode.Decimal },
            itemVisible: {
              value: 'item',
              visibility: { rule: 'amount + 0.2 == 0.3', onHide: HiddenValueBehavior.Preserve },
            },
          },
        },
      },
      taxes: {
        collection: {
          itemSchema: {
            rate: { value: 0.1 },
            taxVisible: {
              value: 'tax',
              visibility: { rule: 'rate + 0.2 == 0.3', onHide: HiddenValueBehavior.Preserve },
            },
          },
        },
      },
    });
    engine.appendItem('items', { amount: '0.1' });
    engine.appendItem('taxes', { rate: 0.1 });

    // Root `amount` stays IEEE-754 (0.1 + 0.2 !== 0.3), while `items[0].amount` is Decimal (0.1 + 0.2 === 0.3)
    expect(engine.isFieldVisible('rootVisible')).toBe(false);
    expect(engine.isFieldVisible('items[0].itemVisible')).toBe(true);
    expect(engine.isFieldVisible('taxes[0].taxVisible')).toBe(false);
    engine.destroy();
  });

  it('restores the precision owner after recomputation', () => {
    const engine = new WtEngine();
    engine.compile({
      amount: { value: 0.1 },
      rootSum: { rule: 'amount + 0.2' },
      items: {
        collection: {
          itemSchema: {
            amount: { value: '0.1', precision: PrecisionMode.Decimal },
            total: { rule: 'amount + 0.2', precision: PrecisionMode.Decimal },
          },
        },
      },
    });
    engine.appendItem('items', { amount: '0.1' });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'amount',
      payload: 0.2,
      origin: CommandOrigin.User,
    });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'amount',
      payload: 0.1,
      origin: CommandOrigin.User,
    });

    expect(engine.getBlackboard().get('items[0].total')).toMatchObject({
      kind: 'value',
      value: '0.3',
    });
    expect(engine.getBlackboard().get('rootSum')).toEqual({ kind: 'value', value: 0.1 + 0.2 });
    engine.destroy();
  });

  it('clears compile listeners on destroy', () => {
    const engine = new WtEngine();
    engine.compile({ a: { value: 1 } });
    let compileCount = 0;
    const unsubscribe = engine.subscribeToCompiles(() => compileCount++);

    engine.destroy();
    engine.compile({ b: { value: 2 } });
    expect(compileCount).toBe(0);

    unsubscribe();
    engine.destroy();
  });

  it('does not treat boolean dependencies as mixed precision operands', () => {
    engine.compile({
      flag: { value: true },
      amount: { value: '5', precision: PrecisionMode.Decimal },
      result: { rule: 'IF(flag, amount, 0)', precision: PrecisionMode.Decimal },
    });

    expect(engine.getBlackboard().get('result')).toMatchObject({ kind: 'value', value: '5' });
  });

  it('uses exact decimal arithmetic for precision decimal fields', () => {
    engine.compile({
      a: { value: '0.1', precision: PrecisionMode.Decimal },
      b: { value: '0.2', precision: PrecisionMode.Decimal },
      sum: { rule: 'a + b', precision: PrecisionMode.Decimal },
    });

    expect(engine.getBlackboard().get('sum')).toMatchObject({ kind: 'value', value: '0.3' });
  });

  it('compiles flat schemas with pre-materialized collection items using $index, $parent.index, $item, and valid $parent bindings', () => {
    engine.compile({
      values: { value: [1, 2, 3] },
      positiveSum: { rule: 'SUM_IF(values, $item > 0)' },
      groups: {
        collection: {
          itemSchema: {
            rate: { value: 2 },
            items: {
              collection: {
                itemSchema: {
                  qty: { value: 1 },
                  total: { rule: 'qty * $parent.rate * ($index + 1) + $parent.index' },
                },
              },
            },
          },
        },
      },
      'groups[0].rate': { value: 2 },
      'groups[0].items[0].qty': { value: 3 },
      'groups[0].items[0].total': { rule: 'qty * $parent.rate * ($index + 1) + $parent.index' },
      'groups[0].items[1].qty': { value: 5 },
      'groups[0].items[1].total': { rule: 'qty * $parent.rate * ($index + 1) + $parent.index' },
    });

    expect(engine.getBlackboard().get('positiveSum')).toEqual({ kind: 'value', value: 6 });
    expect(engine.getBlackboard().get('groups[0].items[0].total')).toEqual({
      kind: 'value',
      value: 6,
    });
    expect(engine.getBlackboard().get('groups[0].items[1].total')).toEqual({
      kind: 'value',
      value: 20,
    });
  });

  it('rejects unknown $-prefixed identifiers and missing $parent fields at compile time', () => {
    expect(() =>
      engine.compile({
        a: { value: 1 },
        bad: { rule: '$bogus + a' },
      }),
    ).toThrow(ErrorCode.CompileUndefinedIdentifier);

    expect(() =>
      engine.compile({
        'groups[0].rate': { value: 2 },
        'groups[0].items[0].bad': { rule: '$parent.missing + 1' },
      }),
    ).toThrow(ErrorCode.CompileUndefinedIdentifier);
  });

  it('routes warnings and errors through injected EngineLogger and accepts custom blackboard and registry in EngineOptions', () => {
    const warnings: string[] = [];
    const errors: Array<{ message: string; err: unknown }> = [];
    const logger: EngineLogger = {
      warn: (message) => warnings.push(message),
      error: (message, err) => errors.push({ message, err }),
    };

    const consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const customBlackboard = new InMemoryBlackboard();
      const customRegistry = FunctionRegistry.createWithBuiltins();
      customRegistry.registerFunction('DOUBLE_IT', { kind: ArityKind.Exact, count: 1 }, ([val]) => Number(val) * 2);

      const customEngine = new WtEngine({
        blackboard: customBlackboard,
        registry: customRegistry,
        logger,
        onTrace: () => {
          throw new Error('trace boom');
        },
      });
      const validation = new WtValidation(customEngine);

      customEngine.compile({
        x: { value: 3 },
        y: { rule: 'DOUBLE_IT(x)' },
      });
      expect(customBlackboard.get('y')).toEqual({ kind: 'value', value: 6 });

      customEngine.registerPlugin({
        name: 'late-throwing-plugin',
        init: () => {},
        afterTransaction: () => {
          throw new Error('plugin boom');
        },
        onDestroy: () => {},
      });
      customEngine.subscribe(() => {
        throw new Error('listener boom');
      });
      validation.subscribeToValidations(() => {
        throw new Error('validation boom');
      });

      customEngine.dispatch({
        type: CommandType.SetValue,
        path: 'x',
        payload: 5,
        origin: CommandOrigin.User,
      });

      expect(warnings).toEqual(['Registering plugin after compile() may miss initial state']);
      expect(errors).toHaveLength(4);
      expect(errors.map((e) => e.message)).toEqual(
        expect.arrayContaining([
          'Evaluation trace listener error:',
          'Validation listener error:',
          'Plugin afterTransaction error:',
          'ChangeSet listener error:',
        ]),
      );

      // Empty logger suppresses console output completely
      const silentEngine = new WtEngine({ logger: {} });
      silentEngine.compile({ a: { value: 1 } });
      silentEngine.registerPlugin({
        name: 'late-silent',
        init: () => {},
        onDestroy: () => {},
      });
      silentEngine.subscribe(() => {
        throw new Error('suppressed');
      });
      silentEngine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 2,
        origin: CommandOrigin.User,
      });

      expect(consoleWarnSpy).not.toHaveBeenCalled();
      expect(consoleErrorSpy).not.toHaveBeenCalled();

      silentEngine.destroy();
      validation.destroy();
      customEngine.destroy();
    } finally {
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it('throws TypeError on legacy multi-argument WtEngine constructor calls', () => {
    const LegacyCtor = WtEngine as unknown as new (...args: unknown[]) => WtEngine;
    expect(() => new LegacyCtor(undefined, undefined, {})).toThrow(TypeError);
    expect(() => new LegacyCtor(undefined, undefined)).toThrow(
      'WtEngine accepts a single options object: new WtEngine(options?)',
    );
  });

  it('keeps compiled state atomic when compile() or recompile() fails', () => {
    const freshEngine = new WtEngine();
    expect(() =>
      freshEngine.compile({
        broken: { rule: '1 +' },
      }),
    ).toThrow();
    expect(freshEngine.isCompiled()).toBe(false);
    expect(() => freshEngine.getBlackboard().snapshot()).not.toThrow();
    expect(freshEngine.getBlackboard().snapshot()).toEqual({});

    freshEngine.compile(
      {
        price: { value: 10 },
        qty: { value: 2 },
        showDiscount: { value: true },
        discount: {
          value: 5,
          visibility: { rule: 'showDiscount == true', onHide: HiddenValueBehavior.Preserve },
        },
        total: { rule: 'price * qty - discount' },
      },
      { schemaVersion: 'v1' },
    );

    freshEngine.dispatch({
      type: CommandType.SetValue,
      path: 'qty',
      payload: 4,
      origin: CommandOrigin.User,
    });
    expect(freshEngine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 35 });
    expect(freshEngine.exportState().schemaVersion).toBe('v1');

    // Syntax error during recompile must preserve all prior compiled state and values.
    expect(() =>
      freshEngine.compile(
        {
          broken: { rule: 'price *' },
        },
        { schemaVersion: 'v2-broken' },
      ),
    ).toThrow();

    expect(freshEngine.isCompiled()).toBe(true);
    expect(freshEngine.exportState().schemaVersion).toBe('v1');
    expect(freshEngine.getBlackboard().get('qty')).toEqual({ kind: 'value', value: 4 });
    expect(freshEngine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 35 });

    // Cycle error detected late in compilation must also roll back completely.
    expect(() =>
      freshEngine.compile(
        {
          a: { rule: 'b + 1' },
          b: { rule: 'a + 1' },
        },
        { schemaVersion: 'v2-cycle' },
      ),
    ).toThrow();

    expect(freshEngine.isCompiled()).toBe(true);
    expect(freshEngine.exportState().schemaVersion).toBe('v1');
    expect(freshEngine.isFieldVisible('discount')).toBe(true);
    freshEngine.dispatch({
      type: CommandType.SetValue,
      path: 'price',
      payload: 20,
      origin: CommandOrigin.User,
    });
    expect(freshEngine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 75 });
    freshEngine.destroy();
  });

  it('restores schemaRevision on rollback and trims rule names in hasValidationRule', () => {
    const freshEngine = new WtEngine();
    const validation = new WtValidation(freshEngine);
    freshEngine.compile({
      a: {
        value: 1,
        validations: [{ rule: ' value > 0 ', message: 'Positive' }],
      },
    });
    expect(hasValidationRule(validation, 'a', ' value > 0 ')).toBe(true);
    expect(hasValidationRule(validation, 'a', 'value > 0')).toBe(true);

    const revisionBefore = freshEngine.getSchemaRevision();
    expect(() =>
      freshEngine.batch((dispatch) => {
        dispatch({
          type: CommandType.PatchMetadata,
          path: 'tempField',
          payload: { value: 42 },
          origin: CommandOrigin.User,
        });
        expect(freshEngine.getSchemaRevision()).toBeGreaterThan(revisionBefore);
        throw new Error('abort batch');
      }),
    ).toThrow('abort batch');

    expect(freshEngine.getSchemaRevision()).toBe(revisionBefore);
    expect(freshEngine.getSchema()['tempField']).toBeUndefined();
    validation.destroy();
    freshEngine.destroy();
  });
});
