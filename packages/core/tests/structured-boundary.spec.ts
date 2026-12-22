import { describe, expect, it, vi } from 'vitest';

import {
  CommandType,
  ErrorCode,
  InMemoryBlackboard,
  PrecisionMode,
  WtEngine,
  importStructuredData,
  toStructuredData,
  type EngineValue,
  type StructuredImportOptions,
  type StructuredExportOptions,
} from '../src';
import { patch, rejected, replace, rows, setup } from './structured-fixtures';

const maxDepth = 64;
const maxNodes = 1_000_000;
const maxUnits = 16_777_216;
const maxName = 256;
const maxPath = 4096;

// Supply the exact reference graph to projection. Input normalization copies arrays.
function projectArray(value: EngineValue[]) {
  const blackboard = new InMemoryBlackboard();
  const engine = setup({ x: {} }, { blackboard });
  blackboard.set('x', { kind: 'value', value });
  return toStructuredData(engine).x;
}

describe('owned structured input and output', () => {
  it('detaches and freezes each occurrence of a nested shared array on export', () => {
    const inner = [1, 2];
    const source = [inner, inner];
    const out = projectArray(source);
    expect(out).toStrictEqual([
      [1, 2],
      [1, 2],
    ]);
    if (!Array.isArray(out)) throw new Error('Expected an array');
    expect(out).not.toBe(source);
    expect(out[0]).not.toBe(out[1]);
    expect(Object.isFrozen(out)).toBe(true);
    for (const copy of out) {
      expect(copy).not.toBe(inner);
      expect(Object.isFrozen(copy)).toBe(true);
    }
  });

  it('rejects an active array cycle on export', () => {
    const cycle: EngineValue[] = [];
    cycle.push(cycle);
    expect(() => projectArray(cycle)).toThrowError(rejected('json', '/x/0'));
  });

  it('rejects shared objects and arrays across separate import branches', () => {
    const engine = setup({ 'a.x': {}, 'b.x': {} });
    const array = [1, 2];
    const group = { x: array };
    for (const options of [replace, patch]) {
      expect(() => importStructuredData(engine, { a: group, b: group }, options)).toThrowError(rejected('json', '/b'));
      expect(() => importStructuredData(engine, { a: group, b: { x: array } }, options)).toThrowError(
        rejected('json', '/b/x'),
      );
    }
    expect(toStructuredData(engine)).toStrictEqual({});
  });

  it('never invokes ordinary accessors, coercion methods, or hidden data', () => {
    const engine = setup({ x: {} });
    const getter = vi.fn(() => 1);
    const own = { enumerable: true, get: getter };
    const array = Object.defineProperty([0], '0', own);
    const invalid = [
      new Date(),
      Object.create({ x: 1 }),
      null,
      [],
      false,
      { x: Symbol() },
      { x: undefined },
      { x: 1n },
      Object.defineProperty({}, 'x', own),
      Object.defineProperty({}, 'x', { value: 1 }),
      { x: array },
      { x: Array(1) },
      { x: Object.assign([1], { extra: true }) },
      { x: Object.assign([], { [Symbol()]: true }) },
      { x: Object.defineProperty([1], '0', { enumerable: false }) },
      Object.setPrototypeOf([1], null),
      { x: Object.setPrototypeOf([1], null) },
      { x: { valueOf: getter, toJSON: getter } },
      { [Symbol()]: 3 },
    ];
    for (const input of invalid)
      expect(() => importStructuredData(engine, input, patch)).toThrowError(rejected('json'));
    const shared = [0];
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const bad of [[shared, shared], cycle]) {
      expect(() => importStructuredData(engine, { x: bad }, patch)).toThrowError(rejected('json'));
    }
    expect(getter).not.toHaveBeenCalled();
    expect(toStructuredData(engine)).toStrictEqual({});
    importStructuredData(engine, Object.assign(Object.create(null), { x: 5 }), patch);
    expect(toStructuredData(engine)).toStrictEqual({ x: 5 });
  });

  it('validates the mode and every own option before commands', () => {
    const engine = setup({ x: {} });
    const getter = vi.fn();
    const accessor = { enumerable: true, get: getter };
    for (const bad of [undefined, {}, { mode: 'merge' }, { mode: 0 }]) {
      expect(() => importStructuredData(engine, { x: 1 }, bad as StructuredImportOptions)).toThrowError(
        rejected('mode'),
      );
    }
    for (const bad of [
      null,
      3,
      Object.create(patch),
      { ...patch, extra: 1 },
      { ...patch, applyDefaults: undefined },
      { ...replace, applyDefaults: 0 },
      { ...replace, [Symbol()]: false },
      Object.defineProperty({}, 'mode', accessor),
      Object.defineProperty({ ...patch }, 'applyDefaults', accessor),
    ]) {
      expect(() => importStructuredData(engine, { x: 1 }, bad as StructuredImportOptions)).toThrowError(
        rejected('options'),
      );
    }
    for (const bad of [
      null,
      { mode: 'patch' },
      { includeComputed: null },
      Object.defineProperty({}, 'includeComputed', accessor),
    ]) {
      expect(() => toStructuredData(engine, bad as StructuredExportOptions)).toThrowError(rejected('options'));
    }
    expect(getter).not.toHaveBeenCalled();
    expect(toStructuredData(engine)).toStrictEqual({});
  });

  it('rejects forbidden segments and uses escaped pointers for shape errors', () => {
    const engine = setup({ 'a/b~': {}, items: rows({ x: {} }), 'nested.y': {} });
    for (const key of ['', ' ', 'x.y', 'x[1]', 'x]', '__proto__', 'constructor', 'prototype']) {
      expect(() => importStructuredData(engine, { [key]: 0 }, patch)).toThrowError(rejected('key', '/' + key));
    }
    for (const [bad, pointer] of [
      [{ 'a/b~': {} }, '/a~1b~0'],
      [{ 'a/b~': [[{}]] }, '/a~1b~0/0/0'],
      [{ items: [true] }, '/items/0'],
      [{ items: null }, '/items'],
      [{ nested: null }, '/nested'],
    ] as const)
      expect(() => importStructuredData(engine, bad, patch)).toThrowError(rejected('shape', pointer));
    expect(() => importStructuredData(engine, { items: [{ x: 0 }, { '~a/b': 1 }] }, patch)).toThrowError(
      rejected('unknownKey', '/items/1/~0a~1b'),
    );
    expect(() => importStructuredData(engine, { z: 1, a: 2 }, patch)).toThrowError(rejected('unknownKey', '/a'));
  });

  it('normalizes signed zeros recursively and exports a detached, deeply frozen plain tree', () => {
    const engine = setup({ 'nested.x': {}, y: {} });
    const source = [-0, ['foo', -0, null, true]];
    importStructuredData(engine, { nested: { x: source }, y: -0 }, patch);
    source.length = 0;
    const data = toStructuredData(engine);
    expect(data).toStrictEqual({ nested: { x: [0, ['foo', 0, null, true]] }, y: 0 });
    function frozen(value: unknown) {
      if (!value || typeof value !== 'object') return;
      expect(Object.isFrozen(value)).toBe(true);
      expect(Object.getPrototypeOf(value)).toBe(Array.isArray(value) ? Array.prototype : Object.prototype);
      for (const child of Object.values(value)) frozen(child);
    }
    frozen(data);
    expect(toStructuredData(engine).nested).not.toBe(data.nested);
    for (const bad of [Number.NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => importStructuredData(engine, { y: [bad] }, patch)).toThrowError(rejected('number', '/y/0'));
    }
    engine.dispatch({
      type: CommandType.SetValue,
      path: 'y',
      payload: Number.MAX_SAFE_INTEGER + 1,
    });
    const snapshot = engine.exportState();
    expect(() => toStructuredData(engine)).toThrowError(rejected('number', '/y'));
    expect(engine.exportState()).toEqual(snapshot);
  });

  it('uses the configured Decimal parser for templates and concrete numeric inputs', () => {
    const engine = setup(
      { x: { numericInput: true }, rows: rows({ y: { precision: PrecisionMode.Decimal } }) },
      {
        defaultPrecision: PrecisionMode.Decimal,
        decimal: { maxScale: 3, maxInputDigits: 4, maxExponent: 3 },
      },
    );
    importStructuredData(engine, { x: '-0.000', rows: [{ y: '1e-3' }, { y: null }] }, replace);
    expect(toStructuredData(engine)).toStrictEqual({ x: '0', rows: [{ y: '0.001' }, { y: null }] });
    const previous = engine.exportState();
    for (const y of ['0.0001', '12345', '1e4', '', false, 2, [1]]) {
      expect(() => importStructuredData(engine, { rows: [{ y }] }, patch)).toThrowError(
        rejected('decimal', '/rows/0/y'),
      );
      expect(engine.exportState()).toEqual(previous);
    }
  });

  it('uses the owned copy even if a plugin edits later rows and options', () => {
    const engine = setup({ a: {}, items: rows({ x: { value: 8 } }) });
    const source = { a: 0, items: [{}, { x: [1] }] };
    const options = { ...patch, applyDefaults: false };
    engine.registerPlugin({
      name: 'mutate',
      init() {},
      onDestroy() {},
      deriveCommands(command) {
        if (command.path === 'a') {
          source.items.splice(0, 2, { x: [2] });
          options.applyDefaults = true;
        }
        return [];
      },
    });
    importStructuredData(engine, source, options);
    expect(source.items).toHaveLength(1);
    expect(toStructuredData(engine)).toStrictEqual({ a: 0, items: [{}, { x: [1] }] });
  });
});

describe('symmetric JSON budgets', () => {
  it('checks the depth of a shared array again at its deeper location', () => {
    const shared = [true];
    let deep: EngineValue = shared;
    for (let depth = 2; depth < maxDepth; depth++) deep = [deep];
    expect(() => projectArray([shared, deep])).toThrowError(rejected('resource', '/x/1' + '/0'.repeat(maxDepth - 1)));
  });

  it('charges nodes and UTF-16 units for every emitted copy of a shared array', () => {
    const nodes = Array<null>(maxNodes / 2 - 1).fill(null);
    const text = ['a'.repeat(maxUnits / 2)];
    expect(() => projectArray([nodes, nodes])).toThrowError(rejected('resource', '/x/1'));
    expect(() => projectArray([text, text])).toThrowError(rejected('resource', '/x/1/0'));
  });

  for (const offset of [-1, 0, 1]) {
    it(`counts depth and UTF-16 units at offset ${offset}`, () => {
      const engine = setup({ x: {} });
      let depth: EngineValue = 1;
      for (let i = 1; i < maxDepth + offset; i++) depth = [depth];
      const string = '\u{1F408}'.repeat((maxUnits - 2) / 2) + 'a'.repeat(1 + offset);
      for (const value of [depth, string]) {
        if (offset <= 0) {
          importStructuredData(engine, { x: value }, patch);
          expect(toStructuredData(engine)).toStrictEqual({ x: value });
        } else {
          expect(() => importStructuredData(engine, { x: value }, patch)).toThrowError(rejected('resource'));
          engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: value });
          expect(() => toStructuredData(engine)).toThrowError(rejected('resource'));
        }
      }
    });

    it(`enforces property and resolved path units at offset ${offset}`, () => {
      const head = Array<string>(15).fill('a'.repeat(maxName));
      const tail = 'b'.repeat(maxPath + offset - head.length * (maxName + 1));
      for (const fields of [['s'.repeat(maxName + offset)], [...head, tail]]) {
        const path = fields.join('.');
        const engine = setup({ [path]: { value: true } });
        const data = fields.reduceRight<unknown>((v, key) => ({ [key]: v }), true);
        if (offset <= 0) {
          importStructuredData(engine, data, patch);
          expect(toStructuredData(engine)).toStrictEqual(data);
        } else {
          expect(() => importStructuredData(engine, data, patch)).toThrowError(rejected('resource'));
          expect(() => toStructuredData(engine)).toThrowError(rejected('resource'));
        }
      }
    });
  }

  it('checks node budgets before allocating output or processing enormous sparse arrays', () => {
    const engine = setup({ x: {} });
    const length = maxNodes - 2;
    expect(() => importStructuredData(engine, { x: Array(maxNodes * 10) }, patch)).toThrowError(rejected('resource'));
    for (const count of [length - 1, length]) {
      importStructuredData(engine, { x: Array<null>(count).fill(null) }, patch);
      expect(toStructuredData(engine).x).toHaveLength(count);
    }
    const tooMany = Array<null>(length + 1).fill(null);
    expect(() => importStructuredData(engine, { x: tooMany }, patch)).toThrowError(rejected('resource'));
    engine.dispatch({ type: CommandType.SetValue, path: 'x', payload: tooMany });
    expect(() => toStructuredData(engine)).toThrowError(rejected('resource'));
  }, 30_000);
});
it('finds the first invalid sibling even when a later sibling is malformed JSON', () => {
  const engine = setup({
    amount: { precision: PrecisionMode.Decimal },
    z: {},
    items: rows({ amount: { precision: PrecisionMode.Decimal } }),
  });
  for (const [payload, reason, pointer] of [
    [{ z: undefined, amount: 1 }, 'decimal', '/amount'],
    [{ z: undefined, a: 0 }, 'unknownKey', '/a'],
    [{ items: [{ amount: 2 }, true], z: undefined }, 'decimal', '/items/0/amount'],
    [{ items: [false, { amount: '!' }], z: undefined }, 'shape', '/items/0'],
  ] as const) {
    expect(() => importStructuredData(engine, payload, patch)).toThrowError(rejected(reason, pointer));
  }
});

it('reports concrete path, escaped pointer, actual and UTF-16 units on both boundaries', () => {
  const name = 'a/b~' + '🧮'.repeat(127);
  const engine = setup({ [name]: { value: true } });
  const error = expect.objectContaining({
    details: expect.objectContaining({
      reason: 'resource',
      limit: maxName,
      actual: name.length,
      units: 'key UTF-16 units',
      path: name,
      pointer: '/a~1b~0' + '🧮'.repeat(127),
    }),
  });
  expect(() => importStructuredData(engine, { [name]: 1 }, patch)).toThrowError(error);
  expect(() => toStructuredData(engine)).toThrowError(error);
});
it('checks significant digits, scale and signed exponents independently at the configured limits', () => {
  for (const [option, literal] of [
    ['maxInputDigits', (n: number) => '3'.repeat(n)],
    ['maxScale', (n: number) => '0.' + '0'.repeat(n - 1) + '1'],
    ['maxExponent', (n: number) => '1e+' + n],
    ['maxExponent', (n: number) => '1e-' + n],
  ] as const) {
    const limit = 4;
    const engine = setup(
      { items: rows({ x: { precision: PrecisionMode.Decimal } }) },
      { decimal: { [option]: limit } },
    );
    for (const offset of [-1, 0, 1]) {
      const data = { items: [{ x: literal(limit + offset) }] };
      if (offset <= 0) {
        importStructuredData(engine, data, patch);
        const values = toStructuredData(engine);
        importStructuredData(engine, values, replace);
        expect(toStructuredData(engine)).toEqual(values);
      } else {
        const before = engine.exportState();
        expect(() => importStructuredData(engine, data, patch)).toThrowError(rejected('decimal', '/items/0/x'));
        expect(engine.exportState()).toEqual(before);
      }
    }
  }
});
it('reports oversized keys in UTF-16 order without masking an earlier field error', () => {
  const engine = setup({ amount: { precision: PrecisionMode.Decimal } });
  const first = 'b'.repeat(maxName + 1);
  const last = 'z'.repeat(maxName + 1);
  for (const record of [
    { [last]: 1, [first]: 2 },
    { [first]: 2, [last]: 1 },
  ]) {
    expect(() => importStructuredData(engine, record, patch)).toThrowError(rejected('resource', '/' + first));
    expect(() => importStructuredData(engine, { ...record, amount: 5 }, patch)).toThrowError(
      rejected('decimal', '/amount'),
    );
  }
});

it('rejects oversized collection payloads before copying elements', () => {
  const engine = new WtEngine({ maxCollectionRows: 2, maxTotalCollectionRows: 2 });
  engine.compile({ items: rows({ x: { value: 1 } }) });
  const getter = vi.fn(() => 1);
  const hostile = Array.from({ length: 3 }, (_, index) =>
    index === 0 ? Object.defineProperty({}, 'x', { enumerable: true, get: getter }) : {},
  );
  expect(() => importStructuredData(engine, { items: hostile }, replace)).toThrowError(
    expect.objectContaining({ code: ErrorCode.CollectionLimitExceeded }),
  );
  expect(getter).not.toHaveBeenCalled();

  const totalEngine = new WtEngine({ maxCollectionRows: 10, maxTotalCollectionRows: 2 });
  totalEngine.compile({ items: rows({ x: { value: 1 } }) });
  totalEngine.appendItem('items', { x: 1 });
  expect(() => importStructuredData(totalEngine, { items: [{}, {}, {}, {}] }, replace)).toThrowError(
    expect.objectContaining({
      code: ErrorCode.CollectionLimitExceeded,
      details: expect.objectContaining({
        actual: 4,
        limit: 2,
        units: 'total rows',
      }),
    }),
  );
  totalEngine.destroy();

  const patchEngine = new WtEngine({ maxCollectionRows: 10, maxTotalCollectionRows: 2 });
  patchEngine.compile({ items: rows({ x: { value: 1 } }), other: rows({ x: { value: 1 } }) });
  patchEngine.appendItem('items', { x: 1 });
  expect(() => importStructuredData(patchEngine, { other: [{}, {}, {}] }, patch)).toThrowError(
    expect.objectContaining({
      code: ErrorCode.CollectionLimitExceeded,
      details: expect.objectContaining({
        actual: 4,
        limit: 2,
        units: 'total rows',
      }),
    }),
  );
  patchEngine.destroy();
});

it('allows shared array references in compiled schema defaults during replace with applyDefaults', () => {
  const shared = [1, 2];
  const engine = setup({ tags: { value: [shared, shared] } });
  importStructuredData(engine, {}, { mode: 'replace', applyDefaults: true });
  expect(toStructuredData(engine)).toStrictEqual({ tags: [shared, shared] });
});

it('avoids expanding huge oversized keys in error pointers', () => {
  const engine = setup({ x: {} });
  const huge = '~'.repeat(16_384);
  expect(() => importStructuredData(engine, { [huge]: 1 }, patch)).toThrowError(
    expect.objectContaining({
      code: ErrorCode.InvalidCommand,
      details: expect.objectContaining({
        reason: 'resource',
        limit: maxName,
        actual: huge.length,
        units: 'key UTF-16 units',
        pointer: '',
      }),
    }),
  );
});
