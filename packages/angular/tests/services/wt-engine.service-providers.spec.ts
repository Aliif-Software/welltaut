import '@angular/compiler';
import { computed } from '@angular/core';
import {
  ArityKind,
  AuthoringSchema,
  CommandOrigin,
  CommandType,
  WtPlugin,
  WtProtocolError,
  WtSchema,
  ErrorCode,
  FunctionName,
  FunctionRegistry,
} from '@welltaut/core';
import { assert, describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import {
  WT_SCHEMA,
  WtEngineService,
  provideWtEngine,
  provideWtFunctions,
  provideWtPlugins,
  provideWtValidators,
} from '../../src/services/wt-engine.service';
import { WtHistoryService, provideWtHistory } from '../../src/services/wt-history.service';
import { createTestInjector } from '../helpers/test-injector';

describe('WtEngineService', () => {
  let service: WtEngineService;

  beforeEach(() => {
    service = new WtEngineService();
  });

  afterEach(() => {
    service.ngOnDestroy();
  });

  it('should return factory provider definitions from provideWtEngine and auto-compile via WT_SCHEMA', () => {
    const schema: WtSchema = { x: { value: 42 }, doubled: { rule: 'x * 2' } };
    const providers = provideWtEngine(schema);
    expect(providers).toContainEqual({
      provide: WtEngineService,
      useFactory: expect.any(Function),
    });
    expect(providers).toContainEqual({ provide: WT_SCHEMA, useValue: schema });

    const injector = createTestInjector(providers);
    try {
      const provided = injector.get(WtEngineService);
      expect(provided.isCompiled()).toBe(true);
      expect(provided.getValue('x')).toBe(42);
      expect(provided.getValue('doubled')).toBe(84);
    } finally {
      injector.destroy();
    }
  });

  it('should compose provideWtHistory() with provideWtEngine() and provideWtFunctions()', () => {
    const schema: AuthoringSchema = {
      version: '1.0.0',
      fields: {
        base: { type: 'number', value: 100 },
        zakat: { type: 'computed', rule: 'DOMAIN_RATE(base)' },
      },
    };

    const injector = createTestInjector([
      ...provideWtEngine(schema),
      provideWtFunctions([
        {
          name: 'DOMAIN_RATE',
          arity: { kind: ArityKind.Exact, count: 1 },
          evaluate: ([amount]) => Number(amount) * 0.025,
        },
      ]),
      provideWtHistory(),
    ]);

    try {
      const engine = injector.get(WtEngineService);
      const history = injector.get(WtHistoryService);

      expect(engine.getValue('zakat')).toBe(2.5);
      expect(history.canUndo()).toBe(false);

      engine.setValue('base', 400);
      expect(engine.getValue('zakat')).toBe(10);
      expect(history.canUndo()).toBe(true);
      expect(history.canRedo()).toBe(false);

      expect(history.undo()).toBe(true);
      expect(engine.getValue('base')).toBe(100);
      expect(engine.getValue('zakat')).toBe(2.5);
      expect(history.canRedo()).toBe(true);

      expect(history.redo()).toBe(true);
      expect(engine.getValue('base')).toBe(400);
      expect(engine.getValue('zakat')).toBe(10);
    } finally {
      injector.destroy();
    }
  });

  it('should avoid downstream recomputation of collectionRowKeys on unrelated edits and support removeByKey', () => {
    service.compile({
      title: { value: 'Draft' },
      items: { collection: { itemSchema: { name: { value: '' } } } },
    });

    service.appendItem('items', { name: 'first' });
    service.appendItem('items', { name: 'second' });

    const rowKeys = service.collectionRowKeys('items');
    expect(service.collectionRowKeys('items')).toBe(rowKeys);
    let recomputations = 0;
    const summary = computed(() => {
      recomputations += 1;
      return rowKeys().join(',');
    });

    const initial = summary();
    expect(recomputations).toBe(1);
    const [firstKey, secondKey] = rowKeys();

    // Unrelated scalar edit must not trigger downstream recomputation
    service.setValue('title', 'Final');
    expect(summary()).toBe(initial);
    expect(recomputations).toBe(1);

    // Removing by stable key removes the exact row and recomputes once
    service.removeByKey('items', firstKey as string);
    expect(summary()).toBe(secondKey);
    expect(recomputations).toBe(2);
    expect(service.fieldPathForRowKey('items', secondKey as string, 'name')).toBe('items[1].name');
    expect(service.collectionIndices('items')).toEqual([1]);

    // Importing identical values with different rowKeys still updates cached signal
    const snapshot = service.exportState();
    assert.isOk(snapshot);
    if (snapshot.version !== 2) throw new Error('Expected a V2 export');
    service.importState({
      ...snapshot,
      rowKeys: { items: [{ key: 'items#42', index: 1 }] },
      order: { items: ['items#42'] },
    });
    expect(summary()).toBe('items#42');
    expect(recomputations).toBe(3);
  });

  it('should compose declarative DI providers for AuthoringSchema, functions, validators, and plugins', async () => {
    const authoringSchema: AuthoringSchema = {
      version: '1.0.0',
      fields: {
        policy: { type: 'text', value: 'standard', ui: { label: 'Policy' } },
        amount: {
          type: 'number',
          value: 400,
          ui: { label: 'Amount' },
          validations: [{ rule: 'evenAmount', message: 'Amount must be even' }],
        },
        due: {
          type: 'computed',
          rule: 'CALC_TAX(amount, RATE_FOR(policy))',
          ui: { label: 'Tax Due' },
        },
        auditCount: { type: 'number', value: 0 },
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0.0',
              fields: {
                amount: { type: 'number', value: 0, ui: { label: 'Item Amount' } },
              },
            },
          },
        },
      },
    };

    const auditPlugin: WtPlugin = {
      name: 'audit-counter',
      init() {},
      deriveCommands(cmd, view) {
        if (cmd.type === CommandType.SetValue && cmd.path === 'amount') {
          const prev = view.getValue('auditCount');
          const nextCount = prev?.kind === 'value' ? Number(prev.value) + 1 : 1;
          return [
            {
              type: CommandType.SetValue,
              path: 'auditCount',
              payload: nextCount,
              origin: CommandOrigin.System,
            },
          ];
        }
        return [];
      },
      onDestroy() {},
    };

    const injector = createTestInjector([
      ...provideWtEngine(authoringSchema, { schemaVersion: '1.2.0' }),
      provideWtFunctions([
        {
          name: 'CALC_TAX',
          arity: { kind: ArityKind.Exact, count: 2 },
          evaluate: ([base, rate]) => Number(base) * Number(rate),
        },
      ]),
      // Second multi-provider registration must compose without clobbering the first
      provideWtFunctions([
        {
          name: 'RATE_FOR',
          arity: { kind: ArityKind.Exact, count: 1 },
          evaluate: ([policy]) => (policy === 'reduced' ? 0.025 : 0.05),
        },
      ]),
      provideWtValidators({
        evenAmount: (val) => typeof val === 'number' && val % 2 === 0,
      }),
      provideWtPlugins([auditPlugin]),
    ]);

    try {
      const provided = injector.get(WtEngineService);
      expect(provided.isCompiled()).toBe(true);
      expect(provided.getSchemaVersion()).toBe('1.2.0');
      expect(provided.getValue('due')).toBe(20);
      expect(provided.getUiSchema()?.version).toBe('1.0.0');
      expect(provided.resolveUiField('due')?.ui?.label).toBe('Tax Due');
      expect(provided.resolveUiField('items[0].amount')?.ui?.label).toBe('Item Amount');

      provided.setValue('policy', 'reduced');
      expect(provided.getValue('due')).toBe(10);

      provided.setValue('amount', 401);
      expect(provided.getValue('auditCount')).toBe(1);
      expect(provided.getValidationResults().find((r) => r.path === 'amount')?.valid).toBe(false);
      const summary = await provided.getValidationSummary();
      expect(summary?.valid).toBe(false);
      expect(summary?.errorsByPath['amount']).toEqual(['Amount must be even']);
    } finally {
      injector.destroy();
    }
  });

  it('projects staged calculations without changing signals or publishing to changes$', () => {
    service.compile({ qty: { value: 2 }, total: { rule: 'qty * 3' } });
    const listener = vi.fn();
    const subscription = service.changes$.subscribe(listener);
    const version = service.version();
    const state = service.state();
    const total = service.withPreview(
      [{ type: CommandType.SetValue, path: 'qty', payload: 5 }],
      (view) => view.explain('total').value,
    );
    expect(total).toBe(15);
    expect(service.getValue('total')).toBe(6);
    expect(service.version()).toBe(version);
    expect(service.state()).toBe(state);
    expect(listener).not.toHaveBeenCalled();
    subscription.unsubscribe();
  });

  it('keeps a staged built-in name for a retry with an empty compile-time registry', () => {
    const arity = { kind: ArityKind.Exact, count: 1 } as const;
    service.registerFunction(FunctionName.Sum, arity, ([value]) => Number(value) * 2);
    const schema = { total: { rule: 'SUM(4)' } };
    expect(() => service.compile(schema)).toThrow(expect.objectContaining({ code: ErrorCode.DuplicateFunction }));
    const registry = new FunctionRegistry();
    service.compile(schema, { engineOptions: { registry } });
    expect(service.getValue('total')).toBe(8);
  });

  it('rejects invalid syntax before creating plugins and permits a corrected initial compile', () => {
    const raw = { name: 'observer', init: vi.fn(), onCompile: vi.fn(), onDestroy: vi.fn() };
    const factory = vi.fn(() => ({ name: 'other', init() {}, onDestroy() {} }));
    const registry = FunctionRegistry.createWithBuiltins();
    const options = { engineOptions: { registry } };
    service.registerPlugin(raw);
    service.registerPlugin(factory);
    service.registerFunction('TOTAL', { kind: ArityKind.Exact, count: 0 }, () => 7);
    const schema = (rule: string): AuthoringSchema => ({
      version: '1',
      fields: { total: { type: WtFieldType.Computed, rule } },
    });
    expect(() => service.compile(schema('1 +'), options)).toThrow(
      expect.objectContaining({ code: ErrorCode.CompileInvalidSyntax }),
    );
    expect(service.getEngine()).toBeNull();
    expect(raw.init).not.toHaveBeenCalled();
    expect(raw.onDestroy).not.toHaveBeenCalled();
    expect(factory).not.toHaveBeenCalled();
    expect(registry.get('TOTAL')).toBeUndefined();

    service.compile(schema('TOTAL()'), options);
    expect(service.getValue('total')).toBe(7);
    expect(raw.init).toHaveBeenCalledTimes(1);
    expect(raw.onCompile).toHaveBeenCalledTimes(1);
    expect(factory).toHaveBeenCalledTimes(1);
    service.ngOnDestroy();
    expect(raw.onDestroy).toHaveBeenCalledTimes(1);
  });

  it('only retires a raw plugin after Core actually tears it down', () => {
    const failure = new Error('plugin initialization failed');
    const plugin = Object.freeze({
      name: 'observer',
      init: vi.fn().mockImplementationOnce(() => {
        throw failure;
      }),
      afterTransaction: vi.fn(),
      onDestroy: vi.fn(),
    });
    service.registerPlugin(plugin);
    const schema = { amount: { value: 1 } };
    expect(() => service.compile(schema)).toThrow(failure);
    expect(plugin.onDestroy).not.toHaveBeenCalled();
    service.compile(schema);
    service.setValue('amount', 2);
    expect(plugin.afterTransaction.mock.contexts[0]).toBe(plugin);
    service.ngOnDestroy();
    expect(plugin.onDestroy).toHaveBeenCalledTimes(1);
  });

  it('rolls back staged functions if candidate evaluation fails and retries with the same registry', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const options = { engineOptions: { registry } };
    const failure = new Error('lookup failed');
    const lookup = vi
      .fn(() => 5)
      .mockImplementationOnce(() => {
        throw failure;
      });
    service.registerFunction('LOOKUP', { kind: ArityKind.Exact, count: 0 }, lookup);
    const schema = { total: { rule: 'LOOKUP()' } };
    expect(() => service.compile(schema, options)).toThrow(failure);
    expect(registry.get('LOOKUP')).toBeUndefined();
    expect(registry.isFrozen()).toBe(false);
    service.compile(schema, options);
    expect(service.getValue('total')).toBe(5);
    expect(registry.isFrozen()).toBe(true);
  });

  it('keeps a custom registry definition when replaying functions on a replacement engine', () => {
    const registry = FunctionRegistry.createWithBuiltins();
    const arity = { kind: ArityKind.Exact, count: 0 } as const;
    registry.registerFunction('RATE', arity, () => 3);
    service.registerFunction('RATE', arity, () => 2);
    service.registerFunction('BASE', arity, () => 10);
    const schema = { total: { rule: 'BASE() * RATE()' } };
    service.compile(schema);
    expect(service.getValue('total')).toBe(20);
    service.compile(schema, { engineOptions: { registry } });
    expect(service.getValue('total')).toBe(30);
  });

  it('should allow registerFunction() before compile() and throw RegistryFrozen after compile()', () => {
    service.registerFunction('TRIPLE', { kind: ArityKind.Exact, count: 1 }, ([v]) => Number(v) * 3);
    service.compile({ x: { value: 4 }, y: { rule: 'TRIPLE(x)' } });
    expect(service.getValue('y')).toBe(12);

    let caught: unknown;
    try {
      service.registerFunction('LATE', { kind: ArityKind.Exact, count: 1 }, ([v]) => v ?? null);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(WtProtocolError);
    expect((caught as WtProtocolError).code).toBe(ErrorCode.RegistryFrozen);
  });
});
