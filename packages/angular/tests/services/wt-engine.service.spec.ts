import '@angular/compiler';
import { computed, signal } from '@angular/core';
import {
  type ActionCommand,
  AsyncValidationService,
  ChangeSet,
  CommandType,
  WtSchema,
  ErrorCode,
  ExportedEngineState,
  importStructuredData,
  toStructuredData,
  HiddenValueBehavior,
  ValidationResult,
} from '@welltaut/core';
import { assert, describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

import { WtEngineService } from '../../src/services/wt-engine.service';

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
    expect(() => service.removeItem('items', 0)).toThrow('Engine not compiled. Call compile() first.');
    expect(() => service.evaluateVisibility()).toThrow('Engine not compiled. Call compile() first.');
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
    expect(() => service.batch(callback)).toThrow(expect.objectContaining({ code: ErrorCode.InvalidCommand }));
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

    let shared: unknown[] = [1];
    for (let i = 0; i < 60; i++) shared = [shared, shared];
    service.compile({ tags: { value: ['a', 'b'] }, huge: { value: shared as never } });
    expect(service.selectString('tags')()).toBe('a,b');
    const formatted = service.selectString('huge')();
    expect(formatted.endsWith('...')).toBe(true);
    expect(formatted.length).toBeLessThanOrEqual(259);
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
    expect(service.withPreview([move], (view) => view.getPresentationRows('items'))?.[0]?.key).toBe('b');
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
});
