import { describe, expect, it, vi } from 'vitest';

import {
  ArityKind,
  AstNodeType,
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  EngineHistory,
  ErrorCode,
  Evaluator,
  FieldMetadataKey,
  FunctionRegistry,
  HiddenValueBehavior,
  MigrationPolicyKind,
  Parser,
  PrecisionMode,
  ResetMode,
  ResetScope,
  SchemaTransform,
  ValidationRuleName,
  WtEngine,
  WtProtocolError,
  WtValidation,
  applyMigrations,
  createRemoteValidator,
  ensureDefault,
  isAuthoringSchema,
  lintSchema,
  renamePath,
  type AuthoringSchema,
  type EngineValue,
  type ExportedEngineState,
  type WtPlugin,
  type WtSchema,
} from '../src';

describe('Phase 1 hardening: graph & transaction integrity', () => {
  it('stops notifying observers and discards queued commands if a subscriber destroys the engine', () => {
    const engine = new WtEngine();
    engine.compile({ a: { value: 1 } });
    const second = vi.fn();
    engine.subscribe(() => {
      engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 3 });
      engine.destroy();
    });
    engine.subscribe(second);
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 2 });
    expect(second).not.toHaveBeenCalled();
    expect(engine.isCompiled()).toBe(false);
  });

  it('stops plugin and subscriber delivery during a queued transaction that destroys the engine', () => {
    const engine = new WtEngine();
    const plugin = vi.fn();
    const listener = vi.fn();
    engine.registerPlugin({
      name: 'stop',
      init: () => {},
      onDestroy: () => {},
      afterTransaction: (changes) => {
        if (changes.changes.a === 2) engine.destroy();
      },
    });
    engine.registerPlugin({
      name: 'observe',
      init: () => {},
      onDestroy: () => {},
      afterTransaction: plugin,
    });
    engine.compile({ a: { value: 0 } });
    engine.subscribe((changes) => {
      listener(changes);
      if (changes.changes.a === 1) {
        for (const payload of [2, 3])
          engine.dispatch({ type: CommandType.SetValue, path: 'a', payload });
      }
    });
    engine.dispatch({ type: CommandType.SetValue, path: 'a', payload: 1 });
    expect(engine.isCompiled()).toBe(false);
    expect(plugin).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each(['plugin', 'listener'])(
    'stops compile notifications when a %s destroys the engine',
    (phase) => {
      const engine = new WtEngine();
      const later = vi.fn();
      if (phase === 'plugin') {
        engine.registerPlugin({
          name: 'stop',
          init: () => {},
          onDestroy: () => {},
          onCompile: () => engine.destroy(),
        });
        engine.registerPlugin({
          name: 'later',
          init: () => {},
          onDestroy: () => {},
          onCompile: later,
        });
      } else {
        engine.subscribeToCompiles(() => engine.destroy());
      }
      engine.subscribeToCompiles(later);
      engine.compile({ a: { value: 1 } });
      expect(later).not.toHaveBeenCalled();
      expect(engine.isCompiled()).toBe(false);
    },
  );

  it.each([
    ['DE89370400440532013000', String.raw`^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$`],
    ['name@example.org', String.raw`^\w+@\w+\.\w+$`],
    ['abc-12', '^[a-z]+-[0-9]+$'],
    ['A-1', '^([A-Z]){1,2}-([0-9]){1,2}$'],
    ['AA-AB', '^[A-Z]+-[A-Z]+$'],
    ['AA-AB', '^[A-Z]+(?:-|/)[A-Z]+$'],
    ['ABC123', String.raw`^(?:[A-Z])+(\d)+$`],
    ['abc12', '^[a-z]+[0-9]+$'],
    ['AB1234', String.raw`^[A-Z]{1,3}\d{1,4}$`],
    ['-12.34', String.raw`^[+-]?\d+(\.\d+)?$`],
    ['+1 212-555-0198', String.raw`^(\+1 )?\d{3}-?\d{3}-?\d{4}$`],
    ['12345-6789', String.raw`^\d{5}(-\d{4})?$`],
    ['abcdefgh', '^a?b?c?d?e?f?g?h?$'],
    ['abcdefgh', '^(a)?(b)?(c)?(d)?(e)?(f)?(g)?(h)?$'],
    ['a42', String.raw`^(a)?\d+$`],
    ['42', String.raw`^\d+(?:a){0,1}$`],
    ['abcdefgh', '^(a|b)(b|c)(c|d)(d|e)(e|f)(f|g)(g|h)(h|i)$'],
    ['abc12', String.raw`^\D+\d+$`],
    ['abc12', '^[^0-9]+[0-9]+$'],
    ['abc  ', String.raw`^\S+\s+$`],
    ['2026-12-15', String.raw`^\d{4}-\d{2}-\d{2}$`],
    ['12-345-6', String.raw`^\d{1,3}-\d{1,3}-\d{1,3}$`],
    [
      'a42b177e-85c2-49fb-b747-bfdc62c7d74b',
      '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',
    ],
  ])('allows disjoint or bounded repeats for %s', (input, pattern) => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: input },
      pattern: { value: pattern },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    expect(engine.exportState().values.matched).toBe(true);
    engine.destroy();
  });

  it.each([
    [String.raw`^\d+(px)?$`, '12px', '12'],
    [String.raw`^\d+(\.00)?$`, '25.00', '25'],
    [String.raw`^\d+(-\d{4})?$`, '12345-6789', '12345'],
    [String.raw`^(pre)?\w+$`, 'prefix', 'fix'],
    [String.raw`^(\+1 )?\d+$`, '+1 2125550198', '2125550198'],
    [String.raw`^\w+(@example\.com)?$`, 'name@example.com', 'name'],
  ])('allows an optional prefix or suffix in %s', (pattern, included, omitted) => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: included },
      pattern: { value: pattern },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    expect(engine.exportState().values.matched).toBe(true);
    engine.dispatch({ type: CommandType.SetValue, path: 'input', payload: omitted });
    expect(engine.exportState().values.matched).toBe(true);
    engine.destroy();
  });

  it('reuses the checked pattern and its disjoint class scan across input edits', () => {
    const engine = new WtEngine();
    const pattern = String.raw`^[A-Q]{1,3}\d{1,4}$`;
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
      engine.compile({
        input: { value: 'AB12' },
        pattern: { value: pattern },
        matched: { rule: 'MATCH(input, pattern)' },
      });
      for (const payload of ['A123', 'XYZ', 'Q1']) {
        engine.dispatch({ type: CommandType.SetValue, path: 'input', payload });
        expect(engine.exportState().values.matched).toBe(payload !== 'XYZ');
      }
      expect(compiled.filter((source) => source === pattern)).toHaveLength(1);
      expect(compiled.filter((source) => source === String.raw`(?=[A-Q])\d`)).toHaveLength(1);
      const setPattern = (payload: string) =>
        engine.dispatch({ type: CommandType.SetValue, path: 'pattern', payload });
      for (let i = 0; i < 256; i += 1) setPattern(`^unique${i}$`);
      setPattern(pattern);
      expect(compiled.filter((source) => source === pattern)).toHaveLength(2);
      expect(engine.exportState().values.matched).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      engine.destroy();
    }
  });

  it.each([
    '(a|aa)'.repeat(26) + '!',
    'a?'.repeat(26) + 'a'.repeat(26),
    'a{0,1}'.repeat(26) + 'a'.repeat(26),
    '(?=' + '(a|aa)'.repeat(26) + '!)',
    '(a|aa|aaa)'.repeat(6) + '!',
    '(ab)?'.repeat(9) + '!',
    '(a)?a+',
    'a+(a)?',
    String.raw`^(\d)?\d+$`,
    String.raw`^\d+([0-9])?$`,
    'a+(bc)?a+',
    'a+(?:[a-z]){0,1}',
    '(?:a)??a+',
    '.*x(x)?(x)?(x)?(x)?(x)?(x)?(x)?y',
    '^(a)?(b)?(c)?(d)?(e)?(f)?(g)?(h)?(i)?$',
    'a?b?c?d?e?f?g?h?i?!',
    'a?a+!',
    'a+[a-z]{0,1}!',
    'a+(a+){1}(a+){1}$',
    'a+(a+)?(a+)?$',
    '(a+)?a+b',
    'a+(?:)a+(?:)a+$',
    'a+b?a+b?a+$',
    'a+aa+$',
    '[A-Z]+AB[A-Z]+$',
    '[A-Z]+(?:A)[A-Z]+$',
    '[A-Z]+(?:-|A)[A-Z]+$',
    'a+(?:(?=a)a+)(?:(?=a)a+)$',
    '[a-z]+[a-z0-9]+[a-z0-9_]+$',
    'a+(b|)a+$',
    'a+(?:b|a+){0,1}$',
    'a+b{0,3}a+$',
    'a+b*a+$',
    'a+(?:b?a+)$',
    'a+(?!b)a+$',
    'a+(?<=a)a+$',
    'a+(?<!b)a+$',
    String.raw`\d+\w+!`,
    String.raw`\w+[^0-9]+!`,
    String.raw`\W+\s+!`,
    String.raw`\S+\D+!`,
    String.raw`a+\x61+!`,
    '.*a+!',
    'a+.*!',
    '.*(a+)!',
    'a+(.*)!',
    '(.*)a+!',
    '.*(?:a+)!',
    '.*((a+))!',
    '.*(a+b)!',
    'a+(?:.*b)!',
    '.*(?:x|a+)!',
    '(?:a+|x).*!',
    'a+(?:x|(?:.*))!',
    '(?:(?:.*)|x)a+!',
    'a+a{1,100}a+a{1,100}a+$',
    'a{1,100}a{1,100}$',
    `${'a{1,100}'.repeat(10)}$`,
    `${'a{0,100}'.repeat(10)}$`,
    'a{1,100}.a{1,100}.a{1,100}.a{1,100}$',
    '(ab){1,10}(ab){1,10}$',
    '^([A-Z])+([A-F])+$',
  ])('rejects overlapping wildcard repeats in %s', (pattern) => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: 'aaa!' },
      pattern: { value: pattern },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    expect(engine.exportState().errors.matched?.code).toBe(ErrorCode.EvalInvalidArgument);
    engine.destroy();
  });

  it('rejects chains of repeating MATCH tokens while retaining bounded formats', () => {
    const engine = new WtEngine();
    engine.compile({
      input: { value: '2026-12-15' },
      pattern: { value: 'a+a+a+a+a+b' },
      matched: { rule: 'MATCH(input, pattern)' },
    });
    const setPattern = (payload: string) =>
      engine.dispatch({ type: CommandType.SetValue, path: 'pattern', payload });
    for (const pattern of [
      'a+a+a+a+a+b',
      '.*.*.*.*!',
      String.raw`\w+\w+\w+!`,
      '(a{1,})(a+)(a*)!',
      'a+b+c+d+!',
    ]) {
      setPattern(pattern);
      expect(engine.exportState().errors.matched?.code).toBe(ErrorCode.EvalInvalidArgument);
    }
    for (const pattern of [
      String.raw`^\d{4}-\d{2}-\d{2}$`,
      String.raw`^\d+-\d+-\d+$`,
      String.raw`^\d+(-\d+)(-\d+)$`,
      String.raw`^.*(-\d+)$`,
      String.raw`^(\d+)(-\d+)(-\d+)$`,
      String.raw`^(?:\d+-\d+|\d+-\d+-\d+)$`,
    ]) {
      setPattern(pattern);
      expect(engine.exportState().values.matched).toBe(true);
    }
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'input',
      payload: '9cfc25fe-9be9-4c7e-9b4f-878d544d581d',
    });
    setPattern('^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$');
    expect(engine.exportState().values.matched).toBe(true);
  });

  it('rewires dynamic wildcard edges when PATCH_METADATA updates a rule', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 10 } } } },
      total: { rule: 'SUM(items[*].price)' },
    });
    engine.appendItem('items');
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'total',
      payload: { rule: 'SUM(items[*].price) * 2' },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 20 });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].price',
      payload: 20,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('total')).toEqual({ kind: 'value', value: 40 });
  });

  it('wires incoming wildcard edges when PATCH_METADATA adds an ad-hoc concrete path and cleans it up on RemoveItem', () => {
    const engine = new WtEngine();
    engine.compile({
      items: { collection: { itemSchema: { price: { value: 10 }, extra: { value: 0 } } } },
      extraSum: { rule: 'SUM(items[*].extra)' },
    });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].extra',
      payload: { value: 5 },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('extraSum')).toEqual({ kind: 'value', value: 5 });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].extra',
      payload: 15,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('extraSum')).toEqual({ kind: 'value', value: 15 });

    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].note',
      payload: { value: 'custom' },
      origin: CommandOrigin.System,
    });
    engine.removeItem('items', 0);
    expect(Object.hasOwn(engine.getSchema(), 'items[0].note')).toBe(false);
    expect(engine.getBlackboard().get('items[0].note')).toBeUndefined();
    expect(engine.getBlackboard().get('extraSum')).toEqual({ kind: 'value', value: 0 });
  });

  it('wires dynamic wildcard edges owned by newly appended rows', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            price: { value: 10 },
            share: { rule: 'price / SUM(items[*].price)' },
          },
        },
      },
    });
    engine.appendItem('items');
    engine.appendItem('items');
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].price',
      payload: 30,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].share')).toEqual({ kind: 'value', value: 0.75 });
    expect(engine.getBlackboard().get('items[1].share')).toEqual({ kind: 'value', value: 0.25 });
  });

  it('preserves wildcard edges in both directions after preview([RemoveItem]) and rolled-back RemoveItem', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            price: { value: 10 },
            share: { rule: 'price / SUM(items[*].price)' },
          },
        },
      },
    });
    engine.appendItem('items');
    engine.appendItem('items');
    engine.preview([
      { type: CommandType.RemoveItem, path: 'items', index: 0, origin: CommandOrigin.User },
    ]);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[1].price',
      payload: 30,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].share')).toEqual({ kind: 'value', value: 0.25 });
    expect(engine.getBlackboard().get('items[1].share')).toEqual({ kind: 'value', value: 0.75 });
  });

  it('validates itemSchema expression syntax at compile() and rolls back partial AppendItem failures cleanly', () => {
    const syntaxEngine = new WtEngine();
    expect(() =>
      syntaxEngine.compile({
        items: { collection: { itemSchema: { a: { value: 1 }, bad: { rule: '1 + *' } } } },
      }),
    ).toThrowError(WtProtocolError);

    const runtimeEngine = new WtEngine();
    let shouldThrow = false;
    runtimeEngine.registerFunction('MAYBE_THROW', { kind: ArityKind.Exact, count: 1 }, ([v]) => {
      if (shouldThrow) throw new Error('boom');
      return v ?? 0;
    });
    runtimeEngine.compile({
      items: {
        collection: {
          itemSchema: {
            a: { value: 1 },
            b: { rule: 'MAYBE_THROW(a)' },
          },
        },
      },
    });
    shouldThrow = true;
    expect(() =>
      runtimeEngine.preview([
        { type: CommandType.AppendItem, path: 'items', origin: CommandOrigin.User },
      ]),
    ).toThrow('boom');
    expect(Object.keys(runtimeEngine.getSchema())).toEqual(['items']);
    expect(runtimeEngine.getCollectionRows('items')).toEqual([]);
  });

  it('clears deletedPaths when Delete is followed by PatchMetadata value in the same transaction', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 }, y: { rule: 'x * 2' } });
    const cs = engine.execute([
      { type: CommandType.Delete, path: 'x', origin: CommandOrigin.User },
      {
        type: CommandType.PatchMetadata,
        path: 'x',
        payload: { value: 42 },
        origin: CommandOrigin.System,
      },
    ]);
    expect(cs.deletedPaths).toEqual([]);
    expect(engine.getBlackboard().get('x')).toEqual({ kind: 'value', value: 42 });
    expect(engine.getBlackboard().get('y')).toEqual({ kind: 'value', value: 84 });
  });

  it('avoids split-brain rollback when a visibility custom function throws during commit preparation', () => {
    const engine = new WtEngine();
    engine.registerFunction('BOOM', { kind: ArityKind.Exact, count: 1 }, ([v]) => {
      if (v === 2) throw new Error('visibility boom');
      return true;
    });
    engine.compile({
      x: { value: 1 },
      note: {
        value: 'hi',
        visibility: { rule: 'BOOM(x)', onHide: HiddenValueBehavior.Preserve },
      },
      items: { collection: { itemSchema: { price: { value: 10 } } } },
    });
    expect(() =>
      engine.batch((dispatch) => {
        dispatch({
          type: CommandType.AppendItem,
          path: 'items',
          payload: { price: 50 },
          origin: CommandOrigin.User,
        });
        dispatch({
          type: CommandType.SetValue,
          path: 'x',
          payload: 2,
          origin: CommandOrigin.User,
        });
      }),
    ).toThrow('visibility boom');
    expect(engine.getCollectionRows('items')).toEqual([]);
    expect(engine.getBlackboard().get('x')).toEqual({ kind: 'value', value: 1 });
    expect(engine.getBlackboard().get('items[0].price')).toBeUndefined();
  });

  it('evaluates newly materialized itemSchema computed fields in topological order on importState()', () => {
    const schema: WtSchema = {
      items: {
        collection: {
          itemSchema: {
            total: { rule: 'sub + 1' },
            sub: { rule: 'qty * price' },
            qty: { value: 2 },
            price: { value: 50 },
          },
        },
      },
    };
    const source = new WtEngine();
    source.compile(schema);
    source.appendItem('items');
    const exported = source.exportState();

    const target = new WtEngine();
    target.compile(schema);
    target.importState(exported);
    expect(target.getBlackboard().get('items[0].sub')).toEqual({ kind: 'value', value: 100 });
    expect(target.getBlackboard().get('items[0].total')).toEqual({ kind: 'value', value: 101 });
  });

  it('rejects rowKeySeq overflow, duplicate rowKeys, and malformed importState() inputs with WtProtocolError', () => {
    const engine = new WtEngine({ maxCollectionRows: 2 });
    engine.compile({ items: { collection: { itemSchema: { price: { value: 1 } } } } });

    const assertInvalid = (raw: unknown) => {
      try {
        engine.importState(raw as ExportedEngineState);
        expect.unreachable('Expected WtProtocolError');
      } catch (error) {
        expect(error).toBeInstanceOf(WtProtocolError);
        expect((error as WtProtocolError).code).toBe(ErrorCode.InvalidCommand);
      }
    };

    assertInvalid(null);
    assertInvalid({ version: 1, values: null, errors: {} });
    assertInvalid({
      version: 1,
      values: { 'items[0].price': 1 },
      errors: {},
      rowKeys: { items: [{ key: 'items#9007199254740992', index: 0 }] },
    });
    assertInvalid({
      version: 1,
      values: { 'items[0].price': 1, 'items[1].price': 2 },
      errors: {},
      rowKeys: {
        items: [
          { key: 'dup', index: 0 },
          { key: 'dup', index: 1 },
        ],
      },
    });
  });

  it('preserves pre-existing rows of empty itemSchema collections when importState() rolls back', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 }, items: { collection: { itemSchema: {} } } });
    engine.appendItem('items');
    expect(() =>
      engine.importState({
        version: 1,
        values: { x: Number.NaN },
        errors: {},
        rowKeys: { items: [{ key: 'items#1', index: 0 }] },
      }),
    ).toThrow(WtProtocolError);
    expect(engine.getCollectionRows('items')).toEqual([{ key: 'items#1', index: 0 }]);
  });

  it('rejects wildcard visibility cycles at compile() time via dynamic edges', () => {
    const engine = new WtEngine();
    try {
      engine.compile({
        items: { collection: { itemSchema: { price: { value: 10 } } } },
        'items[0].price': {
          value: 10,
          visibility: { rule: 'flag', onHide: HiddenValueBehavior.Omit },
        },
        flag: {
          value: true,
          visibility: { rule: 'SUM(items[*].price) > 0', onHide: HiddenValueBehavior.Omit },
        },
      });
      expect.unreachable('Expected CompileCycleDetected');
    } catch (error) {
      expect(error).toBeInstanceOf(WtProtocolError);
      expect((error as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
    }
  });

  it('enforces collection limits on PATCH_METADATA introducing new concrete rows', () => {
    const engine = new WtEngine({ maxCollectionRows: 1, maxCollectionIndex: 2 });
    engine.compile({ items: { collection: { itemSchema: { price: { value: 1 } } } } });
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'items[5].price',
        payload: { value: 10 },
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);

    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].price',
      payload: { value: 10 },
      origin: CommandOrigin.System,
    });
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'items[1].price',
        payload: { value: 20 },
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);
  });

  it('clears fields staged earlier in the same batch when importState() omits them', () => {
    const engine = new WtEngine();
    engine.compile({ x: {} });
    engine.batch((dispatch) => {
      dispatch({
        type: CommandType.SetValue,
        path: 'x',
        payload: 99,
        origin: CommandOrigin.User,
      });
      engine.importState({ version: 1, values: {}, errors: {} });
    });
    expect(engine.getBlackboard().get('x')).toBeUndefined();
  });
});

describe('Phase 1 hardening: prototype safety, isolation, DoS & async timeout', () => {
  it('blocks Object.prototype lookups and __proto__ mutations across core helpers', () => {
    const engine = new WtEngine();
    expect(() => engine.compile({ x: { rule: 'toString' } })).toThrowError(WtProtocolError);
    expect(lintSchema({ x: { rule: 'toString' } }).ok).toBe(false);

    engine.compile({ toString: { value: 'a' } });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'toString',
      payload: 'b',
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('toString')).toEqual({ kind: 'value', value: 'b' });

    const clean = new WtEngine();
    clean.compile({ x: { value: 1 } });
    expect(clean.explain('toString').exists).toBe(false);
    expect(() =>
      clean.dispatch({
        type: CommandType.PatchMetadata,
        path: '__proto__',
        payload: { value: 123 },
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);

    const evaluator = new Evaluator(FunctionRegistry.createWithBuiltins());
    const badOp = evaluator.evaluate(
      {
        type: AstNodeType.BinaryExpression,
        operator: 'toString' as '+',
        left: { type: AstNodeType.Literal, value: 1 },
        right: { type: AstNodeType.Literal, value: 2 },
      },
      {},
    );
    expect(badOp.ok).toBe(false);

    expect(() =>
      new SchemaTransform({ schemaRegistry: {} }).transform({
        version: '1.0',
        fields: { items: { type: 'collection', collection: { itemSchema: 'constructor' } } },
      }),
    ).toThrowError(WtProtocolError);

    const protoSchema = JSON.parse(
      '{"version":"1.0","fields":{"__proto__":{"type":"number","value":1}}}',
    ) as AuthoringSchema;
    expect(() => new SchemaTransform().transform(protoSchema)).toThrowError(WtProtocolError);

    const emptyState: ExportedEngineState = { version: 1, values: {}, errors: {} };
    expect(Object.hasOwn(renamePath(emptyState, 'toString', 'label').values, 'label')).toBe(false);
    expect(ensureDefault(emptyState, 'toString', 'x').values['toString']).toBe('x');

    const colEngine = new WtEngine();
    colEngine.compile({ toString: { collection: { itemSchema: { x: { value: 1 } } } } });
    expect(() => colEngine.importState({ version: 1, values: {}, errors: {} })).not.toThrow();
  });

  it('rejects non-plain records in commands', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 } });
    const protoPayload = Object.create({ value: 42 }) as Record<string, unknown>;
    expect(() =>
      engine.dispatch({
        type: CommandType.PatchMetadata,
        path: 'x',
        payload: protoPayload,
        origin: CommandOrigin.System,
      }),
    ).toThrowError(WtProtocolError);
  });

  it('preserves read-only isolation in explain(), PatchMetadata, custom functions, SchemaTransform, and applyMigrations()', () => {
    const engine = new WtEngine();
    engine.registerFunction('MUTATE_ARR', { kind: ArityKind.Exact, count: 1 }, ([arg]) => {
      if (Array.isArray(arg)) {
        arg.push('mutated');
        return arg.length;
      }
      return 0;
    });
    engine.compile({
      tags: { value: ['a'] },
      count: { rule: 'MUTATE_ARR(tags)' },
    });
    expect(engine.getBlackboard().get('tags')).toEqual({ kind: 'value', value: ['a'] });

    const explained = engine.explain('tags');
    if (Array.isArray(explained.value)) {
      explained.value.push('hacked');
    }
    expect(engine.getBlackboard().get('tags')).toEqual({ kind: 'value', value: ['a'] });

    let pendingExplained: EngineValue | undefined;
    const plugin: WtPlugin = {
      name: 'peek-explain',
      init: () => {},
      deriveCommands: (_cs, view) => {
        pendingExplained = view.explain('tags').value;
        return [];
      },
      onDestroy: () => {},
    };
    engine.registerPlugin(plugin);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'tags',
      payload: ['a', 'b'],
      origin: CommandOrigin.User,
    });
    expect(pendingExplained).toEqual(['a', 'b']);

    const patchPayload = { value: [1] as EngineValue };
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'tags',
      payload: patchPayload,
      origin: CommandOrigin.System,
    });
    (patchPayload.value as number[]).push(2);
    expect(engine.getSchema()['tags']?.value).toEqual([1]);

    const authoring: AuthoringSchema = {
      version: '1.0',
      fields: {
        tags: {
          type: 'text',
          value: ['x'],
          validations: [{ rule: ValidationRuleName.Required, message: 'req' }],
        },
      },
    };
    const transformed = new SchemaTransform().transform(authoring);
    expect(transformed.coreSchema['tags']?.value).not.toBe(authoring.fields['tags']?.value);
    expect(transformed.coreSchema['tags']?.validations).not.toBe(
      authoring.fields['tags']?.validations,
    );

    const liveSchema: WtSchema = { old: { value: 1 } };
    applyMigrations(
      { version: 1, schemaVersion: '1.0', values: {}, errors: {} },
      liveSchema,
      '2.0',
      [
        {
          from: '1.0',
          to: '2.0',
          migrate: (state, s) => {
            s['mutated'] = { value: 99 };
            return state;
          },
        },
      ],
    );
    expect(Object.hasOwn(liveSchema, 'mutated')).toBe(false);
    expect(isAuthoringSchema({ version: '1.0', fields: [] } as unknown as AuthoringSchema)).toBe(
      false,
    );
  });

  it('keeps EngineHistory consistent on listener throw, failed migrate(), and throwing plugin onCompile()', () => {
    const engine = new WtEngine();
    engine.compile({ x: { value: 1 } });
    const history = new EngineHistory(engine);
    history.attach();
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 2,
      origin: CommandOrigin.User,
    });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 3,
      origin: CommandOrigin.User,
    });

    let observedValueDuringUndo: EngineValue | undefined;
    const unsub = history.subscribe(() => {
      const node = engine.getBlackboard().get('x');
      observedValueDuringUndo = node?.kind === 'value' ? node.value : undefined;
    });
    history.undo();
    expect(observedValueDuringUndo).toBe(2);
    unsub();

    let callCount = 0;
    expect(() =>
      history.migrate({
        kind: MigrationPolicyKind.Transform,
        transform: (snap) => {
          callCount += 1;
          if (callCount === 3) throw new Error('redo migrate fail');
          return { ...snap, schemaVersion: '2.0' };
        },
      }),
    ).toThrow('redo migrate fail');
    expect(history.depth()).toEqual({ undo: 1, redo: 1 });
    expect(history.undo()).toBe(true);

    const loggedErrors: unknown[][] = [];
    const isolatedEngine = new WtEngine({
      logger: {
        error: (...args: unknown[]) => {
          loggedErrors.push(args);
        },
      },
    });
    isolatedEngine.compile({ x: { value: 1 } });
    const isolatedHistory = new EngineHistory(isolatedEngine);
    isolatedHistory.attach();
    isolatedEngine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 2,
      origin: CommandOrigin.User,
    });
    expect(isolatedHistory.depth()).toEqual({ undo: 1, redo: 0 });

    const afterPluginCompile = vi.fn();
    const afterListener = vi.fn();
    isolatedEngine.registerPlugin({
      name: 'bad-compile',
      init: () => {},
      onCompile: () => {
        throw new Error('onCompile boom');
      },
      onDestroy: () => {},
    });
    isolatedEngine.registerPlugin({
      name: 'good-compile',
      init: () => {},
      onCompile: afterPluginCompile,
      onDestroy: () => {},
    });
    isolatedEngine.subscribeToCompiles(() => {
      throw new Error('listener boom');
    });
    isolatedEngine.subscribeToCompiles(afterListener);

    expect(() => isolatedEngine.compile({ y: { value: 10 } })).not.toThrow();
    expect(afterPluginCompile).toHaveBeenCalledTimes(1);
    expect(afterListener).toHaveBeenCalledTimes(1);
    expect(loggedErrors.some((args) => args[0] === 'Plugin onCompile error:')).toBe(true);
    expect(loggedErrors.some((args) => args[0] === 'Compile listener error:')).toBe(true);
    expect(isolatedEngine.getBlackboard().get('y')).toEqual({ kind: 'value', value: 10 });
    expect(isolatedHistory.depth()).toEqual({ undo: 0, redo: 0 });
    isolatedHistory.detach();
    history.detach();
  });

  it('rejects ReDoS patterns in MATCH, validates emails in linear time, and bounds recursion/depth', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({
      nested: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "((a)+)+$")' },
      alt: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "(a|a)+$")' },
      brace: { rule: 'MATCH("aaaaaaaaaaaaaaaaaaaaaaaaa!", "(a+){20}$")' },
      backref: { rule: 'MATCH("aa", "(a+)\\\\1")' },
      openOver: { rule: 'MATCH("a", "a{101,}")' },
      openHuge: { rule: 'MATCH("a", "a{999999999,}")' },
      openMinOk: { rule: 'MATCH("aa", "a{1,}")' },
      openEdgeOk: { rule: `MATCH("${'a'.repeat(100)}", "a{100,}")` },
      safe: { rule: 'MATCH("DE89370400440532013000", "^[A-Z]{2}\\\\d{2}[A-Z0-9]{11,30}$")' },
      emailBadDots: {
        value: 'a@b..c',
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      emailBadLead: {
        value: 'a@..b',
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      emailLong: {
        value: `a@${'.'.repeat(30_000)} `,
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      emailOk: {
        value: 'user.name+tag@example.co.uk',
        validations: [{ rule: ValidationRuleName.Email, message: 'bad' }],
      },
      arr: { value: [] },
    });

    for (const key of ['nested', 'alt', 'brace', 'backref', 'openOver', 'openHuge']) {
      const node = engine.getBlackboard().get(key);
      expect(node?.kind).toBe('error');
      if (node?.kind === 'error') {
        expect(node.error.code).toBe(ErrorCode.EvalInvalidArgument);
      }
    }
    expect(engine.getBlackboard().get('openMinOk')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('openEdgeOk')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('safe')).toEqual({ kind: 'value', value: true });
    expect(validation.validateField('emailBadDots').valid).toBe(false);
    expect(validation.validateField('emailBadLead').valid).toBe(false);
    expect(validation.validateField('emailLong').valid).toBe(false);
    expect(validation.validateField('emailOk').valid).toBe(true);

    expect(() => new Parser({ maxDepth: Number.NaN })).toThrowError(WtProtocolError);
    expect(() => new Parser({ maxDepth: 0 })).toThrowError(WtProtocolError);
    const parser = new Parser();
    const longBinary = parser.parse(Array(500).fill('1').join('+'));
    expect(longBinary.ok).toBe(false);
    if (!longBinary.ok) {
      expect(longBinary.error.code).toBe(ErrorCode.ParseMaxDepthExceeded);
    }
    const longChain = parser.parse(`a${'.b'.repeat(500)}`);
    expect(longChain.ok).toBe(false);
    if (!longChain.ok) {
      expect(longChain.error.code).toBe(ErrorCode.ParseMaxDepthExceeded);
    }

    expect(() =>
      new SchemaTransform({
        schemaRegistry: {
          Node: {
            version: '1.0',
            fields: { children: { type: 'collection', collection: { itemSchema: 'Node' } } },
          },
        },
      }).transform({
        version: '1.0',
        fields: { root: { type: 'collection', collection: { itemSchema: 'Node' } } },
      }),
    ).toThrowError(WtProtocolError);

    const circular: EngineValue[] = [];
    circular.push(circular);
    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'arr',
        payload: circular,
        origin: CommandOrigin.User,
      }),
    ).toThrowError(WtProtocolError);
  });

  it('fails closed when createRemoteValidator hits internal timeout and cleans up AsyncValidationService on engine.destroy()', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );
    try {
      const engine = new WtEngine();
      const validation = new WtValidation(engine);
      engine.compile({ email: { value: 'a@b.com' } });
      const asyncService = new AsyncValidationService(validation, {
        debounceMs: 0,
        timeoutMs: 5000,
      });
      asyncService.registerAsyncValidator(
        'email',
        createRemoteValidator('https://example.invalid/check', { timeoutMs: 15 }),
      );
      const res = await asyncService.validateAsync('email', 'a@b.com');
      const summary = await validation.getValidationSummary();
      expect(res.valid).toBe(false);
      expect(summary.valid).toBe(false);
      expect(summary.ready).toBe(false);

      const postDestroyValidator = vi.fn(async () => ({ path: 'email', valid: true }));
      asyncService.registerAsyncValidator('email', postDestroyValidator);
      engine.destroy();
      const afterDestroy = await asyncService.validateAsync('email', 'b@c.com');
      expect(afterDestroy.valid).toBe(true);
      expect(postDestroyValidator).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('preserves adHocRowPrefixes across failed recompile rollback so RemoveItem removes ad-hoc fields', () => {
    const engine = new WtEngine();
    engine.compile({
      items: {
        collection: {
          itemSchema: { name: { value: '' } },
        },
      },
    });
    engine.appendItem('items', { name: 'row-0' });
    engine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'items[0].extraNote',
      payload: { [FieldMetadataKey.Value]: 'ad-hoc' },
      origin: CommandOrigin.System,
    });
    expect(engine.getBlackboard().get('items[0].extraNote')).toEqual({
      kind: 'value',
      value: 'ad-hoc',
    });

    // Trigger a post-clearState() cycle failure so restoreEngineStateBackup() actually runs
    let cycleErr: unknown;
    try {
      engine.compile({
        a: { rule: 'b + 1' },
        b: { rule: 'a + 1' },
      });
    } catch (error) {
      cycleErr = error;
    }
    expect(cycleErr).toBeInstanceOf(WtProtocolError);
    expect((cycleErr as WtProtocolError).code).toBe(ErrorCode.CompileCycleDetected);
    expect(engine.getBlackboard().get('items[0].extraNote')).toEqual({
      kind: 'value',
      value: 'ad-hoc',
    });

    // Removing row 0 must still remove the ad-hoc patched field from both schema and blackboard
    engine.removeItem('items', 0);
    expect(Object.hasOwn(engine.getSchema(), 'items[0].extraNote')).toBe(false);
    expect(engine.getBlackboard().get('items[0].extraNote')).toBeUndefined();
  });

  it('isolates throwing custom loggers, skips failed plugin.init() registrations, and isolates plugin.onDestroy()', () => {
    // (a) Throwing logger.error() during failing plugin.onCompile() and compileListener must not throw
    const badLoggerEngine = new WtEngine({
      logger: {
        error: () => {
          throw new Error('logger error boom');
        },
        warn: () => {
          throw new Error('logger warn boom');
        },
      },
    });
    const survivingListener = vi.fn();
    badLoggerEngine.registerPlugin({
      name: 'bad-on-compile',
      init: () => {},
      onCompile: () => {
        throw new Error('onCompile boom');
      },
      onDestroy: () => {},
    });
    badLoggerEngine.subscribeToCompiles(() => {
      throw new Error('listener boom');
    });
    badLoggerEngine.subscribeToCompiles(survivingListener);
    expect(() => badLoggerEngine.compile({ a: { value: 5 } })).not.toThrow();
    expect(survivingListener).toHaveBeenCalledTimes(1);
    expect(badLoggerEngine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 5 });

    // Throwing logger.error() during a throwing custom validator still returns failed ValidationResult
    const badLoggerValidation = new WtValidation(badLoggerEngine);
    badLoggerValidation.registerValidator('explodes', () => {
      throw new Error('validator boom');
    });
    badLoggerEngine.compile({
      a: {
        value: 'x',
        validations: [{ rule: 'explodes', message: 'Validator failed' }],
      },
    });
    const validationRes = badLoggerValidation.validateField('a');
    expect(validationRes.valid).toBe(false);
    expect(validationRes.errors).toHaveLength(1);

    // (b) Plugin whose init() throws is NOT registered and never receives later lifecycle callbacks
    const onCompile = vi.fn();
    const deriveCommands = vi.fn(() => []);
    const afterTransaction = vi.fn();
    const onDestroy = vi.fn();
    const engine = new WtEngine({ logger: {} });
    expect(() =>
      engine.registerPlugin({
        name: 'bad-init',
        init: () => {
          throw new Error('init boom');
        },
        onCompile,
        deriveCommands,
        afterTransaction,
        onDestroy,
      }),
    ).toThrow('init boom');

    engine.compile({ x: { value: 1 } });
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'x',
      payload: 2,
      origin: CommandOrigin.User,
    });
    engine.destroy();
    expect(onCompile).not.toHaveBeenCalled();
    expect(deriveCommands).not.toHaveBeenCalled();
    expect(afterTransaction).not.toHaveBeenCalled();
    expect(onDestroy).not.toHaveBeenCalled();

    // (c) Throwing plugin.onDestroy() still destroys remaining plugins and resets engine state
    const secondDestroy = vi.fn();
    const destroyErrors: unknown[][] = [];
    const destroyEngine = new WtEngine({
      logger: {
        error: (...args: unknown[]) => destroyErrors.push(args),
      },
    });
    destroyEngine.registerPlugin({
      name: 'bad-destroy',
      init: () => {},
      onDestroy: () => {
        throw new Error('destroy boom');
      },
    });
    destroyEngine.registerPlugin({
      name: 'good-destroy',
      init: () => {},
      onDestroy: secondDestroy,
    });
    destroyEngine.compile({ z: { value: 99 } });
    expect(() => destroyEngine.destroy()).not.toThrow();
    expect(secondDestroy).toHaveBeenCalledTimes(1);
    expect(destroyErrors.some((args) => args[0] === 'Plugin onDestroy error:')).toBe(true);
    expect(destroyEngine.isCompiled()).toBe(false);
    expect(destroyEngine.getBlackboard().get('z')).toBeUndefined();
  });

  it('rejects nested alternation, non-repeating wrapper, and optional quantifier ReDoS patterns in MATCH()', () => {
    const engine = new WtEngine();
    engine.compile({
      wrappedAlt: { rule: 'MATCH("a!", "^((a|aa))+$")' },
      optionalPlus: { rule: 'MATCH("a!", "((a+)?)+$")' },
      exactOnePlus: { rule: 'MATCH("a!", "((a+){1})+$")' },
      optionalAlt: { rule: 'MATCH("a!", "((a|aa)?)+$")' },
      chainedBrace: { rule: 'MATCH("a", "((a{100}){1}){100}")' },
      optionalInsidePlus: { rule: 'MATCH("a!", "^(a?a)+$")' },
      braceOptInsidePlus: { rule: 'MATCH("a!", "^(a{0,1}a)+$")' },
      nonCaptureSafe: { rule: 'MATCH("ab", "^(?:ab)+$")' },
      namedSafe: { rule: 'MATCH("12", "^(?<num>\\\\d{2})$")' },
      optionalGroupSafe: { rule: 'MATCH("+12345678901", "^(\\\\+1)?\\\\d{10}$")' },
    });
    for (const bad of [
      'wrappedAlt',
      'optionalPlus',
      'exactOnePlus',
      'optionalAlt',
      'chainedBrace',
      'optionalInsidePlus',
      'braceOptInsidePlus',
    ]) {
      const node = engine.getBlackboard().get(bad);
      expect(node?.kind).toBe('error');
      if (node?.kind === 'error') {
        expect(node.error.code).toBe(ErrorCode.EvalInvalidArgument);
      }
    }
    expect(engine.getBlackboard().get('nonCaptureSafe')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('namedSafe')).toEqual({ kind: 'value', value: true });
    expect(engine.getBlackboard().get('optionalGroupSafe')).toEqual({ kind: 'value', value: true });
  });

  it('strips outer $item.index inside PrecisionMode.Decimal SUM_IF()', () => {
    const schema = {
      groups: {
        collection: {
          itemSchema: {
            nums: { value: [10, 20] },
            total: { rule: 'SUM_IF(nums, $item.index == 0, $item)' },
          },
        },
      },
    };
    const standard = new WtEngine({ defaultPrecision: PrecisionMode.Standard });
    standard.compile(schema);
    standard.appendItem('groups');

    const decimal = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
    decimal.compile(schema);
    decimal.appendItem('groups');

    const stdNode = standard.getBlackboard().get('groups[0].total');
    const decNode = decimal.getBlackboard().get('groups[0].total');
    expect(stdNode?.kind).toBe('error');
    expect(decNode?.kind).toBe('error');
    if (stdNode?.kind === 'error' && decNode?.kind === 'error') {
      expect(decNode.error.code).toBe(stdNode.error.code);
    }
  });

  it('evaluates $parent wildcards and relative nested itemSchema wildcards accurately', () => {
    const engine = new WtEngine();
    engine.compile({
      groups: {
        collection: {
          itemSchema: {
            items: {
              collection: {
                itemSchema: {
                  amount: { value: 0 },
                  groupTotal: { rule: 'SUM($parent.items[*].amount)' },
                },
              },
            },
            subtotal: { rule: 'SUM(items[*].amount)' },
          },
        },
      },
    });
    engine.appendItem('groups');
    engine.appendItem('groups');
    engine.appendItem('groups[0].items', { amount: 10 });
    engine.appendItem('groups[0].items', { amount: 25 });
    engine.appendItem('groups[1].items', { amount: 100 });

    expect(engine.getBlackboard().get('groups[0].subtotal')).toEqual({ kind: 'value', value: 35 });
    expect(engine.getBlackboard().get('groups[0].items[0].groupTotal')).toEqual({
      kind: 'value',
      value: 35,
    });
    expect(engine.getBlackboard().get('groups[0].items[1].groupTotal')).toEqual({
      kind: 'value',
      value: 35,
    });
    expect(engine.getBlackboard().get('groups[1].subtotal')).toEqual({ kind: 'value', value: 100 });
    expect(engine.getBlackboard().get('groups[1].items[0].groupTotal')).toEqual({
      kind: 'value',
      value: 100,
    });

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'groups[0].items[0].amount',
      payload: 15,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('groups[0].subtotal')).toEqual({ kind: 'value', value: 40 });
    expect(engine.getBlackboard().get('groups[0].items[1].groupTotal')).toEqual({
      kind: 'value',
      value: 40,
    });
  });

  it('isolates throwing custom functions in expression validation during compile, dispatch, and async timeout', async () => {
    const logged: unknown[][] = [];
    const engine = new WtEngine({
      logger: { error: (...args: unknown[]) => logged.push(args) },
    });
    engine.registerFunction('BOOM_VAL', { kind: ArityKind.Exact, count: 1 }, ([v]) => {
      if (v === 2) throw new Error('expr boom');
      return true;
    });
    const validation = new WtValidation(engine);
    const onCompile = vi.fn();
    const afterTransaction = vi.fn();
    const subListener = vi.fn();
    engine.registerPlugin({
      name: 'observer',
      init: () => {},
      onCompile,
      afterTransaction,
      onDestroy: () => {},
    });
    const compileListener = vi.fn();
    engine.subscribeToCompiles(compileListener);
    engine.subscribe(subListener);
    validation.subscribeToValidations(() => {});

    expect(() =>
      engine.compile({
        a: { value: 2, validations: [{ rule: 'BOOM_VAL(a)', message: 'invalid a' }] },
      }),
    ).not.toThrow();
    expect(onCompile).toHaveBeenCalledTimes(1);
    expect(compileListener).toHaveBeenCalledTimes(1);
    expect(validation.validateField('a').valid).toBe(false);

    engine.dispatch({
      type: CommandType.SetValue,
      path: 'a',
      payload: 1,
      origin: CommandOrigin.User,
    });
    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 2,
        origin: CommandOrigin.User,
      }),
    ).not.toThrow();
    expect(afterTransaction).toHaveBeenCalledTimes(2);
    expect(subListener).toHaveBeenCalledTimes(2);
    expect(logged.length).toBeGreaterThan(0);

    const asyncService = new AsyncValidationService(validation, { debounceMs: 0, timeoutMs: 20 });
    asyncService.registerAsyncValidator(
      'a',
      ({ signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const timedOut = await asyncService.validateAsync('a', 2);
    expect(timedOut.valid).toBe(false);
    await expect(asyncService.waitForPending()).resolves.toHaveLength(1);
    asyncService.destroy();
  });

  it('handles reentrant destroy(), destroy() inside active batch(), and throwing asyncSource.destroy()', () => {
    const engine = new WtEngine({ logger: {} });
    let destroyCalls = 0;
    engine.registerPlugin({
      name: 'reentrant-destroy',
      init: () => {},
      onDestroy: () => {
        destroyCalls += 1;
        engine.destroy();
      },
    });
    engine.compile({ a: { value: 1 } });
    expect(() => engine.destroy()).not.toThrow();
    expect(destroyCalls).toBe(1);

    const commitEngine = new WtEngine({ logger: {} });
    commitEngine.compile({ a: { value: 1 } });
    commitEngine.batch((dispatch) => {
      dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 99,
        origin: CommandOrigin.User,
      });
      commitEngine.destroy();
    });
    expect(commitEngine.isCompiled()).toBe(false);
    expect(commitEngine.getBlackboard().get('a')).toBeUndefined();

    const rollbackEngine = new WtEngine({ logger: {} });
    rollbackEngine.compile({
      items: { collection: { itemSchema: { x: { value: 1 } } } },
    });
    rollbackEngine.appendItem('items', { x: 7 });
    expect(() =>
      rollbackEngine.batch((dispatch) => {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'items',
          index: 0,
          origin: CommandOrigin.User,
        });
        rollbackEngine.destroy();
        throw new Error('after destroy');
      }),
    ).toThrow('after destroy');
    expect(rollbackEngine.getBlackboard().get('items[0].x')).toBeUndefined();
    expect(rollbackEngine.getCollectionRows('items')).toEqual([]);

    const cleanupEngine = new WtEngine({ logger: {} });
    const cleanupValidation = new WtValidation(cleanupEngine);
    cleanupEngine.compile({
      a: { value: 1, validations: [{ rule: ValidationRuleName.Required, message: 'req' }] },
    });
    cleanupValidation.setAsyncValidationSource({
      getResolvedResults: () => [],
      waitForPending: async () => [],
      destroy: () => {
        throw new Error('async destroy boom');
      },
    });
    expect(() => cleanupValidation.destroy()).not.toThrow();
    expect(cleanupValidation.validateField('a').valid).toBe(true);
  });

  it('rejects AppendItem scalar overrides on group: true fields and marks throwing cross-field validators impure', () => {
    const engine = new WtEngine({ logger: {} });
    engine.compile({
      items: {
        collection: {
          itemSchema: {
            grp: { group: true },
            'grp.name': { value: 'ok' },
          },
        },
      },
    });
    expect(() => engine.appendItem('items', { grp: 'hacked' })).toThrowError(
      expect.objectContaining({ code: ErrorCode.InvalidCommand }),
    );
    expect(engine.getCollectionRows('items')).toEqual([]);

    engine.appendItem('items', { 'grp.name': 'edited' });
    engine.dispatch({
      type: CommandType.Reset,
      path: 'items[0]',
      payload: { mode: ResetMode.ToSchemaDefault, scope: ResetScope.Subtree },
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('items[0].grp')).toBeUndefined();
    expect(engine.getBlackboard().get('items[0].grp.name')).toEqual({ kind: 'value', value: 'ok' });

    const valEngine = new WtEngine({ logger: {} });
    const validation = new WtValidation(valEngine);
    validation.registerValidator('crossThrow', (_val, ctx) => {
      const other = ctx.engine.getBlackboard().get('other');
      if (other?.kind === 'value' && other.value === null) {
        throw new Error('missing other');
      }
      return true;
    });
    valEngine.compile({
      other: { value: null },
      target: { value: 'v', validations: [{ rule: 'crossThrow', message: 'bad' }] },
    });
    expect(validation.validateField('target').valid).toBe(false);
    valEngine.dispatch({
      type: CommandType.SetValue,
      path: 'other',
      payload: 'ready',
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('target').valid).toBe(true);
  });

  it('requires strict boolean true from async validators', async () => {
    const engine = new WtEngine({ logger: {} });
    const validation = new WtValidation(engine);
    engine.compile({ code: { value: 'abc' } });
    const asyncService = new AsyncValidationService(validation, { debounceMs: 0 });
    asyncService.registerAsyncValidator('code', async () => ({
      path: 'code',
      valid: 'false' as unknown as boolean,
      message: 'not boolean true',
    }));
    const res = await asyncService.validateAsync('code', 'abc');
    expect(res.valid).toBe(false);
    asyncService.destroy();
  });

  it('isolates throwing EngineHistory listeners and avoids caching mid-transaction validateField()', () => {
    const logged: unknown[][] = [];
    const engine = new WtEngine({
      logger: { error: (...args: unknown[]) => logged.push(args) },
    });
    engine.compile({ a: { value: 1 } });
    const history = new EngineHistory(engine);
    const secondListener = vi.fn();
    history.subscribe(() => {
      throw new Error('history listener boom');
    });
    history.subscribe(secondListener);

    expect(() =>
      engine.dispatch({
        type: CommandType.SetValue,
        path: 'a',
        payload: 2,
        origin: CommandOrigin.User,
      }),
    ).not.toThrow();
    expect(secondListener).toHaveBeenCalledTimes(1);
    expect(() => history.undo()).not.toThrow();
    expect(engine.getBlackboard().get('a')).toEqual({ kind: 'value', value: 1 });
    expect(secondListener).toHaveBeenCalledTimes(2);
    expect(logged.some((args) => args[0] === 'History listener error:')).toBe(true);
    history.detach();

    const txEngine = new WtEngine({ logger: {} });
    const validation = new WtValidation(txEngine);
    txEngine.compile({
      b: { value: 20 },
      items: {
        collection: {
          itemSchema: {
            x: { value: 10, validations: [{ rule: 'x < b', message: 'must be below b' }] },
          },
        },
      },
    });
    txEngine.appendItem('items');
    expect(validation.validateField('items[0].x').valid).toBe(true);
    expect(() =>
      txEngine.batch((dispatch) => {
        try {
          txEngine.batch((inner) => {
            inner({
              type: CommandType.RemoveItem,
              path: 'items',
              index: 0,
              origin: CommandOrigin.User,
            });
            throw new Error('abort inner');
          });
        } catch {
          // expected inner rollback clearing syncResultCache for items[0].x
        }
        dispatch({
          type: CommandType.SetValue,
          path: 'b',
          payload: 5,
          origin: CommandOrigin.User,
        });
        expect(validation.validateField('items[0].x').valid).toBe(false);
        throw new Error('abort outer');
      }),
    ).toThrow('abort outer');
    expect(validation.validateField('items[0].x').valid).toBe(true);
  });

  it('cleans up ad-hoc nested bracket patches, recomputes 3-level partial wildcards on importState, and suppresses net no-op collection ChangeSets', () => {
    const patchEngine = new WtEngine({ logger: {} });
    patchEngine.compile({
      groups: { collection: { itemSchema: { name: { value: 'g' } } } },
    });
    patchEngine.appendItem('groups');
    patchEngine.dispatch({
      type: CommandType.PatchMetadata,
      path: 'groups[0].fakeNested[0].x',
      payload: { value: 77 },
      origin: CommandOrigin.System,
    });
    expect(patchEngine.getBlackboard().get('groups[0].fakeNested[0].x')).toEqual({
      kind: 'value',
      value: 77,
    });
    patchEngine.removeItem('groups', 0);
    expect(patchEngine.getBlackboard().get('groups[0].fakeNested[0].x')).toBeUndefined();
    expect(Object.hasOwn(patchEngine.getSchema(), 'groups[0].fakeNested[0].x')).toBe(false);

    const wildEngine = new WtEngine({ logger: {} });
    wildEngine.compile({
      a: {
        collection: {
          itemSchema: {
            b: {
              collection: {
                itemSchema: {
                  c: {
                    collection: {
                      itemSchema: {
                        label: { value: '' },
                        qty: { value: 5 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      totalA0: { rule: 'SUM(a[0].b[*].c[*].qty)' },
    });
    wildEngine.importState({
      version: 1,
      values: { 'a[0].b[1].c[0].label': 'hello' },
      errors: {},
    });
    expect(wildEngine.getBlackboard().get('totalA0')).toEqual({ kind: 'value', value: 5 });

    const noopEngine = new WtEngine({ logger: {} });
    const afterTransaction = vi.fn();
    const onChange = vi.fn();
    noopEngine.registerPlugin({
      name: 'noop-check',
      init: () => {},
      afterTransaction,
      onDestroy: () => {},
    });
    noopEngine.compile({
      x: { value: 1 },
      items: { collection: { itemSchema: {} } },
    });
    noopEngine.subscribe(onChange);
    noopEngine.batch((dispatch) => {
      dispatch({ type: CommandType.AppendItem, path: 'items', origin: CommandOrigin.User });
      dispatch({
        type: CommandType.PatchMetadata,
        path: 'x',
        payload: {},
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.RemoveItem,
        path: 'items',
        index: 0,
        origin: CommandOrigin.User,
      });
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(afterTransaction).not.toHaveBeenCalled();
  });

  it('wires indexed array visibility deps, preserves sibling value fields, extracts call/conditional index deps, and lints materialized nested $parent refs', () => {
    const engine = new WtEngine({ logger: {} });
    engine.registerFunction('MAKE_ARR', { kind: ArityKind.Exact, count: 1 }, ([v]) => [
      v ?? null,
      0,
    ]);
    const validation = new WtValidation(engine);
    engine.compile({
      tags: { value: ['x', 'y'] },
      note: {
        value: 'shown',
        visibility: { rule: 'tags[0] == "x"', onHide: HiddenValueBehavior.Preserve },
      },
      seed: { value: 10 },
      fromCall: { rule: 'MAKE_ARR(seed)[0]' },
      items: {
        collection: {
          itemSchema: {
            value: { value: 100 },
            discount: {
              value: 200,
              validations: [{ rule: 'discount <= value', message: 'too high' }],
            },
          },
        },
      },
    });
    engine.appendItem('items');

    expect(engine.isFieldVisible('note')).toBe(true);
    const visCs = engine.dispatch({
      type: CommandType.SetValue,
      path: 'tags',
      payload: ['z', 'y'],
      origin: CommandOrigin.User,
    });
    expect(visCs.visibilityChanges).toEqual({ note: false });
    expect(engine.isFieldVisible('note')).toBe(false);

    expect(engine.explain('fromCall').dependencies).toEqual(['seed']);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'seed',
      payload: 42,
      origin: CommandOrigin.User,
    });
    expect(engine.getBlackboard().get('fromCall')).toEqual({ kind: 'value', value: 42 });

    expect(validation.validateField('items[0].discount').valid).toBe(false);
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'items[0].value',
      payload: 250,
      origin: CommandOrigin.User,
    });
    expect(validation.validateField('items[0].discount').valid).toBe(true);

    const nestedItemSchema = {
      price: { value: 10 },
      net: { rule: 'price * (1 - $parent.discount)' },
    };
    const lintRes = lintSchema({
      groups: {
        collection: {
          itemSchema: {
            discount: { value: 0.1 },
            items: { collection: { itemSchema: nestedItemSchema } },
          },
        },
      },
      'groups[0].items': { collection: { itemSchema: nestedItemSchema } },
    });
    expect(lintRes.issues.filter((issue) => issue.severity === 'error')).toEqual([]);
  });
});
