import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  attachRestoredPlugins,
  compileWithExtensions,
  hasValidationRule,
  type AdapterCompileOptions,
} from '../src/adapter';
import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  EvalPhase,
  ResetMode,
  ResetScope,
} from '../src/constants';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { WtEngine } from '../src/core/engine';
import {
  ArityKind,
  WtSchema,
  type EngineLogger,
  FunctionName,
  HiddenValueBehavior,
  type IBlackboard,
  PrecisionMode,
  SetValueCommand,
  DeleteCommand,
  ResetCommand,
  PatchMetadataCommand,
} from '../src/core/model';
import { FunctionRegistry, type IFunctionRegistry } from '../src/core/registry';
import { valuesEqual } from '../src/core/transaction';
import { WtValidation } from '../src/validation/wt-validation';

describe('WtEngine', () => {
  let engine: WtEngine;

  beforeEach(() => {
    engine = new WtEngine();
  });

  afterEach(() => {
    engine.destroy();
  });

  describe('lifecycle', () => {
    it('attaches restored plugins once and rolls back only incomplete registrations', () => {
      const first = { name: 'first', init: vi.fn(), onCompile: vi.fn(), onDestroy: vi.fn() };
      const second = { name: 'second', init: vi.fn(), onCompile: vi.fn(), onDestroy: vi.fn() };
      attachRestoredPlugins(engine, [first]);
      const schema = { price: { value: 4 } };
      engine.compile(schema);
      expect(() =>
        attachRestoredPlugins(engine, [
          second,
          () => {
            throw new Error('factory failed');
          },
        ]),
      ).toThrow('factory failed');
      expect(second.onDestroy).toHaveBeenCalledOnce();
      expect(second.onCompile).not.toHaveBeenCalled();
      expect(first.onDestroy).not.toHaveBeenCalled();

      const next = { name: 'next', init: vi.fn(), onCompile: vi.fn(), onDestroy: vi.fn() };
      attachRestoredPlugins(engine, [() => next]);
      expect(next.init).toHaveBeenCalledOnce();
      expect(next.onCompile).toHaveBeenCalledExactlyOnceWith(schema, next.init.mock.calls[0]?.[0]);
      expect(first.onCompile).toHaveBeenCalledOnce();
      engine.destroy();
      expect(second.onDestroy).toHaveBeenCalledOnce();
      expect(next.onDestroy).toHaveBeenCalledOnce();
      expect(first.onDestroy).toHaveBeenCalledOnce();
    });

    it('normalizes negative zero on every input path and inside computed arrays', () => {
      const board = new InMemoryBlackboard();
      const subject = new WtEngine({ blackboard: board });
      subject.registerFunction('ZEROS', { kind: ArityKind.Exact, count: 0 }, () => [-0, [-0]]);
      subject.compile({
        initial: { value: -0 },
        written: { value: 1 },
        imported: { value: 1 },
        computed: { rule: 'ZEROS()' },
      });
      const checkZero = (path: string) => {
        const node = board.get(path);
        expect(node?.kind === 'value' && Object.is(node.value, 0)).toBe(true);
      };
      checkZero('initial');
      expect(board.get('computed')).toEqual({ kind: 'value', value: [0, [0]] });
      subject.dispatch({ type: CommandType.SetValue, path: 'written', payload: -0 });
      checkZero('written');
      const saved = subject.exportState();
      subject.importState({ ...saved, values: { ...saved.values, imported: -0 } });
      checkZero('imported');
      const state = subject.exportState();
      expect(valuesEqual(state, JSON.parse(JSON.stringify(state)))).toBe(true);
      subject.destroy();
    });

    it('should require compile() before dispatch', () => {
      expect(() => {
        engine.dispatch({ path: 'X', type: CommandType.SetValue, payload: 1 } as SetValueCommand);
      }).toThrow('Engine not compiled');
    });

    it('should compile successfully with valid schema', () => {
      const schema: WtSchema = {
        Price: { value: 100 },
      };

      engine.compile(schema);

      expect(engine.isCompiled()).toBe(true);
      expect(engine.getBlackboard().get('Price')).toEqual({ kind: 'value', value: 100 });
    });

    it('should reject empty rules during compile', () => {
      const schema: WtSchema = {
        Total: { rule: '' },
      };

      expect(() => engine.compile(schema)).toThrow(ErrorCode.CompileInvalidSyntax);
    });

    it('should reject whitespace-only rules during compile', () => {
      const schema: WtSchema = {
        Total: { rule: '   ' },
      };

      expect(() => engine.compile(schema)).toThrow(ErrorCode.CompileInvalidSyntax);
    });

    it.each(['', '   '])('rejects blank visibility rules at every level (%j)', (rule) => {
      const field = { visibility: { rule, onHide: HiddenValueBehavior.Preserve } };
      const itemSchema = { price: field };
      expect(() => engine.compile(itemSchema)).toThrow(ErrorCode.CompileInvalidSyntax);
      expect(() => engine.compile({ items: { collection: { itemSchema } } })).toThrow(
        ErrorCode.CompileInvalidSyntax,
      );
    });

    it('rejects invalid schemas and Decimal defaults before creating adapter plugins', () => {
      const validation = new WtValidation(engine);
      const factory = vi.fn(() => ({ name: 'observer', init() {}, onDestroy() {} }));
      const compile = (schema: WtSchema) =>
        compileWithExtensions(validation, schema, { plugins: [factory] });
      expect(() => compile({ total: { rule: '1 +' } })).toThrow(
        expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }),
      );
      const price = { precision: PrecisionMode.Decimal, value: 'invalid' };
      expect(() => compile({ items: { collection: { itemSchema: { price } } } })).toThrow(
        expect.objectContaining({ code: ErrorCode.CompileInvalidMetadata }),
      );
      expect(factory).not.toHaveBeenCalled();
    });

    it('skips adapter plugin hooks during a batch and while emitting a commit', () => {
      const validation = new WtValidation(engine);
      const schema = { price: { value: 1 } };
      engine.compile(schema);
      const plugin = { name: 'observer', init: vi.fn(), onDestroy: vi.fn() };
      const compile = () => compileWithExtensions(validation, schema, { plugins: [plugin] });
      let rejection: unknown;
      engine.subscribe(() => {
        try {
          compile();
        } catch (error) {
          rejection = error;
        }
      });
      engine.batch((dispatch) => {
        expect(compile).toThrow(expect.objectContaining({ code: ErrorCode.RecompileInsideBatch }));
        dispatch({ type: CommandType.SetValue, path: 'price', payload: 2 });
      });
      expect(rejection).toMatchObject({ code: ErrorCode.ReentrantTransaction });
      expect(plugin.init).not.toHaveBeenCalled();
      expect(plugin.onDestroy).not.toHaveBeenCalled();
      expect(engine.exportState().values.price).toBe(2);
    });

    it.each([PrecisionMode.Standard, PrecisionMode.Decimal])(
      'discards staged extensions when %s evaluation throws and allows a clean retry',
      (precision) => {
        const validation = new WtValidation(engine);
        const name = 'READ_TOTAL';
        const schema = {
          total: {
            precision,
            rule: `${name}()`,
            validations: [{ rule: 'accepted', message: 'Bad total' }],
          },
        };
        const failure = new Error('evaluation failed');
        const evaluate = vi
          .fn()
          .mockImplementationOnce(() => {
            throw failure;
          })
          .mockReturnValue(7);
        const dispose = vi.fn();
        const onCompile = vi.fn();
        const options: AdapterCompileOptions = {
          functions: [{ name, arity: { kind: ArityKind.Exact, count: 0 }, evaluate }],
          validators: [[' accepted ', () => false]],
          plugins: [() => ({ name: 'observer', init() {}, onCompile, onDestroy: dispose })],
        };
        const statuses: boolean[] = [];
        engine.subscribeToCompiles(() => statuses.push(validation.validateField('total').valid));
        expect(() => compileWithExtensions(validation, schema, options)).toThrow(failure);
        expect(engine.isCompiled()).toBe(false);
        expect(engine.getFunctionRegistry().get(name)).toBeUndefined();
        expect(engine.getFunctionRegistry().isFrozen()).toBe(false);
        expect(validation.hasValidator('accepted')).toBe(false);
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(onCompile).not.toHaveBeenCalled();
        expect(statuses).toEqual([]);

        compileWithExtensions(validation, schema, options);
        expect(statuses).toEqual([false]);
        expect(onCompile).toHaveBeenCalledTimes(1);
        expect(evaluate).toHaveBeenCalledTimes(2);
        expect(engine.getFunctionRegistry().get(name)).toBeDefined();
        expect(engine.getFunctionRegistry().isFrozen()).toBe(true);
        expect(validation.hasValidator('accepted')).toBe(true);
      },
    );

    it('uses custom registry semantics during compilation and rolls back partial registration', () => {
      const backing = FunctionRegistry.createWithBuiltins();
      const registry: IFunctionRegistry = {
        get: (name) => backing.get(name.toUpperCase()),
        isFrozen: () => backing.isFrozen(),
        freeze: () => backing.freeze(),
        register: (def) => backing.register({ ...def, name: def.name.toUpperCase() }),
        registerFunction: (name, ...args) => backing.registerFunction(name.toUpperCase(), ...args),
        captureRegistrationRollback: () => backing.captureRegistrationRollback(),
      };
      const subject = new WtEngine({ registry });
      const validation = new WtValidation(subject);
      const fn = {
        name: 'result',
        arity: { kind: ArityKind.Exact, count: 0 },
        evaluate: () => 7,
      } as const;
      const schema = { total: { rule: 'RESULT()' } };
      expect(() =>
        compileWithExtensions(validation, schema, {
          functions: [fn, { ...fn, name: 'RESULT' }],
        }),
      ).toThrow(expect.objectContaining({ code: ErrorCode.DuplicateFunction }));
      expect(registry.get(fn.name)).toBeUndefined();
      const undo = backing.captureRegistrationRollback();
      compileWithExtensions(validation, schema, { functions: [fn] });
      expect(subject.exportState().values.total).toBe(7);
      undo();
      expect(registry.get(fn.name)).toBeDefined();
      subject.destroy();
    });

    it('cleans up only new plugins if a later factory fails and preserves the original error', () => {
      const validation = new WtValidation(engine);
      const prior = { name: 'prior', init() {}, onDestroy: vi.fn(), onCompile: vi.fn() };
      engine.registerPlugin(prior);
      const failure = new Error('factory failed');
      const dispose = vi.fn(() => {
        throw new Error('cleanup failed');
      });
      const logger = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        expect(() =>
          compileWithExtensions(
            validation,
            {},
            {
              plugins: [
                { name: 'first', init() {}, onDestroy: dispose },
                () => {
                  throw failure;
                },
              ],
            },
          ),
        ).toThrow(failure);
        expect(dispose).toHaveBeenCalledTimes(1);
        expect(prior.onDestroy).not.toHaveBeenCalled();
        engine.compile({});
        expect(prior.onCompile).toHaveBeenCalledTimes(1);
      } finally {
        logger.mockRestore();
      }
    });

    it('should freeze registry on compile', () => {
      const schema: WtSchema = { Price: { value: 100 } };
      engine.compile(schema);

      expect(engine.getFunctionRegistry().isFrozen()).toBe(true);
    });

    it('should return a frozen read-only function registry view even before compile', () => {
      const view = engine.getFunctionRegistry();
      expect(Object.isFrozen(view)).toBe(true);
      expect(view.isFrozen()).toBe(false);
      const absDef = view.get(FunctionName.Abs);
      expect(absDef).toBeDefined();
      expect(Object.isFrozen(absDef)).toBe(true);
      expect(Object.isFrozen(absDef?.arity)).toBe(true);
      expect('register' in view).toBe(false);
      expect('registerFunction' in view).toBe(false);
      expect('freeze' in view).toBe(false);
      expect(engine.getFunctionRegistry()).toBe(view);

      engine.compile({ Price: { value: 100 } });
      expect(view.isFrozen()).toBe(true);
    });

    it('should leave function registry unfrozen when initial compile fails collection limits', () => {
      const bounded = new WtEngine({ maxCollectionRows: 1 });
      try {
        let caught: unknown;
        try {
          bounded.compile({
            items: { collection: { itemSchema: { qty: { value: 1 } } } },
            'items[0].qty': { value: 1 },
            'items[1].qty': { value: 2 },
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toMatchObject({ code: ErrorCode.CollectionLimitExceeded });

        expect(bounded.isCompiled()).toBe(false);
        expect(bounded.getFunctionRegistry().isFrozen()).toBe(false);

        bounded.registerFunction(
          'ADD_TEN',
          { kind: ArityKind.Exact, count: 1 },
          ([value]) => Number(value) + 10,
        );
        bounded.compile({
          base: { value: 5 },
          out: { rule: 'ADD_TEN(base)' },
        });
        expect(bounded.getFunctionRegistry().isFrozen()).toBe(true);
        expect(bounded.getBlackboard().get('out')).toEqual({ kind: 'value', value: 15 });
      } finally {
        bounded.destroy();
      }
    });

    it('should deeply freeze ValueNode entries returned by ReadonlyBlackboard get() and snapshot()', () => {
      engine.compile({
        tags: { value: ['alpha', 'beta'] },
        broken: { rule: '1 / 0' },
      });

      const tagsNode = engine.getBlackboard().get('tags');
      expect(tagsNode?.kind).toBe('value');
      expect(Object.isFrozen(tagsNode)).toBe(true);
      if (tagsNode?.kind === 'value') {
        expect(Object.isFrozen(tagsNode.value)).toBe(true);
      }

      const snapshot = engine.getBlackboard().snapshot();
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(Object.isFrozen(snapshot['tags'])).toBe(true);
      const brokenNode = snapshot['broken'];
      expect(brokenNode?.kind).toBe('error');
      expect(Object.isFrozen(brokenNode)).toBe(true);
      if (brokenNode?.kind === 'error') {
        expect(Object.isFrozen(brokenNode.error)).toBe(true);
        if (brokenNode.error.dependencyChain !== undefined) {
          expect(Object.isFrozen(brokenNode.error.dependencyChain)).toBe(true);
        }
      }
    });
  });

  describe('custom functions', () => {
    it('should register and evaluate a raw-value custom function', () => {
      engine.registerFunction(
        'DOUBLE_SUM',
        { kind: ArityKind.Variadic, min: 1 },
        (args) => args.reduce<number>((sum, value) => sum + Number(value), 0) * 2,
      );

      engine.compile({
        A: { value: 10 },
        B: { value: 20 },
        Result: { rule: 'DOUBLE_SUM(A, B)' },
      });

      expect(engine.getBlackboard().get('Result')).toEqual({ kind: 'value', value: 60 });
    });

    it('should register a custom function with explicit arity', () => {
      engine.registerFunction(
        'DOUBLE',
        { kind: ArityKind.Exact, count: 1 },
        ([value]) => Number(value) * 2,
      );

      engine.compile({
        A: { value: 10 },
        Result: { rule: 'DOUBLE(A)' },
      });

      expect(engine.getBlackboard().get('Result')).toEqual({ kind: 'value', value: 20 });
    });

    it('should store custom function errors as value-node errors', () => {
      engine.registerFunction('REQUIRE_NUMBER', { kind: ArityKind.Exact, count: 1 }, ([value]) => {
        if (typeof value !== 'number') {
          return {
            ok: false,
            error: {
              code: ErrorCode.EvalTypeMismatch,
              message: `Expected number, got ${typeof value}`,
            },
          };
        }

        return value;
      });

      engine.compile({
        A: { value: 'bad' },
        Result: { rule: 'REQUIRE_NUMBER(A)' },
      });

      expect(engine.getBlackboard().get('Result')).toEqual({
        kind: 'error',
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: 'Expected number, got string',
          path: 'Result',
          phase: EvalPhase.Evaluate,
          dependencyChain: ['Result'],
        },
      });
    });

    it('should reject custom function registration after compile', () => {
      engine.compile({ A: { value: 1 } });

      expect(() =>
        engine.registerFunction('LATE', { kind: ArityKind.Exact, count: 0 }, () => 1),
      ).toThrow('registry is frozen');
    });
  });

  describe('dispatch', () => {
    beforeEach(() => {
      engine.compile({
        Price: { value: 100 },
        Tax: { value: 0.1 },
      });
    });

    it('should dispatch SET_VALUE and return ChangeSet', () => {
      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      expect(changeSet.changes['Price']).toBe(200);
      expect(changeSet.transactionId).toBeDefined();
      expect(changeSet.timestamp).toBeDefined();
    });

    it('should dispatch DELETE and track in deletedPaths', () => {
      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Delete,
      } as DeleteCommand);

      expect(changeSet.deletedPaths).toContain('Price');
      expect(engine.getBlackboard().get('Price')).toBeUndefined();
    });

    it('should recompute dependents against DELETE as a missing runtime value', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        Price: { value: 100 },
        Total: { rule: 'Price + 1' },
      });

      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Delete,
      } as DeleteCommand);

      expect(changeSet.deletedPaths).toContain('Price');
      expect(changeSet.errors['Total']?.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
      expect(engine.getBlackboard().get('Total')?.kind).toBe('error');
    });

    it('should recompute dependents against RESET DELETE as a missing runtime value', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        Price: { value: 100 },
        Total: { rule: 'Price + 1' },
      });
      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Reset,
        payload: { scope: ResetScope.Path, mode: ResetMode.Delete },
      } as ResetCommand);

      expect(changeSet.deletedPaths).toContain('Price');
      expect(changeSet.errors['Total']?.code).toBe(ErrorCode.EvalUndefinedRuntimeValue);
      expect(engine.getBlackboard().get('Total')?.kind).toBe('error');
    });

    it('should recompute dependents against RESET TO_SCHEMA_DEFAULT pending values', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        Price: { value: 100 },
        Total: { rule: 'Price + 1' },
      });
      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.Reset,
        payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
      } as ResetCommand);

      expect(changeSet.changes['Price']).toBe(100);
      expect(changeSet.changes['Total']).toBe(101);
      expect(engine.getBlackboard().get('Total')).toEqual({ kind: 'value', value: 101 });
    });

    it('should include origin in command', () => {
      const changeSet = engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
        origin: CommandOrigin.User,
      } as SetValueCommand);

      expect(changeSet.changes['Price']).toBe(200);
    });
  });

  describe('batch', () => {
    beforeEach(() => {
      engine.compile({
        A: { value: 1 },
        B: { value: 2 },
        C: { value: 3 },
      });
    });

    it('should execute multiple commands in one transaction', () => {
      const changeSet = engine.batch((dispatch) => {
        dispatch({ path: 'A', type: CommandType.SetValue, payload: 10 } as SetValueCommand);
        dispatch({ path: 'B', type: CommandType.SetValue, payload: 20 } as SetValueCommand);
        dispatch({ path: 'C', type: CommandType.SetValue, payload: 30 } as SetValueCommand);
      });

      expect(Object.keys(changeSet.changes)).toHaveLength(3);
      expect(changeSet.changes['A']).toBe(10);
      expect(changeSet.changes['B']).toBe(20);
      expect(changeSet.changes['C']).toBe(30);
    });

    it('should emit only one ChangeSet for batch', () => {
      const listener = vi.fn();
      engine.subscribe(listener);

      engine.batch((dispatch) => {
        dispatch({ path: 'A', type: CommandType.SetValue, payload: 10 } as SetValueCommand);
        dispatch({ path: 'B', type: CommandType.SetValue, payload: 20 } as SetValueCommand);
      });

      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should rollback on error', () => {
      // Setup initial state
      expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({ path: 'A', type: CommandType.SetValue, payload: 999 } as SetValueCommand);
          // Simulate an error by throwing
          throw new Error('Intentional error');
        });
      }).toThrow('Intentional error');

      // Should rollback - A unchanged
      expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
    });

    it('should rollback derived recomputations on error', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        C: { rule: 'A + 2' },
      });

      expect(engine.getBlackboard().get('C')).toEqual({ kind: 'value', value: 3 });

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({ path: 'A', type: CommandType.SetValue, payload: 10 } as SetValueCommand);
          throw new Error('Intentional error');
        });
      }).toThrow('Intentional error');

      expect(engine.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
      expect(engine.getBlackboard().get('C')).toEqual({ kind: 'value', value: 3 });
    });
  });

  describe('subscribe', () => {
    beforeEach(() => {
      engine.compile({ Price: { value: 100 } });
    });

    it('should notify listeners on dispatch', () => {
      const listener = vi.fn();
      engine.subscribe(listener);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith(
        expect.objectContaining({
          changes: expect.objectContaining({ Price: 200 }),
        }),
      );
    });

    it('should support multiple listeners', () => {
      const listener1 = vi.fn();
      const listener2 = vi.fn();

      engine.subscribe(listener1);
      engine.subscribe(listener2);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);

      expect(listener1).toHaveBeenCalledTimes(1);
      expect(listener2).toHaveBeenCalledTimes(1);
    });

    it('should support unsubscribe', () => {
      const listener = vi.fn();
      const unsubscribe = engine.subscribe(listener);

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 200,
      } as SetValueCommand);
      expect(listener).toHaveBeenCalledTimes(1);

      unsubscribe();

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 300,
      } as SetValueCommand);
      expect(listener).toHaveBeenCalledTimes(1); // Still 1, not 2
    });

    it('should handle listener errors gracefully', () => {
      const errorListener = vi.fn(() => {
        throw new Error('Listener error');
      });
      const goodListener = vi.fn();

      engine.subscribe(errorListener);
      engine.subscribe(goodListener);

      // Should not throw
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.SetValue,
          payload: 200,
        } as SetValueCommand);
      }).not.toThrow();

      expect(goodListener).toHaveBeenCalled(); // Good listener still called
    });
  });

  describe('PATCH_METADATA validation', () => {
    beforeEach(() => {
      engine.compile({ Price: { value: 100 } });
    });

    it('should reject PATCH_METADATA with empty rule', () => {
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { rule: '' },
        } as PatchMetadataCommand);
      }).toThrow('Invalid PATCH_METADATA');
    });

    it('should accept PATCH_METADATA with valid rule', () => {
      // This should not throw (rule is valid)
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { rule: 'Tax * 2' },
        } as PatchMetadataCommand);
      }).not.toThrow();
    });

    it('should replace old dependencies when rule changes', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        B: { value: 10 },
        X: { rule: 'A' },
      });

      const patchResult = engine.dispatch({
        path: 'X',
        type: CommandType.PatchMetadata,
        payload: { rule: 'B' },
      } as PatchMetadataCommand);

      expect(patchResult.changes['X']).toBe(10);

      const aChange = engine.dispatch({
        path: 'A',
        type: CommandType.SetValue,
        payload: 99,
      } as SetValueCommand);

      expect(aChange.changes['A']).toBe(99);
      expect(aChange.changes['X']).toBeUndefined();
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 10 });

      const bChange = engine.dispatch({
        path: 'B',
        type: CommandType.SetValue,
        payload: 7,
      } as SetValueCommand);

      expect(bChange.changes['X']).toBe(7);
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 7 });
    });

    it('should deep-clone array defaults in getSchema() so external mutation cannot mutate engine internals', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        tags: { value: ['alpha', 'beta'] },
      });

      const exportedSchema = engine.getSchema();
      const exportedTags = exportedSchema['tags']?.value;
      expect(Array.isArray(exportedTags)).toBe(true);
      (exportedTags as string[]).push('mutated');

      expect(engine.getSchema()['tags']?.value).toEqual(['alpha', 'beta']);

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'tags',
        payload: ['changed'],
        origin: CommandOrigin.User,
      });
      engine.dispatch({
        type: CommandType.Reset,
        path: 'tags',
        payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('tags')).toEqual({
        kind: 'value',
        value: ['alpha', 'beta'],
      });
    });

    it('should rollback PATCH_METADATA side effects on batch failure', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        B: { value: 10 },
        X: { rule: 'A' },
      });

      expect(() => {
        engine.batch((dispatch) => {
          dispatch({
            path: 'X',
            type: CommandType.PatchMetadata,
            payload: { rule: 'B' },
          } as PatchMetadataCommand);
          throw new Error('Intentional error');
        });
      }).toThrow('Intentional error');

      const aChange = engine.dispatch({
        path: 'A',
        type: CommandType.SetValue,
        payload: 5,
      } as SetValueCommand);
      expect(aChange.changes['X']).toBe(5);
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 5 });

      const bChange = engine.dispatch({
        path: 'B',
        type: CommandType.SetValue,
        payload: 100,
      } as SetValueCommand);
      expect(bChange.changes['X']).toBeUndefined();
    });

    it('should reject metadata-introduced cycles and allow recovery', () => {
      engine.destroy();
      engine = new WtEngine();
      engine.compile({
        A: { value: 1 },
        B: { rule: 'A' },
        X: { rule: 'B' },
      });

      expect(() => {
        engine.dispatch({
          path: 'B',
          type: CommandType.PatchMetadata,
          payload: { rule: 'X + 1' },
        } as PatchMetadataCommand);
      }).toThrow(ErrorCode.CompileCycleDetected);

      // Rejection must leave prior state intact
      expect(engine.getBlackboard().get('B')).toEqual({ kind: 'value', value: 1 });
      expect(engine.getBlackboard().get('X')).toEqual({ kind: 'value', value: 1 });

      // Engine should continue processing new transactions
      const postRejection = engine.dispatch({
        path: 'A',
        type: CommandType.SetValue,
        payload: 2,
      } as SetValueCommand);
      expect(postRejection.changes['B']).toBe(2);
      expect(postRejection.changes['X']).toBe(2);

      // Metadata correction should succeed and unlock new dependency shape
      const correction = engine.dispatch({
        path: 'B',
        type: CommandType.PatchMetadata,
        payload: { rule: 'A + 10' },
      } as PatchMetadataCommand);
      expect(correction.changes['B']).toBe(12);
      expect(correction.changes['X']).toBe(12);
    });

    it('should reject PATCH_METADATA with empty or invalid visibility rule', () => {
      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { visibility: { onHide: HiddenValueBehavior.Preserve, rule: '   ' } },
        } as PatchMetadataCommand);
      }).toThrow('Invalid PATCH_METADATA');

      expect(() => {
        engine.dispatch({
          path: 'Price',
          type: CommandType.PatchMetadata,
          payload: { visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'Price >>>' } },
        } as PatchMetadataCommand);
      }).toThrow('Invalid PATCH_METADATA');
    });
  });

  describe('isFieldVisible and collection visibility', () => {
    it('should throw when calling isFieldVisible before compile', () => {
      expect(() => engine.isFieldVisible('Price')).toThrow('Engine not compiled');
    });

    it('should evaluate single-field and collection-item visibility with sibling short names', () => {
      engine.compile({
        items: {
          collection: {
            itemSchema: {
              unitPrice: { value: 10 },
              discount: {
                value: 0,
                visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'unitPrice >= 100' },
              },
            },
          },
        },
      });

      engine.appendItem('items', { unitPrice: 50, discount: 0 });
      engine.appendItem('items', { unitPrice: 150, discount: 10 });

      expect(engine.isFieldVisible('items[0].unitPrice')).toBe(true);
      expect(engine.isFieldVisible('items[0].discount')).toBe(false);
      expect(engine.isFieldVisible('items[1].discount')).toBe(true);

      const allVis = engine.evaluateVisibility();
      expect(allVis['items[0].discount']).toBe(false);
      expect(allVis['items[1].discount']).toBe(true);
    });
  });

  describe('public snapshots', () => {
    it('should return a defensive schema copy', () => {
      engine.compile({
        Price: { value: 100, validations: [{ rule: 'value >= 0', message: 'Must be positive' }] },
      });

      const price = engine.getSchema().Price;
      const validation = price?.validations?.[0];
      if (!price || !validation) throw new Error('Expected a validated Price field');
      price.value = 999;
      validation.message = 'Mutated externally';

      const original = engine.getSchema().Price;
      expect(original?.value).toBe(100);
      expect(original?.validations?.[0]?.message).toBe('Must be positive');
      expect(engine.getBlackboard().get('Price')).toEqual({ kind: 'value', value: 100 });
    });

    it('should expose blackboard as read-only through the public engine API', () => {
      engine.compile({ Price: { value: 100 } });
      const blackboard = engine.getBlackboard() as unknown as IBlackboard;

      expect(() => blackboard.set('Price', { kind: 'value', value: 999 })).toThrow('read-only');
      expect(() => blackboard.delete('Price')).toThrow('read-only');
      expect(engine.getBlackboard().get('Price')).toEqual({ kind: 'value', value: 100 });
    });
  });

  describe('plugins', () => {
    it('initializes plugins with a read-only engine view', () => {
      const mockPlugin = {
        name: 'read-only',
        init: vi.fn(),
        onDestroy: vi.fn(),
      };

      engine.registerPlugin(mockPlugin);

      expect(mockPlugin.init).toHaveBeenCalledWith(
        expect.objectContaining({
          getValue: expect.any(Function),
          isFieldVisible: expect.any(Function),
          explain: expect.any(Function),
        }),
      );
    });

    it('cleans up plugins on destroy', () => {
      const mockPlugin = {
        name: 'cleanup',
        init: vi.fn(),
        onDestroy: vi.fn(),
      };

      engine.registerPlugin(mockPlugin);
      engine.destroy();

      expect(mockPlugin.onDestroy).toHaveBeenCalled();
    });

    it('applies derived commands inside the same transaction', () => {
      engine.compile({ Price: { value: 100 } });

      engine.registerPlugin({
        name: 'derive',
        init: () => {},
        onDestroy: () => {},
        deriveCommands: (command) =>
          command.type === CommandType.SetValue &&
          command.path === 'Price' &&
          command.payload === 10
            ? [
                {
                  type: CommandType.SetValue,
                  path: 'Price',
                  payload: 999,
                  origin: CommandOrigin.System,
                } as SetValueCommand,
              ]
            : [],
      });

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('Price')).toMatchObject({ kind: 'value', value: 999 });
    });

    it('stops derivation cycles after the pass limit', () => {
      engine.compile({ Price: { value: 100 } });

      engine.registerPlugin({
        name: 'cycle',
        init: () => {},
        onDestroy: () => {},
        deriveCommands: (command) => [command],
      });

      expect(() =>
        engine.dispatch({
          path: 'Price',
          type: CommandType.SetValue,
          payload: 10,
          origin: CommandOrigin.User,
        }),
      ).toThrow(ErrorCode.MaxDerivationPassesExceeded);
    });

    it('queues reentrant dispatch FIFO during emit up to the configured bound', () => {
      engine.compile({ Price: { value: 100 } });
      let reentrantError = '';
      let dispatches = 0;

      engine.registerPlugin({
        name: 'reentrant',
        init: () => {},
        onDestroy: () => {},
        afterTransaction: () => {
          dispatches += 1;
          if (dispatches > 1) return;
          try {
            engine.dispatch({
              path: 'Price',
              type: CommandType.SetValue,
              payload: 999,
              origin: CommandOrigin.System,
            });
          } catch (error) {
            reentrantError = error instanceof Error ? error.message : String(error);
          }
        },
      });

      engine.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(reentrantError).toBe('');
      expect(engine.getBlackboard().get('Price')).toMatchObject({ kind: 'value', value: 999 });
    });

    it('bounds the reentrant dispatch queue to avoid infinite listener loops', () => {
      const bounded = new WtEngine({ maxReentrantQueueDepth: 2 });
      bounded.compile({ Price: { value: 100 } });
      let reentrantError = '';

      bounded.registerPlugin({
        name: 'loop',
        init: () => {},
        onDestroy: () => {},
        afterTransaction: () => {
          try {
            bounded.dispatch({
              path: 'Price',
              type: CommandType.SetValue,
              payload: (() => {
                const node = bounded.getBlackboard().get('Price');
                return node?.kind === 'value' ? Number(node.value) + 1 : 1;
              })(),
              origin: CommandOrigin.System,
            });
          } catch (error) {
            reentrantError = error instanceof Error ? error.message : String(error);
          }
        },
      });

      bounded.dispatch({
        path: 'Price',
        type: CommandType.SetValue,
        payload: 10,
        origin: CommandOrigin.User,
      });
      expect(reentrantError).toBe(ErrorCode.ReentrantTransaction);
      bounded.destroy();
    });
  });

  describe('engine instance isolation', () => {
    it('should have independent blackboards', () => {
      const engine1 = new WtEngine();
      const engine2 = new WtEngine();

      engine1.compile({ A: { value: 1 } });
      engine2.compile({ B: { value: 2 } });

      expect(engine1.getBlackboard().get('A')).toEqual({ kind: 'value', value: 1 });
      expect(engine1.getBlackboard().get('B')).toBeUndefined();

      expect(engine2.getBlackboard().get('B')).toEqual({ kind: 'value', value: 2 });
      expect(engine2.getBlackboard().get('A')).toBeUndefined();

      engine1.destroy();
      engine2.destroy();
    });

    it('should have independent registries', () => {
      const engine1 = new WtEngine();
      const engine2 = new WtEngine();

      engine1.compile({});

      // Both should have built-ins
      expect(engine1.getFunctionRegistry().get(FunctionName.Abs)).toBeDefined();
      expect(engine2.getFunctionRegistry().get(FunctionName.Abs)).toBeDefined();

      engine1.destroy();
      engine2.destroy();
    });
  });

  describe('hidden value policies', () => {
    it('omit reads null in formulas while the raw value stays stored', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 100,
          visibility: { onHide: HiddenValueBehavior.Omit, rule: 'flag' },
        },
        total: { rule: 'COALESCE(amount, 0)' },
      });

      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 0 });
      expect(engine.getBlackboard().get('amount')).toMatchObject({ kind: 'value', value: 100 });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: true,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 100 });
    });

    it('evaluates decimal field visibility with decimal math', () => {
      engine.compile({
        amount: {
          value: '5',
          precision: PrecisionMode.Decimal,
          visibility: { rule: '0.1 + 0.2 == 0.3', onHide: HiddenValueBehavior.Preserve },
        },
      });

      expect(engine.isFieldVisible('amount')).toBe(true);
      expect(engine.evaluateVisibility()['amount']).toBe(true);
    });

    it('preserve keeps the raw value visible to formulas', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 100,
          visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'flag' },
        },
        total: { rule: 'COALESCE(amount, 0)' },
      });

      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 100 });
    });

    it('reset commits null on a visible to hidden transition', () => {
      engine.compile({
        flag: { value: true },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
      });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'flag',
        payload: false,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('amount')).toMatchObject({ kind: 'value', value: null });
    });

    it('does not resurrect a hidden reset field deleted in a transaction', () => {
      engine.compile({
        flag: { value: true },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
      });

      const changeSet = engine.batch((dispatch) => {
        dispatch({
          type: CommandType.SetValue,
          path: 'flag',
          payload: false,
          origin: CommandOrigin.User,
        });
        dispatch({ type: CommandType.Delete, path: 'amount', origin: CommandOrigin.User });
      });
      expect(changeSet.deletedPaths).toContain('amount');
      expect(engine.getBlackboard().get('amount')).toBeUndefined();
    });

    it('reset clears a non-null value that starts hidden on compile', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
      });

      expect(engine.getBlackboard().get('amount')).toMatchObject({ kind: 'value', value: null });
    });

    it('handles resets whose visibility depends on a computed field', () => {
      engine.compile({
        price: { value: 100 },
        qty: { value: 20 },
        subtotal: { rule: 'price * qty' },
        discountRate: {
          value: 0.1,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'subtotal > 3000' },
        },
        afterDiscount: { rule: 'COALESCE(discountRate, 0)' },
      });

      expect(engine.getBlackboard().get('discountRate')).toMatchObject({
        kind: 'value',
        value: null,
      });
      expect(engine.getBlackboard().get('afterDiscount')).toMatchObject({
        kind: 'value',
        value: 0,
      });
    });

    it('recomputes dependents after a compile time reset', () => {
      engine.compile({
        flag: { value: false },
        amount: {
          value: 50,
          visibility: { onHide: HiddenValueBehavior.Reset, rule: 'flag' },
        },
        total: { rule: 'COALESCE(amount, 0)' },
      });

      expect(engine.getBlackboard().get('total')).toMatchObject({ kind: 'value', value: 0 });
    });

    it('masks omitted hidden values behind collection row aliases', () => {
      engine.compile({
        flag: { value: false },
        items: {
          collection: {
            itemSchema: {
              enabled: { value: false },
              price: { value: 100 },
              discount: {
                value: 10,
                visibility: { onHide: HiddenValueBehavior.Omit, rule: 'enabled' },
              },
              lineTotal: { rule: 'price - COALESCE(discount, 0)' },
            },
          },
        },
      });
      engine.appendItem('items', {});

      expect(engine.getBlackboard().get('items[0].lineTotal')).toMatchObject({
        kind: 'value',
        value: 100,
      });

      engine.dispatch({
        type: CommandType.SetValue,
        path: 'items[0].enabled',
        payload: true,
        origin: CommandOrigin.User,
      });
      expect(engine.getBlackboard().get('items[0].lineTotal')).toMatchObject({
        kind: 'value',
        value: 90,
      });
    });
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
      customRegistry.registerFunction(
        'DOUBLE_IT',
        { kind: ArityKind.Exact, count: 1 },
        ([val]) => Number(val) * 2,
      );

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
