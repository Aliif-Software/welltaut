import { describe, expect, it, vi } from 'vitest';

import {
  ArityKind,
  AsyncValidationService,
  CommandType,
  createRemoteValidator,
  createUniqueValidator,
  type EngineValue,
  ErrorCode,
  InMemoryBlackboard,
  lintSchema,
  PrecisionMode,
  SchemaTransform,
  WtEngine,
  WtProtocolError,
  WtValidation,
} from '../src';
import { containsValue, sameBuiltinValue } from '../src/core/builtins';
import { restorableStatesEqual } from '../src/core/history-migration';
import { ensureDefault, renamePath } from '../src/core/migration';
import { createReadOnlyBlackboardView } from '../src/core/schema-validator';
import { StateVersion } from '../src/core/state-version';
import { DecimalArithmetic } from '../src/precision/big-decimal';
import { validateDecimalOptions } from '../src/precision/decimal-lexeme';
import { overrideDecimalShape } from '../src/precision/decimal-value';

function shared(leaf: EngineValue[], depth = 60): EngineValue[] {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = [value, value];
  return value;
}

// Stop a regression at the leaf before a traversal can expand all 2^60 paths.
function countedLeaf(value: EngineValue) {
  let reads = 0;
  const leaf = new Proxy([value], {
    get(target, key, receiver) {
      if (key === '0' && ++reads > 16) throw new Error('Repeated shared leaf traversal');
      return Reflect.get(target, key, receiver);
    },
  });
  return { leaf, reads: () => reads };
}

describe('shared array work bounds', () => {
  it('compares only present indices in large sparse case-insensitive uniqueness checks', async () => {
    const last = 100_000_000;
    const sparse = (value: string, index: number) => {
      const items: EngineValue[] = [];
      items.length = last + 1;
      Object.defineProperty(items, index, { value, enumerable: false });
      return items;
    };
    const check = createUniqueValidator(new Set([sparse('Foo', last)]));
    const input = { path: 'x', signal: new AbortController().signal };
    expect((await check({ ...input, value: sparse('foo', last) })).valid).toBe(false);
    expect((await check({ ...input, value: sparse('foo', last - 1) })).valid).toBe(true);
    expect((await check({ ...input, value: sparse('bar', last) })).valid).toBe(true);
  });

  it('reuses decimal overrides with the same prior context', () => {
    const { leaf, reads } = countedLeaf('3.5');
    const shape = overrideDecimalShape(shared(leaf), shared([null]), undefined, new DecimalArithmetic());
    expect(reads()).toBe(1);
    let cursor = shape;
    for (let i = 0; i < 60; i++) {
      if (!Array.isArray(cursor)) throw new Error('Missing decimal shape');
      expect(cursor[0] === cursor[1]).toBe(true);
      cursor = cursor[0];
    }
    expect(cursor).toEqual([true]);
  });

  it('keeps distinct prior values and prior decimal shapes separate', () => {
    const item = ['10'];
    const value = [item, item];
    const prior = ['text'];
    expect(overrideDecimalShape(value, [[null], prior], undefined, new DecimalArithmetic())).toEqual([[true], null]);
    expect(overrideDecimalShape(value, [prior, prior], [null, [true]], undefined)).toEqual([null, [true]]);
  });

  it('bounds validation on initialization, edits, and field overrides', () => {
    const engine = new WtEngine();
    engine.compile({
      a: { value: shared([1]), validations: [{ rule: 'LEN(value) == 2', message: 'Expected a pair' }] },
    });
    const validation = new WtValidation(engine);
    expect(validation.validateField('a').valid).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: shared([2]) });
    expect(validation.validateField('a').valid).toBe(true);
    expect(validation.validateFieldValue('a', shared([3])).valid).toBe(true);
    validation.destroy();
    engine.destroy();
  });

  it('compares each pair once and still detects differently shared mismatches', () => {
    const { leaf, reads } = countedLeaf(1);
    expect(sameBuiltinValue(shared(leaf), shared([1]))).toBe(true);
    expect(reads()).toBe(1);
    expect(sameBuiltinValue([leaf, leaf], [[2], [1]])).toBe(false);
  });

  it.each([PrecisionMode.Standard, PrecisionMode.Decimal])('bounds CONTAINS in %s mode', (defaultPrecision) => {
    const engine = new WtEngine({ defaultPrecision });
    engine.compile({
      haystack: { value: [shared([1])] },
      needle: { value: shared([1]) },
      found: { rule: 'CONTAINS(haystack, needle)' },
    });
    expect(engine.exportState().values.found).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'needle', payload: shared([2]) });
    expect(engine.exportState().values.found).toBe(false);
    engine.destroy();
  });

  it('rejects oversized and shared-array remote validation payloads before calling fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const validator = createRemoteValidator('https://example.invalid/check', { maxBodyBytes: 128 });
      const signal = new AbortController().signal;
      const sharedResult = await validator({ path: 'a', value: shared([1]), signal });
      expect(sharedResult.valid).toBe(false);
      expect(sharedResult.message).toContain('size limit');
      expect(fetchSpy).not.toHaveBeenCalled();

      const flatResult = await validator({ path: 'a', value: Array.from({ length: 5000 }, () => 0), signal });
      expect(flatResult.valid).toBe(false);
      expect(flatResult.message).toContain('size limit');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('checks array equality and case sensitivity accurately in createUniqueValidator without expanding shared arrays', async () => {
    const signal = new AbortController().signal;
    const defaultValidator = createUniqueValidator(new Set<EngineValue>([['a', 'b'], '1', shared(['A'])]));
    expect((await defaultValidator({ path: 'x', value: ['a,b'], signal })).valid).toBe(true);
    expect((await defaultValidator({ path: 'x', value: ['A', 'B'], signal })).valid).toBe(false);
    expect((await defaultValidator({ path: 'x', value: 1, signal })).valid).toBe(true);
    const { leaf, reads } = countedLeaf('a');
    expect((await defaultValidator({ path: 'x', value: shared(leaf), signal })).valid).toBe(false);
    expect(reads()).toBe(1);

    const sensitiveValidator = createUniqueValidator(new Set<EngineValue>([['a', 'b'], shared([1])]), {
      caseSensitive: true,
    });
    expect((await sensitiveValidator({ path: 'x', value: ['a', 'b'], signal })).valid).toBe(false);
    expect((await sensitiveValidator({ path: 'x', value: ['A', 'B'], signal })).valid).toBe(true);
    const numLeaf = countedLeaf(1);
    expect((await sensitiveValidator({ path: 'x', value: shared(numLeaf.leaf), signal })).valid).toBe(false);
    expect(numLeaf.reads()).toBe(1);
  });

  it('rejects cyclic arrays cleanly during evaluation and preserves exact decimal diagnostics', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    engine.compile({
      raw: { value: 0 },
      id: { rule: 'raw' },
      items: {
        collection: {
          itemSchema: {
            vals: {
              collection: {
                itemSchema: { v: { value: '1', precision: PrecisionMode.Decimal } },
              },
            },
            rowVals: { rule: 'vals[*].v' },
          },
        },
      },
      other: {
        collection: {
          itemSchema: { v: { value: '1.0', precision: PrecisionMode.Decimal } },
        },
      },
      haystack: { rule: 'items[*].rowVals' },
      needle: { rule: 'other[*].v' },
      hasNested: { rule: 'CONTAINS(haystack, needle)' },
      badArr: { value: [['bad']] },
      badPower: { rule: 'POWER(raw, "bad")' },
      badMod: { rule: 'MOD(raw, 0)' },
      badSum: { rule: 'SUM(badArr)' },
    });
    engine.appendItem('items');
    engine.appendItem('items[0].vals', { v: '1' });
    engine.appendItem('other', { v: '1.0' });
    expect(engine.exportState().values.hasNested).toBe(true);
    expect(engine.exportState().errors.badPower?.code).toBe(ErrorCode.EvalTypeMismatch);
    expect(engine.exportState().errors.badMod?.code).toBe(ErrorCode.EvalDivisionByZero);
    expect(engine.exportState().errors.badSum?.code).toBe(ErrorCode.EvalTypeMismatch);

    const cyclic: EngineValue[] = [];
    cyclic.push(cyclic);
    expect(() => engine.dispatch({ type: CommandType.SetValue, path: 'raw', payload: cyclic })).toThrow(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    engine.destroy();

    const cycleEngine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    cycleEngine.registerFunction('MAKE_CYCLE', { kind: ArityKind.Exact, count: 0 }, () => ({
      ok: true,
      value: cyclic,
    }));
    cycleEngine.compile({
      id: { rule: 'MAKE_CYCLE()' },
    });
    expect(cycleEngine.exportState().errors.id?.code).toBe(ErrorCode.EvalTypeMismatch);
    cycleEngine.destroy();
  });

  it('distinguishes sparse holes from undefined and checks migration rename conflicts across rowKeys and containers', () => {
    const sparse: EngineValue[] = [];
    sparse.length = 1;
    const explicit: EngineValue[] = [undefined as unknown as EngineValue];
    expect(sameBuiltinValue(sparse, explicit)).toBe(false);

    const v2 = {
      version: StateVersion.Ordered,
      values: { parent: 'scalar', 'a.child': 1 },
      errors: {},
      rowKeys: { 'a.items': [{ key: 'r1', index: 0 }] },
      order: { 'a.items': ['r1'] },
      presentContainers: ['a', 'a.items'],
    };
    expect(() => renamePath(v2, 'a', 'parent')).toThrow();

    const schema = { x: { value: 1 } };
    const stateV1 = { version: StateVersion.Legacy, values: { x: 1 }, errors: {} };
    const stateV2 = {
      version: StateVersion.Ordered,
      values: { x: 1 },
      errors: {},
      rowKeys: {},
      order: {},
      presentContainers: [] as string[],
    };
    expect(restorableStatesEqual(schema, stateV1, stateV2)).toBe(restorableStatesEqual(schema, stateV2, stateV1));
  });

  it('validates decimal options in lintSchema and malformed authoring structures in SchemaTransform', () => {
    expect(() =>
      lintSchema({ total: { value: '1', precision: PrecisionMode.Decimal } }, { decimal: { maxScale: -1 } }),
    ).toThrow();
    expect(() =>
      new SchemaTransform().transform({
        version: '1.0',
        fields: { items: { type: 'collection', collection: null } } as never,
      }),
    ).toThrow();
  });

  it('validates remote validator timeoutMs, rejects oversized strings before serialization, and folds Unicode case', async () => {
    expect(() => createRemoteValidator('https://example.invalid/check', { timeoutMs: -1 })).toThrow(RangeError);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const signal = new AbortController().signal;
      const validator = createRemoteValidator('https://example.invalid/check', { maxBodyBytes: 64 });
      const oversized = await validator({ path: 'a', value: '😀'.repeat(30), signal });
      expect(oversized.valid).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();

      fetchSpy.mockResolvedValueOnce(new Response('null', { status: 200 }));
      const okValidator = createRemoteValidator('https://example.invalid/check', { timeoutMs: 0 });
      const nullResponse = await okValidator({ path: 'a', value: 'ok', signal });
      expect(nullResponse.valid).toBe(false);
    } finally {
      fetchSpy.mockRestore();
    }

    const signal = new AbortController().signal;
    const unique = createUniqueValidator(
      new Set<EngineValue>(['strasse', 'i', 'ς', { a: 1 } as unknown as EngineValue]),
    );
    expect((await unique({ path: 'x', value: 'STRASSE', signal })).valid).toBe(false);
    expect((await unique({ path: 'x', value: 'straße', signal })).valid).toBe(false);
    expect((await unique({ path: 'x', value: 'İ', signal })).valid).toBe(false);
    expect((await unique({ path: 'x', value: 'σ', signal })).valid).toBe(false);
    expect((await unique({ path: 'x', value: { a: 2 } as unknown as EngineValue, signal })).valid).toBe(true);

    const engine = new WtEngine();
    engine.compile({ a: { value: 'ok' } });
    const validation = new WtValidation(engine);
    const asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
    asyncService.registerAsyncValidator('a', async () => ({ path: 'a', valid: true }));
    const cyclic: EngineValue[] = [];
    cyclic.push(cyclic);
    await expect(asyncService.validateAsync('a', cyclic)).rejects.toThrow();
    asyncService.destroy();
    validation.destroy();
    engine.destroy();
  });

  it('retains Decimal SUM headroom until all scalar and array arguments are combined', () => {
    const engine = new WtEngine({
      defaultPrecision: PrecisionMode.Decimal,
      decimal: { maxInputDigits: 2, maxIntermediateDigits: 2 },
    });
    engine.compile({
      pair: { value: [99, 99] },
      nested: { value: [[99, 99], [-99]] },
      forward: { rule: 'SUM(pair, -99)' },
      reversed: { rule: 'SUM(-99, pair)' },
      grouped: { rule: 'SUM(nested)' },
      overflow: { rule: 'SUM(pair)' },
      mean: { rule: 'AVG(pair, -99)' },
    });
    expect(engine.exportState().values).toMatchObject({ forward: '99', reversed: '99', grouped: '99', mean: '33' });
    expect(engine.explain('overflow').error?.code).toBe(ErrorCode.EvalNumericOverflow);
    engine.destroy();
  });

  it.each(['external', 'timeout'])('preserves %s cancellation while reading the remote response body', async (mode) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const response = new Response();
      const signal = init?.signal;
      response.json = () =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          if (mode === 'external') controller.abort();
        });
      return response;
    });
    try {
      const validate = createRemoteValidator('/check', { timeoutMs: 20 });
      const pending = validate({ path: 'a', value: 1, signal: controller.signal });
      if (mode === 'external') {
        await expect(pending).rejects.toThrow('Validation aborted');
      } else {
        await vi.advanceTimersByTimeAsync(20);
        await expect(pending).resolves.toEqual({ path: 'a', valid: false, message: 'Remote validation timed out' });
      }
    } finally {
      fetchSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('counts nested Decimal leaves with multiplicity and skips nulls', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const pair = [99, 99];
    engine.compile({
      x: { value: [pair, [-99, null]] },
      repeated: { value: [pair, pair] },
      count: { rule: 'COUNT(x)' },
      mixed: { rule: 'COUNT(repeated, null, false, "text")' },
      mean: { rule: 'AVG(x)' },
      ratio: { rule: 'SUM(x) / COUNT(x)' },
      standard: { rule: 'COUNT(x)', precision: PrecisionMode.Standard },
    });
    expect(engine.exportState().values).toMatchObject({ count: '3', mixed: '6', mean: '33', ratio: '33', standard: 3 });
    engine.destroy();
  });

  it('bounds expanded Decimal term counts within and across arguments', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const half = shared([1], 52);
    engine.compile({
      x: { value: shared([1], 512) },
      text: { value: shared(['1'], 512) },
      half: { value: half },
      sum: { rule: 'SUM(x)' },
      mean: { rule: 'AVG(x)' },
      count: { rule: 'COUNT(x)' },
      textSum: { rule: 'SUM(text)' },
      textMean: { rule: 'AVG(text)' },
      combined: { rule: 'COUNT(half, half)' },
      maximum: { rule: 'MAX(x)' },
    });
    for (const path of ['sum', 'mean', 'count', 'textSum', 'textMean', 'combined']) {
      expect(engine.explain(path).error?.code).toBe(ErrorCode.EvalNumericOverflow);
    }
    expect(engine.explain('maximum').value).toBe('1');
    const arithmetic = new DecimalArithmetic();
    const term = { value: arithmetic.fromInteger(1n), count: 2n ** 52n };
    expect(() => arithmetic.aggregateTerms([term, term], true)).toThrow(
      expect.objectContaining({ code: ErrorCode.EvalNumericOverflow }),
    );
    engine.destroy();
  });

  it('bounds Decimal SUM/AVG/MIN/MAX on deeply shared arrays without exponential expansion', () => {
    let tree: EngineValue[] = [1];
    for (let i = 0; i < 40; i += 1) tree = [tree, tree];
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    engine.compile({
      x: { value: tree },
      sum: { rule: 'SUM(x)' },
      avg: { rule: 'AVG(x)' },
      min: { rule: 'MIN(x)' },
      max: { rule: 'MAX(x)' },
    });
    const values = engine.exportState().values;
    expect(values.sum).toBe(String(2n ** 40n));
    expect(values.avg).toBe('1');
    expect(values.min).toBe('1');
    expect(values.max).toBe('1');
    engine.destroy();
  });

  it('fixes Decimal error attribution, restorableStatesEqual rowKeys/order checks, migration ancestor conflicts, and SchemaTransform guards', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    engine.compile({
      zero: { value: '0', precision: PrecisionMode.Decimal },
      neg: { value: '-1', precision: PrecisionMode.Decimal },
      powZero: { rule: 'POWER(zero, neg)' },
      big: { value: '9'.repeat(64), precision: PrecisionMode.Decimal },
      two: { value: '3', precision: PrecisionMode.Decimal },
      powOverflow: { rule: 'POWER(big, two)' },
    });
    const powValidation = new WtValidation(engine);
    const powIssue = powValidation
      .getValidationStatus({})
      .issues.find((issue) => issue.kind === 'evaluation' && issue.path === 'powZero');
    expect(powIssue?.kind === 'evaluation' ? powIssue.causePaths : undefined).toEqual(['zero']);
    expect(engine.explain('powZero').error?.code).toBe(ErrorCode.EvalDivisionByZero);
    expect(engine.explain('powOverflow').error?.code).toBe(ErrorCode.EvalNumericOverflow);
    powValidation.destroy();
    engine.destroy();

    const schema = {
      items: { collection: { itemSchema: { v: { value: 1 } } } },
      'items[0].v': { value: 1 },
    };
    const v1 = { version: StateVersion.Legacy, values: { 'items[0].v': 1 }, errors: {} };
    const v2 = {
      version: StateVersion.Ordered,
      values: { 'items[0].v': 1 },
      errors: {},
      rowKeys: { items: [{ key: 'items#1', index: 0 }] },
      order: { items: ['items#1'] },
      presentContainers: ['items'],
    };
    expect(restorableStatesEqual(schema, v1, v2)).toBe(restorableStatesEqual(schema, v2, v1));
    const v2ExtraOrder = { ...v2, order: { items: ['items#1', 'extra'] } };
    expect(restorableStatesEqual(schema, v1, v2ExtraOrder)).toBe(false);

    expect(() =>
      ensureDefault(
        { version: StateVersion.Ordered, values: { a: 1 }, errors: {}, rowKeys: {}, order: {}, presentContainers: [] },
        'a.b',
        2,
      ),
    ).toThrow(WtProtocolError);
    expect(() =>
      renamePath(
        {
          version: StateVersion.Ordered,
          values: { a: 1 },
          errors: {},
          rowKeys: { items: [] },
          order: { items: [] },
          presentContainers: ['items'],
        },
        'a',
        'items.sub',
      ),
    ).toThrow(WtProtocolError);

    expect(() => validateDecimalOptions(new Date() as never)).toThrow(TypeError);
    expect(() =>
      new SchemaTransform().transform({ version: '1', fields: { g: { type: 'object', fields: 'ab' } } } as never),
    ).toThrow(WtProtocolError);
    expect(() =>
      new SchemaTransform().transform({
        version: '1',
        fields: { items: { type: 'collection', collection: { itemSchema: null } } },
      } as never),
    ).toThrow(WtProtocolError);

    let diamond = { version: '1', fields: { leaf: { type: 'number' } } };
    for (let i = 0; i < 20; i += 1) {
      diamond = {
        version: '1',
        fields: {
          a: { type: 'array', collection: { itemSchema: diamond } },
          b: { type: 'array', collection: { itemSchema: diamond } },
        },
      } as never;
    }
    expect(() => new SchemaTransform().transform(diamond as never)).toThrow(WtProtocolError);

    const hugeSparse: EngineValue[] = [];
    hugeSparse.length = 1_000_000;
    expect(() =>
      new SchemaTransform().transform({ version: '1', fields: { a: { type: 'array', value: hugeSparse } } } as never),
    ).toThrow(WtProtocolError);
  });

  it('validates timer overflow, remote validator responses, serialization errors, and preview clone errors', async () => {
    expect(() => createRemoteValidator('https://example.invalid/check', { timeoutMs: 2_147_483_648 })).toThrow(
      RangeError,
    );
    const engine = new WtEngine();
    engine.compile({ a: { value: 'ok' } });
    const validation = new WtValidation(engine);
    expect(() => new AsyncValidationService(validation, { debounceMs: Number.NaN })).toThrow(RangeError);
    expect(() => new AsyncValidationService(validation, { timeoutMs: 2_147_483_648 })).toThrow(RangeError);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const signal = new AbortController().signal;
    try {
      const validator = createRemoteValidator('https://example.invalid/check', { maxBodyBytes: 64 });
      const bigIntRes = await validator({ path: 'a', value: 1n as unknown as EngineValue, signal });
      expect(bigIntRes.valid).toBe(false);
      expect(bigIntRes.message).toBe('Failed to serialize validation payload');

      const hugeObjRes = await validator({
        path: 'a',
        value: { data: 'x'.repeat(100) } as unknown as EngineValue,
        signal,
      });
      expect(hugeObjRes.valid).toBe(false);
      expect(hugeObjRes.message).toContain('size limit');
      expect(fetchSpy).not.toHaveBeenCalled();

      fetchSpy.mockResolvedValueOnce(new Response('[]', { status: 200 }));
      expect((await validator({ path: 'a', value: 'ok', signal })).message).toBe('Remote validation failed');
      fetchSpy.mockResolvedValueOnce(new Response('{"valid":"true"}', { status: 200 }));
      expect((await validator({ path: 'a', value: 'ok', signal })).message).toBe('Remote validation failed');
      fetchSpy.mockResolvedValueOnce(new Response('<html>bad</html>', { status: 200 }));
      expect((await validator({ path: 'a', value: 'ok', signal })).message).toBe('Remote validation failed');
    } finally {
      fetchSpy.mockRestore();
      validation.destroy();
      engine.destroy();
    }

    let returnCyclic = false;
    const cyclic: EngineValue[] = [];
    cyclic.push(cyclic);
    const backing = new InMemoryBlackboard();
    const previewEngine = new WtEngine({
      blackboard: {
        get: (path) => (returnCyclic && path === 'a' ? { kind: 'value', value: cyclic } : backing.get(path)),
        set: (path, node) => backing.set(path, node),
        delete: (path) => backing.delete(path),
        snapshot: () => backing.snapshot(),
      },
    });
    const previewValidation = new WtValidation(previewEngine);
    previewValidation.registerValidator('v', () => true);
    previewEngine.compile({ a: { value: [1], validations: [{ rule: 'v', message: 'bad' }] } });
    returnCyclic = true;
    previewValidation.withPreview(
      [{ type: CommandType.PatchMetadata, path: 'a', payload: { validations: [{ rule: 'v', message: 'bad2' }] } }],
      (view) => {
        const status = view.getValidationStatus({});
        expect(status.issues).toEqual([
          expect.objectContaining({
            messages: [
              expect.objectContaining({
                code: ErrorCode.PreviewValidator,
                message: 'Cannot evaluate validator "v" in a preview',
              }),
            ],
          }),
        ]);
      },
    );
    previewValidation.destroy();
    previewEngine.destroy();
  });
});

describe('repeated array references', () => {
  it('freezes a repeated blackboard child once per snapshot', () => {
    const { leaf, reads } = countedLeaf(1);
    const board = new InMemoryBlackboard();
    board.set('items', { kind: 'value', value: [] });
    const view = createReadOnlyBlackboardView(board, () => ({
      kind: 'value',
      value: Array.from({ length: 1024 }, () => leaf),
    }));
    const node = view.snapshot().items;
    expect(node?.kind === 'value' && Object.isFrozen(node.value)).toBe(true);
    expect(Object.isFrozen(leaf)).toBe(true);
    expect(reads()).toBe(1);
  });

  it('rejects different lengths before scanning and discards speculative cyclic matches', () => {
    const scan = vi.fn(() => true);
    const dense = new Proxy(
      Array.from({ length: 2048 }, () => 1),
      {
        getOwnPropertyDescriptor(target, key) {
          scan();
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    expect(sameBuiltinValue(dense, [])).toBe(false);
    expect(scan).not.toHaveBeenCalled();

    const needle: EngineValue[] = [];
    const first: EngineValue[] = [];
    const child: EngineValue[] = [first, 1];
    first.push(child, 2);
    needle.push(needle, 1);
    expect(containsValue([first, child], needle)).toBe(false);
    expect(containsValue([first, child, needle], needle)).toBe(true);
  });

  it('compares a repeated CONTAINS candidate once per lookup and keeps searching after a miss', () => {
    const { leaf, reads } = countedLeaf(1);
    const haystack = Array.from({ length: 1024 }, () => leaf);
    expect(containsValue(haystack, [2])).toBe(false);
    expect(reads()).toBe(1);
    expect(containsValue([...haystack, [2]], [2])).toBe(true);
    expect(reads()).toBe(2);
    expect(containsValue(haystack, [1])).toBe(true);
  });

  it('reuses both matches and misses inside distinct wrappers without mixing up pairs', () => {
    const { leaf, reads } = countedLeaf(1);
    const wrappers = Array.from({ length: 1024 }, () => [leaf, leaf]);
    expect(containsValue(wrappers, [[1], [2]])).toBe(false);
    expect(reads()).toBe(2);
    expect(containsValue([...wrappers, [leaf, [2]]], [[1], [2]])).toBe(true);
    expect(reads()).toBe(4);
  });

  it('bounds Decimal comparisons across a whole CONTAINS call', () => {
    const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    const compare = vi.spyOn(DecimalArithmetic.prototype, 'compare');
    try {
      const candidate = Array.from({ length: 64 }, () => 1);
      const needle = [...candidate];
      needle[63] = 2;
      engine.compile({
        haystack: { value: Array.from({ length: 128 }, () => [candidate]) },
        needle: { value: [needle] },
        found: { rule: 'CONTAINS(haystack, needle)' },
      });
      expect(engine.exportState().values.found).toBe(false);
      expect(compare).toHaveBeenCalledTimes(64);
      engine.dispatch({ type: CommandType.SetValue, path: 'needle', payload: [candidate] });
      expect(engine.exportState().values.found).toBe(true);
    } finally {
      compare.mockRestore();
      engine.destroy();
    }
  });
});
