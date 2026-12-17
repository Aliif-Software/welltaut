import '@angular/compiler';
import { computed, signal } from '@angular/core';
import {
  type ActionCommand,
  ArityKind,
  AsyncValidationService,
  AuthoringSchema,
  ChangeSet,
  CommandOrigin,
  CommandType,
  WtPlugin,
  WtProtocolError,
  WtSchema,
  ErrorCode,
  EngineHistory,
  ExportedEngineState,
  FunctionName,
  FunctionRegistry,
  importStructuredData,
  toStructuredData,
  HiddenValueBehavior,
  PrecisionMode,
  TimeZone,
  ValidationResult,
} from '@welltaut/core';
import { assert, describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import { WtFieldType } from '../../src/constants';
import { createWtNumericEditor } from '../../src/numeric-editor';
import {
  WT_SCHEMA,
  WtEngineService,
  provideWtEngine,
  provideWtEngineOptions,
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

  it('publishes matcher diagnostics and recovery through the validation status signal', () => {
    service.compile({
      source: { value: '[' },
      result: { rule: "MATCH('a', source)" },
      code: { value: 'a', validations: [{ rule: 'MATCH(code, source)', message: 'Unmatched' }] },
    });
    const status = service.selectValidationStatus();
    expect(status()?.evaluationErrors.result?.patternProblem).toBe('syntax');
    service.setValue('source', '(?=a)');
    expect(status()?.evaluationErrors.result?.patternProblem).toBe('unsupported');
    expect(service.validateField('code')?.errors).toMatchObject([
      { code: ErrorCode.EvalInvalidArgument, message: expect.stringContaining('unsupported') },
    ]);
    service.setValue('source', 'a');
    expect(status()?.evaluationErrors).toEqual({});
    expect(service.validateField('code')?.valid).toBe(true);
  });

  it('should start in an uncompiled state and guard methods before compile()', () => {
    expect(service.isCompiled()).toBe(false);
    expect(service.getBlackboard()).toBeNull();
    expect(service.getState()).toEqual({});
    expect(service.getSchema()).toEqual({});
    expect(service.getValue('any')).toBeUndefined();
    expect(service.validateAll()).toEqual([]);
    expect(service.validateField('any')).toBeUndefined();
    expect(service.validateFieldValue('any', 123)).toEqual({
      path: 'any',
      valid: true,
      errors: [],
      warnings: [],
    });
    expect(service.explain('any')).toBeNull();
    expect(service.exportState()).toBeNull();
    expect(service.getEngine()).toBeNull();

    expect(() => service.setValue('a', 1)).toThrow('Engine not compiled. Call compile() first.');
    expect(() => service.batch(() => {})).toThrow('Engine not compiled. Call compile() first.');
    expect(() => service.appendItem('items')).toThrow('Engine not compiled. Call compile() first.');
    expect(() => service.removeItem('items', 0)).toThrow(
      'Engine not compiled. Call compile() first.',
    );
    expect(() => service.evaluateVisibility()).toThrow(
      'Engine not compiled. Call compile() first.',
    );
    expect(() => service.isFieldVisible('a')).toThrow('Engine not compiled. Call compile() first.');
    expect(() => service.importState({ values: {} } as unknown as ExportedEngineState)).toThrow(
      'Engine not compiled. Call compile() first.',
    );
  });

  it('should compile schema, expose values, and update computed fields via setValue and batch', () => {
    const schema: WtSchema = {
      price: { value: 100 },
      qty: { value: 2 },
      total: { rule: 'price * qty' },
    };

    service.compile(schema);

    expect(service.isCompiled()).toBe(true);
    expect(service.getBlackboard()).not.toBeNull();
    expect(service.getEngine()).not.toBeNull();
    expect(Object.keys(service.getSchema())).toEqual(['price', 'qty', 'total']);
    expect(service.getValue('price')).toBe(100);
    expect(service.getValue('qty')).toBe(2);
    expect(service.getValue('total')).toBe(200);

    service.setValue('price', 150);
    expect(service.getValue('price')).toBe(150);
    expect(service.getValue('total')).toBe(300);

    service.batch((dispatch) => {
      dispatch({ type: 'SET_VALUE', path: 'price', payload: 50 });
      dispatch({ type: 'SET_VALUE', path: 'qty', payload: 4 });
    });
    expect(service.getValue('total')).toBe(200);
  });

  it('shares an immutable batch result with changes$ observers', () => {
    service.compile({ qty: { value: 1 } });
    let changed: boolean | undefined;
    const first = service.changes$.subscribe((change) => {
      changed = Reflect.set(change.changes, 'qty', 99);
    });
    const seen: ChangeSet[] = [];
    const second = service.changes$.subscribe((change) => seen.push(change));
    service.batch((dispatch) => dispatch({ type: CommandType.SetValue, path: 'qty', payload: 2 }));
    expect(changed).toBe(false);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.changes.qty).toBe(2);
    expect(service.getValue('qty')).toBe(2);
    first.unsubscribe();
    second.unsubscribe();
  });

  it('rejects async batches and publishes neither side of the await', async () => {
    service.compile({ x: { value: 1 } });
    const version = service.version();
    const change = vi.fn();
    const subscription = service.changes$.subscribe(change);
    const write = { type: CommandType.SetValue, path: 'x', payload: 2 } as const;
    let lateError: unknown;
    // A void-typed callback can hide its promise from TypeScript.
    const callback: (dispatch: (command: ActionCommand) => void) => void = async (dispatch) => {
      dispatch(write);
      await Promise.resolve();
      try {
        dispatch(write);
      } catch (error) {
        lateError = error;
      }
    };
    expect(() => service.batch(callback)).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    await Promise.resolve();
    expect(lateError).toMatchObject({ code: ErrorCode.NoActiveTransaction });
    expect(service.getValue('x')).toBe(1);
    expect(service.version()).toBe(version);
    expect(change).not.toHaveBeenCalled();
    subscription.unsubscribe();
  });

  it('rejects a retained dispatcher during a later batch', () => {
    service.compile({ x: { value: 1 } });
    let stale: ((command: ActionCommand) => void) | undefined;
    service.batch((dispatch) => {
      stale = dispatch;
    });
    service.batch(() => {
      expect(() => stale?.({ type: CommandType.SetValue, path: 'x', payload: 2 })).toThrow(
        expect.objectContaining({ code: ErrorCode.NoActiveTransaction }),
      );
    });
    expect(service.getValue('x')).toBe(1);
  });

  it('should stream state$, changes$, and validations$ reactively', () => {
    const states: Array<Record<string, unknown>> = [];
    const changes: ChangeSet[] = [];
    const validations: Array<readonly ValidationResult[]> = [];

    const sub1 = service.state$.subscribe((s) => states.push(s));
    const sub2 = service.changes$.subscribe((c) => changes.push(c));
    const sub3 = service.validations$.subscribe((v) => validations.push(v));

    service.compile({
      qty: {
        value: 0,
        validations: [{ rule: 'value > 0', message: 'Qty must be positive' }],
      },
    });

    // Initial validation pass marks qty=0 invalid
    expect(validations.at(-1)?.[0]?.valid).toBe(false);

    service.setValue('qty', 5);

    expect(changes.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(changes.at(-1))).toContain('qty');
    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(validations.at(-1)?.[0]?.valid).toBe(true);

    sub1.unsubscribe();
    sub2.unsubscribe();
    sub3.unsubscribe();
  });

  it('should evaluate visibility and single-field visibility via evaluateVisibility and isFieldVisible', () => {
    service.compile({
      subtotal: { value: 500 },
      discountRate: {
        value: 0,
        visibility: { onHide: HiddenValueBehavior.Preserve, rule: 'subtotal > 1000' },
      },
      alwaysShown: { value: 'yes' },
    });

    expect(service.evaluateVisibility()['discountRate']).toBe(false);
    expect(service.isFieldVisible('discountRate')).toBe(false);
    expect(service.isFieldVisible('alwaysShown')).toBe(true);

    service.setValue('subtotal', 1500);
    expect(service.evaluateVisibility()['discountRate']).toBe(true);
    expect(service.isFieldVisible('discountRate')).toBe(true);
  });

  it('should handle appendItem, removeItem, and validateAll() cleanly after removal', () => {
    service.compile({
      items: {
        collection: {
          itemSchema: {
            description: {
              value: '',
              validations: [{ rule: 'required', message: 'Description required' }],
            },
            qty: {
              value: 1,
              validations: [{ rule: 'value > 0', message: 'Qty > 0' }],
            },
            price: { value: 10 },
            lineTotal: { rule: 'qty * price' },
          },
        },
      },
      subtotal: { rule: 'SUM(items[*].lineTotal)' },
    });

    service.appendItem('items', { description: 'Item A', qty: 2, price: 50 });
    service.appendItem('items', { description: '', qty: 0, price: 25 });

    expect(service.getValue('subtotal')).toBe(100);
    const beforeRemoval = service.validateAll();
    expect(beforeRemoval.some((r) => r.path === 'items[1].qty' && !r.valid)).toBe(true);

    service.removeItem('items', 1);
    expect(service.getValue('items[1].qty')).toBeUndefined();

    const afterRemoval = service.validateAll();
    expect(afterRemoval.some((r) => r.path.startsWith('items[1]'))).toBe(false);
    expect(afterRemoval.every((r) => r.valid)).toBe(true);
  });

  it('should support explain, exportState, and importState round-trip', () => {
    const schema: WtSchema = {
      a: { value: 10 },
      b: { value: 20 },
      sum: { rule: 'a + b' },
      items: {
        collection: {
          itemSchema: {
            val: { value: 1 },
          },
        },
      },
    };

    service.compile(schema);
    service.setValue('a', 30);
    service.appendItem('items', { val: 99 });

    const explanation = service.explain('sum');
    expect(explanation).not.toBeNull();
    expect(explanation?.value).toBe(50);
    expect(explanation?.rule).toBe('a + b');

    const exported = service.exportState();
    assert.isOk(exported);

    const restored = new WtEngineService();
    restored.compile(schema);
    restored.importState(exported);

    expect(restored.getValue('a')).toBe(30);
    expect(restored.getValue('sum')).toBe(50);
    expect(restored.getValue('items[0].val')).toBe(99);
    restored.ngOnDestroy();
  });

  it('should isolate two independent WtEngineService instances (multi-form isolation)', () => {
    const formA = new WtEngineService();
    const formB = new WtEngineService();

    const schema: WtSchema = {
      amount: { value: 10 },
      doubled: { rule: 'amount * 2' },
    };

    formA.compile(schema);
    formB.compile(schema);

    formA.setValue('amount', 250);

    expect(formA.getValue('amount')).toBe(250);
    expect(formA.getValue('doubled')).toBe(500);
    expect(formB.getValue('amount')).toBe(10);
    expect(formB.getValue('doubled')).toBe(20);

    formA.ngOnDestroy();
    formB.ngOnDestroy();
  });

  it('should expose reactive selectValue/selectNumber/selectString selectors', () => {
    service.compile({ count: { value: 2 }, label: { value: 'Acme' } });

    const count = service.selectNumber('count', -1);
    const label = service.selectString('label', 'fallback');
    const raw = service.selectValue('count');

    expect(count()).toBe(2);
    expect(label()).toBe('Acme');
    expect(raw()).toBe(2);

    service.setValue('count', 7);
    service.setValue('label', 'New');

    expect(count()).toBe(7);
    expect(label()).toBe('New');
    expect(raw()).toBe(7);
    expect(service.selectNumber('absent', 3)()).toBe(3);
    expect(service.selectString('absent', 'fallback')()).toBe('fallback');

    const path = signal('count');
    expect(service.selectNumber(path)()).toBe(7);
    path.set('absent');
    expect(service.selectNumber(path)()).toBe(0);
  });

  it('should list collection indices and clear a collection', () => {
    service.compile({ items: { collection: { itemSchema: { name: { value: '' } } } } });
    for (let i = 0; i < 3; i++) {
      service.appendItem('items', { name: `Item ${i}` });
    }

    expect(service.collectionIndices('items')).toEqual([2, 1, 0]);
    service.clearCollection('items');
    expect(service.collectionIndices('items')).toEqual([]);
    expect(service.getValue('items[0].name')).toBeUndefined();
  });

  it('updates a presentation computed signal once and leaves numeric row keys stable', () => {
    service.compile({
      items: { collection: { itemSchema: {} } },
      other: { collection: { itemSchema: {} } },
    });
    service.importState({
      version: 1,
      values: {},
      errors: {},
      rowKeys: {
        items: [
          { key: 'a', index: 1 },
          { key: 'b', index: 8 },
        ],
      },
    });
    const engine = service.getEngine();
    assert.isOk(engine);
    const display = (path: string) =>
      computed(() => {
        service.version();
        return service.getEngine()?.getPresentationRows(path);
      });
    const displayed = display('items');
    const sibling = display('other');
    const before = displayed();
    const other = sibling();
    const numeric = service.collectionRowKeys('items');
    const original = numeric();
    const version = service.version();
    const schemaRevision = engine.getSchemaRevision();
    const state = vi.fn();
    const stop = service.onStateChange(state);
    const changes = vi.fn();
    const subscription = service.changes$.subscribe(changes);
    const move = { type: CommandType.MoveItem, path: 'items', rowKey: 'b', toPosition: 0 } as const;
    const inverse = { ...move, toPosition: 1 };
    expect(service.withPreview([move], (view) => view.getPresentationRows('items'))?.[0]?.key).toBe(
      'b',
    );
    service.batch((send) => {
      send(move);
      send(inverse);
    });
    service.dispatch(inverse);
    expect(displayed()).toBe(before);
    expect(changes).not.toHaveBeenCalled();
    expect(state).not.toHaveBeenCalled();
    service.dispatch(move);
    expect(displayed()?.map((r) => r.key)).toEqual(['b', 'a']);
    expect(numeric()).toBe(original);
    expect(numeric()).toEqual(['a', 'b']);
    expect(sibling()).toBe(other);
    expect(service.version()).toBe(version + 1);
    expect(state).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ changes: {}, orderChangedPaths: ['items'] }),
    );
    expect(engine.getSchemaRevision()).toBe(schemaRevision);
    stop();
    subscription.unsubscribe();
  });

  it('signals a single presence-only commit to adapter readers', () => {
    service.compile({ 'q.name': {} });
    const engine = service.getEngine();
    assert.isOk(engine);
    const state = vi.fn();
    const stop = service.onStateChange(state);
    const changes = vi.fn();
    const subscription = service.changes$.subscribe(changes);
    const projection = computed(() => {
      service.version();
      return toStructuredData(engine);
    });
    const version = service.version();
    expect(projection()).toEqual({});
    importStructuredData(engine, { q: {} }, { mode: 'patch' });
    importStructuredData(engine, { q: {} }, { mode: 'patch' });
    expect(projection()).toEqual({ q: {} });
    expect(service.version()).toBe(version + 1);
    expect(state).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ changes: {}, presenceChangedPaths: ['q'] }),
    );
    stop();
    subscription.unsubscribe();
  });

  it('forwards opt-in positions through initial compile, reuse and replacement', () => {
    const schema = { items: { collection: { itemSchema: { rank: { rule: '$position' } } } } };
    const options = { positionBindings: true };
    const check = () => {
      service.appendItem('items');
      service.appendItem('items');
      const key = service.rowKeyAt('items', 1);
      assert.isOk(key);
      expect(service.getValue('items[1].rank')).toBe(1);
      service.dispatch({ type: CommandType.MoveItem, path: 'items', rowKey: key, toPosition: 0 });
      expect(service.getValue('items[1].rank')).toBe(0);
    };
    service.compile(schema, options);
    const prior = service.getEngine();
    check();
    service.compile(schema, options);
    expect(service.getEngine()).toBe(prior);
    check();
    service.compile(schema, { ...options, engineOptions: { maxCollectionRows: 5 } });
    expect(service.getEngine()).not.toBe(prior);
    check();
  });

  it('should keep sparse-index-safe collection row keys across removal and export/import', () => {
    service.compile({
      items: { collection: { itemSchema: { name: { value: '' } } } },
    });

    service.appendItem('items', { name: 'first' });
    service.appendItem('items', { name: 'second' });
    service.appendItem('items', { name: 'third' });
    const [first, second, third] = service.collectionRowKeys('items')();

    expect(service.rowKeyAt('items', 0)).toBe(first);
    expect(service.rowKeyAt('items', 2)).toBe(third);
    expect(service.fieldPathForRowKey('items', third as string, 'name')).toBe('items[2].name');

    // Removing index 1 leaves concrete indices 0 and 2 (sparse!)
    service.removeItem('items', 1);
    expect(service.collectionRowKeys('items')()).toEqual([first, third]);
    expect(service.rowKeyAt('items', 0)).toBe(first);
    expect(service.rowKeyAt('items', 1)).toBeUndefined();
    expect(service.rowKeyAt('items', 2)).toBe(third);
    expect(service.fieldPathForRowKey('items', second as string, 'name')).toBe('');
    expect(service.fieldPathForRowKey('items', third as string, 'name')).toBe('items[2].name');

    // Removing index 0 leaves only concrete index 2; path still resolves to items[2].name
    service.removeItem('items', 0);
    expect(service.collectionRowKeys('items')()).toEqual([third]);
    expect(service.rowKeyAt('items', 2)).toBe(third);
    expect(service.fieldPathForRowKey('items', third as string, 'name')).toBe('items[2].name');

    const exported = service.exportState();
    assert.isOk(exported);
    service.appendItem('items', { name: 'fourth' });
    service.importState(exported);
    expect(service.collectionRowKeys('items')()).toEqual([third]);
    expect(service.fieldPathForRowKey('items', third as string, 'name')).toBe('items[2].name');
  });

  it('should update validations signal when async validation settles without emitting changes$', async () => {
    service.compile({ username: { value: 'taken' } });
    const validation = service.getValidation();
    assert.isOk(validation);
    const asyncValidation = new AsyncValidationService(validation, { debounceMs: 1 });
    asyncValidation.registerAsyncValidator('username', async () => ({
      path: 'username',
      valid: false,
      message: 'Already taken',
    }));

    const changes: ChangeSet[] = [];
    const sub = service.changes$.subscribe((cs) => changes.push(cs));

    await asyncValidation.validateAsync('username', 'taken');
    expect(changes).toHaveLength(0);
    const usernameResult = service.validations().find((r) => r.path === 'username');
    expect(usernameResult?.valid).toBe(false);
    expect(usernameResult?.errors[0]?.message).toBe('Already taken');

    sub.unsubscribe();
    asyncValidation.destroy();
  });

  it('should notify state-change callbacks and support unsubscribe', () => {
    let calls = 0;
    const unsubscribe = service.onStateChange(() => calls++);

    service.compile({ a: { value: 1 } });
    service.setValue('a', 2);
    expect(calls).toBe(2);

    unsubscribe();
    service.setValue('a', 3);
    expect(calls).toBe(2);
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
    expect(() => service.compile(schema)).toThrow(
      expect.objectContaining({ code: ErrorCode.DuplicateFunction }),
    );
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

  it('should support selectBoolean() and O(1) selectFieldSlice() with zero unrelated recomputations', async () => {
    service.compile({
      flag: { value: true },
      other: { value: 'a' },
      target: { value: 10 },
    });

    const flag = service.selectBoolean('flag', false);
    const missingFlag = service.selectBoolean('absent', true);
    expect(flag()).toBe(true);
    expect(missingFlag()).toBe(true);

    service.setValue('flag', false);
    expect(flag()).toBe(false);

    const targetSlice = service.selectFieldSlice('target');
    let downstreamRuns = 0;
    const derived = computed(() => {
      downstreamRuns += 1;
      const slice = targetSlice();
      return `${String(slice.value)}:${String(slice.isValid)}:${slice.error ?? ''}`;
    });

    expect(derived()).toBe('10:true:');
    expect(downstreamRuns).toBe(1);

    // Editing unrelated fields must trigger zero downstream recomputations
    service.setValue('other', 'b');
    service.setValue('flag', true);
    expect(derived()).toBe('10:true:');
    expect(downstreamRuns).toBe(1);

    // Editing the target field updates once
    service.setValue('target', 25);
    expect(derived()).toBe('25:true:');
    expect(downstreamRuns).toBe(2);

    // Async validation settlement on target updates selectFieldSlice reactively
    const validation = service.getValidation();
    assert.isOk(validation);
    const asyncValidation = new AsyncValidationService(validation, { debounceMs: 1 });
    asyncValidation.registerAsyncValidator('target', async () => ({
      path: 'target',
      valid: false,
      message: 'Too high',
    }));
    await asyncValidation.validateAsync('target', 25);
    expect(derived()).toBe('25:false:Too high');
    expect(downstreamRuns).toBe(3);
    asyncValidation.destroy();
  });

  it('notifies only the edited field when rejected text changes with the same issue', () => {
    service.compile({ amount: { value: 10 }, unrelated: { value: 0 } });
    const validation = service.getValidation();
    if (!validation) throw new Error('Expected a compiled validation');
    const readSlice = vi.spyOn(validation, 'getFieldSlice');
    const amount = service.selectFieldSlice('amount');
    const unrelated = service.selectFieldSlice('unrelated');
    const editor = createWtNumericEditor(service, () => 'amount');

    editor.input('1e');
    expect(amount().draft?.text).toBe('1e');
    const other = unrelated();
    const version = service.version();
    readSlice.mockClear();

    editor.input('1e-');
    expect(amount().draft?.text).toBe('1e-');
    expect(unrelated()).toBe(other);
    expect(readSlice).not.toHaveBeenCalledWith('unrelated');
    expect(service.version()).toBe(version);
  });

  it('resets valid focused text after same-value writes, undo, redo and import', () => {
    service.compile({
      amount: { precision: PrecisionMode.Decimal, value: '10' },
      other: { value: 0 },
    });
    const engine = service.getEngine();
    if (!engine) throw new Error('Expected a compiled engine');
    const history = new EngineHistory(engine);
    history.attach();
    const editor = createWtNumericEditor(service, () => 'amount');

    editor.input('10.00');
    expect(editor.text()).toBe('10.00');
    expect(history.canUndo()).toBe(false);
    const version = service.version();
    service.setValue('amount', '10');
    expect(editor.text()).toBe('10');
    expect(service.version()).toBe(version);

    service.setValue('other', 2);
    editor.input('10.00');
    expect(history.undo()).toBe(true);
    expect(editor.text()).toBe('10');
    editor.input('10.00');
    expect(history.redo()).toBe(true);
    expect(editor.text()).toBe('10');
    editor.input('10.00');
    engine.importState(engine.exportState());
    expect(editor.text()).toBe('10');
  });

  it('preserves the latest rejected text across editors and clears it when hidden', () => {
    service.compile({
      show: { value: true },
      amount: {
        precision: PrecisionMode.Decimal,
        value: null,
        visibility: { rule: 'show', onHide: HiddenValueBehavior.Omit },
      },
    });
    const editor = createWtNumericEditor(service, () => 'amount');
    editor.input('1e');
    editor.input('1e-');
    const restored = createWtNumericEditor(service, () => 'amount');
    expect(restored.text()).toBe('1e-');
    service.setValue('show', false);
    service.setValue('show', true);
    expect(restored.text()).toBe('');
    expect(restored.draft()).toBeUndefined();
  });

  it('accepts a literal editor path and normalizes surrounding numeric whitespace', () => {
    service.compile({ amount: { value: 0 } });
    const editor = createWtNumericEditor(service, 'amount');
    editor.input(' 42 ');
    expect(service.getValue('amount')).toBe(42);
    expect(editor.text()).toBe(' 42 ');
    editor.blur();
    expect(editor.text()).toBe('42');
    editor.input('   ');
    expect(service.getValue('amount')).toBeNull();
    expect(editor.draft()).toBeUndefined();
  });

  it('keeps raw text and the caller issue when a parsed value is rejected by the commit', () => {
    service.compile({ amount: { value: 10 } });
    const editor = createWtNumericEditor(service, () => 'amount', {
      issue: () => ({ code: 'invalidAmount', message: 'Invalid amount' }),
      commit: () => {
        throw new WtProtocolError(ErrorCode.InvalidCommand, 'Commit rejected');
      },
    });
    editor.input('11.00');
    expect(editor.text()).toBe('11.00');
    expect(editor.draft()).toEqual({
      text: '11.00',
      code: 'invalidAmount',
      message: 'Invalid amount',
    });
    expect(service.getValue('amount')).toBe(10);
    expect(service.getValidationStatus()?.ready).toBe(false);
  });

  it('forwards queued dispatch failures from the provided engine', () => {
    const onQueuedDispatchError = vi.fn();
    const injector = createTestInjector([
      ...provideWtEngine({ a: { value: 1 }, b: { rule: 'a * 2' } }),
      provideWtEngineOptions({ onQueuedDispatchError }),
    ]);
    try {
      const provided = injector.get(WtEngineService);
      const engine = provided.getEngine();
      assert(engine);
      const invalid = { type: CommandType.SetValue, path: 'b', payload: 7 } as const;
      const stop = engine.subscribe(() => {
        stop();
        provided.dispatch(invalid);
        provided.setValue('a', 7);
      });
      provided.setValue('a', 2);
      expect(onQueuedDispatchError).toHaveBeenCalledExactlyOnceWith(
        invalid,
        expect.objectContaining({ code: ErrorCode.ReadOnlyComputedField }),
      );
      expect(provided.getValue('b')).toBe(14);
    } finally {
      injector.destroy();
    }
  });

  it('should forward EngineOptions via provideWtEngine(), provideWtEngineOptions(), and compile()', () => {
    const traces: string[] = [];
    let nextId = 1;
    const fixedClock = () => Date.parse('2026-06-15T12:00:00Z');
    const schema: WtSchema = {
      a: { value: 0.1 },
      b: { value: 0.2 },
      sum: { rule: 'a + b' },
      asOf: { rule: 'TODAY()' },
    };

    const injector = createTestInjector([
      ...provideWtEngine(schema, {
        engineOptions: {
          defaultPrecision: PrecisionMode.Decimal,
          clock: fixedClock,
          timeZone: TimeZone.Utc,
          idGenerator: () => `tx-${nextId++}`,
          onTrace: (event) => traces.push(event.transactionId),
        },
      }),
    ]);

    try {
      const provided = injector.get(WtEngineService);
      expect(provided.getValue('sum')).toBe('0.3');
      expect(provided.getValue('asOf')).toBe('2026-06-15');

      provided.setValue('a', 0.2);
      expect(provided.getValue('sum')).toBe('0.4');
      expect(traces).toContain('tx-1');
    } finally {
      injector.destroy();
    }

    const defaultOptionsInjector = createTestInjector([
      ...provideWtEngine(),
      provideWtEngineOptions({
        defaultPrecision: PrecisionMode.Decimal,
        clock: fixedClock,
        timeZone: TimeZone.Utc,
      }),
    ]);

    try {
      const provided = defaultOptionsInjector.get(WtEngineService);
      provided.compile(schema);
      expect(provided.getValue('sum')).toBe('0.3');
      expect(provided.getValue('asOf')).toBe('2026-06-15');

      // Per-call engineOptions override DI defaults while preserving unspecified keys
      provided.compile(schema, {
        engineOptions: { defaultPrecision: PrecisionMode.Standard },
      });
      expect(provided.getValue('sum')).toBe(0.1 + 0.2);
      expect(provided.getValue('asOf')).toBe('2026-06-15');
    } finally {
      defaultOptionsInjector.destroy();
    }
  });

  it('keeps prior compiled engine and signals intact when recompile fails', () => {
    const serviceInjector = createTestInjector([...provideWtEngine()]);
    try {
      const provided = serviceInjector.get(WtEngineService);
      provided.compile(
        {
          price: { value: 25 },
          qty: { value: 2 },
          total: { rule: 'price * qty' },
        },
        { schemaVersion: 'v1' },
      );

      provided.setValue('qty', 3);
      expect(provided.getValue('total')).toBe(75);
      const totalSignal = provided.selectNumber('total');
      expect(totalSignal()).toBe(75);

      expect(() =>
        provided.compile(
          {
            broken: { rule: 'price +' },
          },
          { schemaVersion: 'v2-bad' },
        ),
      ).toThrow();

      expect(provided.isCompiled()).toBe(true);
      expect(provided.exportState()?.schemaVersion).toBe('v1');
      expect(totalSignal()).toBe(75);

      provided.setValue('price', 30);
      expect(provided.getValue('total')).toBe(90);
      expect(totalSignal()).toBe(90);
    } finally {
      serviceInjector.destroy();
    }
  });

  it('should deeply freeze cached schema and UI schema without freezing caller input', () => {
    expect(Object.isFrozen(service.getCachedSchema())).toBe(true);
    expect(Object.isFrozen(service.getState())).toBe(true);

    const options = [{ label: 'Standard', value: 'std' }];
    const callerSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        tier: {
          type: 'select',
          value: 'std',
          ui: { label: 'Tier', options },
        },
        tags: {
          type: 'text',
          value: ['a'],
          ui: { label: 'Tags' },
        },
      },
    };

    service.compile(callerSchema);

    const cachedSchema = service.getCachedSchema();
    const uiSchema = service.getUiSchema();
    const tierUi = service.resolveUiField('tier');

    expect(Object.isFrozen(cachedSchema)).toBe(true);
    expect(Object.isFrozen(cachedSchema['tags'])).toBe(true);
    expect(Object.isFrozen(cachedSchema['tags']?.value)).toBe(true);
    expect(Object.isFrozen(uiSchema)).toBe(true);
    expect(Object.isFrozen(uiSchema?.fields)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options?.[0])).toBe(true);

    expect(Object.isFrozen(callerSchema)).toBe(false);
    expect(Object.isFrozen(options)).toBe(false);
    expect(Object.isFrozen(options[0])).toBe(false);

    expect(service.resolveUiField('toString')).toBeUndefined();
    expect(service.resolveUiField('__proto__')).toBeUndefined();

    const compiledState = service.getState();
    expect(Object.isFrozen(compiledState)).toBe(true);
    const tagsNode = compiledState['tags'] as { kind?: string; value?: unknown } | undefined;
    expect(Object.isFrozen(tagsNode)).toBe(true);
    expect(Object.isFrozen(tagsNode?.value)).toBe(true);
  });

  it('exposes updated uiSchema and compiledSourceSchema during same-engine compile listeners and restores on failure', () => {
    const firstSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        price: { type: WtFieldType.Number, value: 10, ui: { label: 'Initial Price' } },
      },
    };
    const secondSchema: AuthoringSchema = {
      version: '2.0',
      fields: {
        price: { type: WtFieldType.Number, value: 20, ui: { label: 'Updated Price' } },
      },
    };
    const brokenSchema: AuthoringSchema = {
      version: '3.0',
      fields: {
        broken: { type: WtFieldType.Computed, rule: 'price +' },
      },
    };

    service.compile(firstSchema);
    const engine = service.getEngine();
    assert.isOk(engine);

    const observed: Array<{
      label: string | undefined;
      source: WtSchema | AuthoringSchema | undefined;
    }> = [];
    const unsubscribe = engine.subscribeToCompiles(() => {
      observed.push({
        label: service.resolveUiField('price')?.ui?.label,
        source: service.getCompiledSourceSchema(),
      });
    });

    service.compile(secondSchema);
    expect(observed).toEqual([{ label: 'Updated Price', source: secondSchema }]);

    expect(() => service.compile(brokenSchema)).toThrow();
    expect(service.resolveUiField('price')?.ui?.label).toBe('Updated Price');
    expect(service.getCompiledSourceSchema()).toBe(secondSchema);

    unsubscribe();
  });
});
