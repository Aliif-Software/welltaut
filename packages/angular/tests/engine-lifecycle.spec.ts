import '@angular/compiler';
import {
  ArityKind,
  CommandOrigin,
  CommandType,
  ErrorCode,
  FieldMetadataKey,
  FunctionName,
  FunctionRegistry,
  InMemoryBlackboard,
  PrecisionMode,
  WtProtocolError,
  type WtPlugin,
  type WtPluginFactory,
} from '@welltaut/core';
import { describe, expect, it, vi } from 'vitest';

import { WtFieldType } from '../src/constants';
import { WtEngineService } from '../src/runtime';
import { type NgWtSchema } from '../src/schema-transform';
import { createFormScope } from './helpers/form-scope';

describe('engine lifecycle', () => {
  it('rejects every extension registration after service destruction', () => {
    const service = new WtEngineService();
    service.ngOnDestroy();
    const factory = vi.fn(() => ({ name: 'late', init: () => {}, onDestroy: () => {} }));
    for (const register of [
      () => service.registerFunction('LATE', { kind: ArityKind.Exact, count: 0 }, () => 0),
      () => service.registerValidator('late', () => true),
      () => service.registerPlugin(factory),
    ]) {
      expect(register).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    }
    expect(factory).not.toHaveBeenCalled();
  });

  it('preserves live WtPlugin instances across successful and failed recompiles and completes RxJS subjects on destroy', () => {
    const service = new WtEngineService();
    const onDestroy = vi.fn();
    const plugin: WtPlugin = {
      name: 'live-plugin',
      init: () => {},
      onDestroy,
    };
    service.registerPlugin(plugin);

    const validV1: NgWtSchema = {
      version: '1.0',
      fields: { a: { type: WtFieldType.Number, value: 1 } },
    };
    const validV2: NgWtSchema = {
      version: '2.0',
      fields: { a: { type: WtFieldType.Number, value: 2 } },
    };
    const invalidSchema: NgWtSchema = {
      version: '3.0',
      fields: { bad: { type: WtFieldType.Computed, rule: 'unknownPath + 1' } },
    };

    service.compile(validV1);
    expect(onDestroy).not.toHaveBeenCalled();

    service.compile(validV2);
    expect(onDestroy).not.toHaveBeenCalled();
    expect(service.getValue('a')).toBe(2);

    expect(() => service.compile(invalidSchema)).toThrow();
    expect(onDestroy).not.toHaveBeenCalled();
    expect(service.getValue('a')).toBe(2);

    const completed = { state: false, validations: false, changes: false };
    service.state$.subscribe({ complete: () => (completed.state = true) });
    service.validations$.subscribe({ complete: () => (completed.validations = true) });
    service.changes$.subscribe({ complete: () => (completed.changes = true) });

    service.ngOnDestroy();
    expect(onDestroy).toHaveBeenCalledTimes(1);
    expect(completed).toEqual({ state: true, validations: true, changes: true });
  });

  it('preserves exact engine identity, PATCH_METADATA rules, and live plugin resources on failed factory replacement, rejects raw plugins, and swaps stateful factories losslessly', () => {
    const resources: Array<{ readonly id: number; active: boolean }> = [];
    let shouldFailInit = false;
    const pluginFactory: WtPluginFactory = () => {
      const resource = { id: resources.length + 1, active: false };
      resources.push(resource);
      return {
        name: `stateful-${resource.id}`,
        init: () => {
          if (shouldFailInit) {
            throw new Error('init boom on candidate');
          }
          resource.active = true;
        },
        onDestroy: () => {
          resource.active = false;
        },
      };
    };

    const schemaV1: NgWtSchema = {
      version: '1.0',
      fields: {
        base: { type: WtFieldType.Number, value: 1 },
        calc: { type: WtFieldType.Computed, rule: 'base * 2' },
      },
    };
    const schemaV2: NgWtSchema = {
      version: '2.0',
      fields: {
        a: { type: WtFieldType.Number, value: '0.1' },
        b: { type: WtFieldType.Number, value: '0.2' },
        sum: { type: WtFieldType.Computed, rule: 'a + b' },
      },
    };

    const service = new WtEngineService();
    service.registerPlugin(pluginFactory);
    service.compile(schemaV1, { engineOptions: { defaultPrecision: PrecisionMode.Standard } });
    const prevEngine = service.getEngine();
    expect(prevEngine).not.toBeNull();
    expect(resources[0]?.active).toBe(true);

    // Mutate runtime rule via PATCH_METADATA (calc becomes 10 instead of 2)
    service.dispatch({
      type: CommandType.PatchMetadata,
      path: 'calc',
      payload: { [FieldMetadataKey.Rule]: 'base * 10' },
      origin: CommandOrigin.System,
    });
    expect(service.getValue('calc')).toBe(10);

    const compileListener = vi.fn();
    service.onCompile(compileListener);

    // Failed candidate init() must preserve exact live engine, patched rule, and resource
    shouldFailInit = true;
    expect(() =>
      service.compile(schemaV2, { engineOptions: { defaultPrecision: PrecisionMode.Decimal } }),
    ).toThrow('init boom on candidate');
    expect(service.getEngine()).toBe(prevEngine);
    expect(service.getValue('calc')).toBe(10);
    expect(compileListener).not.toHaveBeenCalled();
    expect(resources[0]?.active).toBe(true);
    expect(resources[1]?.active).toBe(false);

    // Successful replacement creates distinct active resource and destroys only the old one
    shouldFailInit = false;
    service.compile(schemaV2, { engineOptions: { defaultPrecision: PrecisionMode.Decimal } });
    expect(service.getEngine()).not.toBe(prevEngine);
    expect(service.getValue('sum')).toBe('0.3');
    expect(compileListener).toHaveBeenCalledTimes(1);
    expect(resources[0]?.active).toBe(false);
    expect(resources[2]?.active).toBe(true);

    // Raw WtPlugin instance blocks live engineOptions replacement with InvalidCommand
    const rawResource = { active: false };
    const rawService = new WtEngineService();
    rawService.registerPlugin({
      name: 'raw-plugin',
      init: () => {
        rawResource.active = true;
      },
      onDestroy: () => {
        rawResource.active = false;
      },
    });
    rawService.compile(schemaV1, { engineOptions: { defaultPrecision: PrecisionMode.Standard } });
    const rawEngineBefore = rawService.getEngine();
    let caught: unknown;
    try {
      rawService.compile(schemaV2, { engineOptions: { defaultPrecision: PrecisionMode.Decimal } });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WtProtocolError);
    expect((caught as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
    expect(rawService.getEngine()).toBe(rawEngineBefore);
    expect(rawResource.active).toBe(true);
  });

  it('normalizes trimmed validator keys on engineOptions replacement and rejects blank pre-compile names', () => {
    const scope = createFormScope();
    const { engineService } = scope;
    expect(() => engineService.registerValidator('   ', () => true)).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidValidatorName }),
    );
    engineService.registerValidator('iban', (v) => v === 'v1');
    engineService.registerValidator(' iban ', (v) => v === 'v2');
    engineService.registerValidator('iban', (v) => v === 'v3');

    const schema = {
      account: { value: 'v3', validations: [{ rule: 'iban', message: 'bad iban' }] },
    };
    engineService.compile(schema);
    expect(engineService.validateField('account')?.valid).toBe(true);

    engineService.compile(schema, {
      engineOptions: { defaultPrecision: PrecisionMode.Decimal, logger: {} },
    });
    expect(engineService.validateField('account')?.valid).toBe(true);
    engineService.setValue('account', 'v2');
    expect(engineService.validateField('account')?.valid).toBe(false);

    engineService.ngOnDestroy();
    expect(() => engineService.compile(schema)).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
  });

  it('enforces RecompileInsideBatch and ReentrantTransaction on live engineOptions replacement', () => {
    const scope = createFormScope();
    const { engineService } = scope;
    const schema = { x: { value: 1 } };
    engineService.compile(schema, { engineOptions: { logger: {} } });

    let batchError: unknown;
    try {
      engineService.batch(() => {
        engineService.compile(schema, {
          engineOptions: { defaultPrecision: PrecisionMode.Decimal, logger: {} },
        });
      });
    } catch (error) {
      batchError = error;
    }
    expect(batchError).toBeInstanceOf(WtProtocolError);
    expect((batchError as WtProtocolError).code).toBe(ErrorCode.RecompileInsideBatch);

    let emitError: unknown;
    const unsub = engineService.getEngine()?.subscribe(() => {
      try {
        engineService.compile(schema, {
          engineOptions: { defaultPrecision: PrecisionMode.Decimal, logger: {} },
        });
      } catch (error) {
        emitError = error;
      }
    });
    engineService.setValue('x', 2);
    unsub?.();
    expect(emitError).toBeInstanceOf(WtProtocolError);
    expect((emitError as WtProtocolError).code).toBe(ErrorCode.ReentrantTransaction);
    scope.destroy();
  });

  it('checks built-in names against the registry chosen at compile time', () => {
    const service = new WtEngineService();
    const registry = new FunctionRegistry();
    const arity = { kind: ArityKind.Exact, count: 1 } as const;
    service.registerFunction(FunctionName.Sum, arity, ([value]) => Number(value) + 7);
    service.compile({ total: { rule: 'SUM(3)' } }, { engineOptions: { registry } });
    expect(service.getValue('total')).toBe(10);
    expect(registry.isFrozen()).toBe(true);
    service.ngOnDestroy();
  });

  it('rejects default registry collisions before creating plugins and lets the caller retry', () => {
    const service = new WtEngineService();
    const factory = vi.fn(() => ({ name: 'observer', init: vi.fn(), onDestroy: vi.fn() }));
    const arity = { kind: ArityKind.Exact, count: 1 } as const;
    service.registerPlugin(factory);
    service.registerFunction(FunctionName.Sum, arity, () => 7);
    const schema = { total: { rule: 'SUM(3)' } };
    expect(() => service.compile(schema)).toThrowError(
      expect.objectContaining({ code: ErrorCode.DuplicateFunction }),
    );
    expect(service.getEngine()).toBeNull();
    expect(factory).not.toHaveBeenCalled();
    const registry = new FunctionRegistry();
    registry.registerFunction(FunctionName.Sum, arity, () => 42);
    service.compile(schema, { engineOptions: { registry } });
    expect(service.getValue('total')).toBe(42);
    expect(factory).toHaveBeenCalledTimes(1);
    service.ngOnDestroy();
  });

  it('rejects duplicate pre-compile functions, destroyed raw plugins after failed compile, and reused blackboard/registry on swap', () => {
    const preScope = createFormScope();
    const { engineService } = preScope;
    engineService.registerFunction('MY_FN', { kind: ArityKind.Exact, count: 1 }, ([v]) => v ?? 0);
    expect(() =>
      engineService.registerFunction('MY_FN', { kind: ArityKind.Exact, count: 1 }, ([v]) => v ?? 1),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.DuplicateFunction }));
    const custom = new WtEngineService();
    custom.registerFunction(FunctionName.Sum, { kind: ArityKind.Exact, count: 1 }, () => 1);
    expect(() =>
      custom.registerFunction(
        FunctionName.Sum,
        { kind: ArityKind.Exact, count: 1 },
        ([v]) => v ?? 0,
      ),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.DuplicateFunction }));
    custom.ngOnDestroy();

    const rawInit = vi.fn();
    const rawDestroy = vi.fn();
    engineService.registerPlugin({
      name: 'raw-once',
      init: rawInit,
      onDestroy: rawDestroy,
    });
    expect(() =>
      engineService.compile({ a: { rule: 'b + 1' }, b: { rule: 'a + 1' } }),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.CompileCycleDetected }));
    expect(rawInit).not.toHaveBeenCalled();
    expect(rawDestroy).not.toHaveBeenCalled();

    // Only a failure after initialization can render the raw plugin unusable.
    const failure = new Error('second plugin failed');
    engineService.registerPlugin(() => {
      throw failure;
    });
    expect(() => engineService.compile({ a: { value: 1 } })).toThrow(failure);
    expect(rawInit).toHaveBeenCalledTimes(1);
    expect(rawDestroy).toHaveBeenCalledTimes(1);
    expect(() => engineService.compile({ a: { value: 1 } })).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(rawInit).toHaveBeenCalledTimes(1);
    preScope.destroy();

    const bbScope = createFormScope();
    const sharedBlackboard = new InMemoryBlackboard();
    bbScope.engineService.compile(
      { x: { value: 10 } },
      { engineOptions: { blackboard: sharedBlackboard, logger: {} } },
    );
    const liveBbEngine = bbScope.engineService.getEngine();
    expect(() =>
      bbScope.engineService.compile(
        { x: { value: 10 } },
        {
          engineOptions: {
            blackboard: sharedBlackboard,
            defaultPrecision: PrecisionMode.Decimal,
            logger: {},
          },
        },
      ),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    expect(bbScope.engineService.getEngine()).toBe(liveBbEngine);
    expect(bbScope.engineService.getValue('x')).toBe(10);
    bbScope.destroy();

    const regScope = createFormScope();
    const sharedRegistry = FunctionRegistry.createWithBuiltins();
    regScope.engineService.compile(
      { x: { value: 10 } },
      { engineOptions: { registry: sharedRegistry, logger: {} } },
    );
    expect(() =>
      regScope.engineService.compile(
        { x: { value: 10 } },
        {
          engineOptions: {
            registry: sharedRegistry,
            defaultPrecision: PrecisionMode.Decimal,
            logger: {},
          },
        },
      ),
    ).toThrowError(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
    regScope.destroy();
  });
});
