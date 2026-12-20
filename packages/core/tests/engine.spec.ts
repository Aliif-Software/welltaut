import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { attachRestoredPlugins, compileWithExtensions, type AdapterCompileOptions } from '../src/adapter';
import { CommandType, ErrorCode, EvalPhase } from '../src/constants';
import { InMemoryBlackboard } from '../src/core/blackboard';
import { WtEngine } from '../src/core/engine';
import {
  ArityKind,
  WtSchema,
  FunctionName,
  HiddenValueBehavior,
  PrecisionMode,
  SetValueCommand,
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
      expect(() => engine.compile({ items: { collection: { itemSchema } } })).toThrow(ErrorCode.CompileInvalidSyntax);
    });

    it('rejects invalid schemas and Decimal defaults before creating adapter plugins', () => {
      const validation = new WtValidation(engine);
      const factory = vi.fn(() => ({ name: 'observer', init() {}, onDestroy() {} }));
      const compile = (schema: WtSchema) => compileWithExtensions(validation, schema, { plugins: [factory] });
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

        bounded.registerFunction('ADD_TEN', { kind: ArityKind.Exact, count: 1 }, ([value]) => Number(value) + 10);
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
      engine.registerFunction('DOUBLE', { kind: ArityKind.Exact, count: 1 }, ([value]) => Number(value) * 2);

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

      expect(() => engine.registerFunction('LATE', { kind: ArityKind.Exact, count: 0 }, () => 1)).toThrow(
        'registry is frozen',
      );
    });
  });
});
