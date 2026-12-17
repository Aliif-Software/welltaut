import { describe, expect, it, vi } from 'vitest';

import {
  ArityKind,
  CommandType,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  PrecisionMode,
  WtEngine,
  WtProtocolError,
  WtValidation,
  importStructuredData,
  toStructuredData,
  type WtSchema,
} from '../src';
import { StateVersion } from '../src/core/state-version';
import { inputs, metadata, patch, rejected, replace, rows, setup } from './structured-fixtures';

const amount = { precision: PrecisionMode.Decimal };
const hidden = { rule: 'false', onHide: HiddenValueBehavior.Omit };
const lines = 'quote.lines';
const quote: WtSchema = {
  [lines]: rows({
    amount,
    double: { rule: 'amount * 2' },
    cost: { visibility: hidden },
    note: {},
    taxes: rows({ rate: amount }),
  }),
};

describe('structured projection', () => {
  it('copies an input array and its calculated alias into independent frozen arrays', () => {
    const engine = setup({ a: { value: [1, 2] }, b: { rule: 'a' } });
    const out = toStructuredData(engine);
    expect(out).toStrictEqual({ a: [1, 2], b: [1, 2] });
    expect(out.a).not.toBe(out.b);
    expect(Object.isFrozen(out.a)).toBe(true);
    expect(Object.isFrozen(out.b)).toBe(true);
    expect(toStructuredData(engine, inputs)).toStrictEqual({ a: [1, 2] });
  });

  it('projects a sparse quote in presentation order and writes only its inputs to fresh slots', () => {
    const engine = setup(quote);
    const taxes = 'quote.lines[8].taxes';
    engine.importState({
      version: StateVersion.Legacy,
      values: {
        'quote.lines[8].amount': '10.50',
        'quote.lines[8].note': null,
        'quote.lines[8].cost': 99,
        'quote.lines[0].amount': '2',
        [taxes + '[6].rate']: '0.2',
        [taxes + '[2].rate']: '0.1',
      },
      rowKeys: {
        [lines]: [
          { key: 'A', index: 0 },
          { key: 'C', index: 8 },
        ],
        [taxes]: [
          { key: 'old', index: 2 },
          { key: 'new', index: 6 },
        ],
      },
      errors: {},
    });
    engine.moveItemByKey(lines, 'C', 0);
    engine.moveItemByKey(taxes, 'new', 0);
    const initial = engine.exportState();
    const first = { amount: '10.5', note: null, taxes: [{ rate: '0.2' }, { rate: '0.1' }] };
    const second = { amount: '2', taxes: [] };
    const projected = toStructuredData(engine);
    expect(projected).toStrictEqual({
      quote: {
        lines: [
          { ...first, double: '21' },
          { ...second, double: '4' },
        ],
      },
    });
    const data = toStructuredData(engine, inputs);
    expect(data).toStrictEqual({ quote: { lines: [first, second] } });
    expect(engine.exportState()).toEqual(initial);
    const copy = setup(quote);
    const listener = vi.fn();
    copy.subscribe(listener);
    for (const [invalid, error] of [
      [
        projected,
        rejected(
          'computed',
          '/quote/lines/0/double',
          ErrorCode.ReadOnlyComputedField,
          'quote.lines[0].double',
        ),
      ],
      [
        { quote: { lines: [first, { amount: 2 }] } },
        rejected(
          'decimal',
          '/quote/lines/1/amount',
          ErrorCode.InvalidCommand,
          'quote.lines[1].amount',
        ),
      ],
    ] as const) {
      expect(() => importStructuredData(copy, invalid, replace)).toThrowError(error);
      expect(copy.getCollectionRows(lines)).toEqual([]);
      expect(listener).not.toHaveBeenCalled();
    }
    const change = importStructuredData(copy, data, replace);
    expect(listener).toHaveBeenCalledExactlyOnceWith(change);
    expect(Object.isFrozen(change)).toBe(true);
    expect(copy.getPresentationRows(lines).map((row) => row.index)).toEqual([0, 1]);
    expect(toStructuredData(copy)).toEqual(projected);
    const keys = copy.exportState().rowKeys;
    const equal = importStructuredData(copy, data, patch);
    expect(equal.orderChangedPaths).toContain(lines);
    expect(equal.presenceChangedPaths).toBeUndefined();
    for (const [path, entries] of Object.entries(keys)) {
      const old = new Set(entries.map((row) => row.key));
      for (const { key } of copy.getCollectionRows(path)) expect(old.has(key)).toBe(false);
    }
    importStructuredData(copy, { quote: { lines: [] } }, patch);
    expect(toStructuredData(copy)).toEqual({ quote: { lines: [] } });
  });

  it('distinguishes missing, stored null, empty groups and defaults in both modes', () => {
    const row = { count: { value: 9 }, 'extra.enabled': { value: true }, sub: rows({}) };
    const engine = setup({
      'q.count': { value: 9 },
      'q.name': {},
      active: {},
      calc: { group: true },
      'calc.x': { rule: '5' },
      items: rows(row),
    });
    importStructuredData(engine, { q: { count: 5, name: 'X' }, active: true }, replace);
    const update = { q: { name: null } };
    importStructuredData(engine, update, { ...patch, applyDefaults: true });
    expect(toStructuredData(engine)).toStrictEqual({ q: { count: 5, name: null }, active: true });
    importStructuredData(engine, update, replace);
    expect(toStructuredData(engine)).toStrictEqual(update);
    importStructuredData(engine, update, { ...replace, applyDefaults: true });
    expect(toStructuredData(engine)).toStrictEqual({ q: { count: 9, name: null } });
    importStructuredData(engine, {}, { ...replace, applyDefaults: true });
    expect(toStructuredData(engine)).toStrictEqual({});
    importStructuredData(
      engine,
      { q: {}, calc: {}, items: [{}, { extra: {}, count: null }] },
      { ...patch, applyDefaults: true },
    );
    expect(toStructuredData(engine)).toStrictEqual({
      q: {},
      calc: { x: 5 },
      items: [{ count: 9 }, { extra: { enabled: true }, count: null }],
    });
    expect(toStructuredData(engine, inputs)).toStrictEqual({
      q: {},
      calc: {},
      items: [{ count: 9 }, { extra: { enabled: true }, count: null }],
    });
    importStructuredData(engine, { q: {}, items: [{}] }, replace);
    expect(toStructuredData(engine)).toStrictEqual({ q: {}, items: [{}] });
  });

  it('preserves hidden values, resets inputs and never drops empty or all-hidden rows', () => {
    const engine = setup({
      preserve: { visibility: { ...hidden, onHide: HiddenValueBehavior.Preserve } },
      reset: { visibility: { ...hidden, onHide: HiddenValueBehavior.Reset } },
      items: rows({ cost: { visibility: hidden } }),
      secret: { group: true, visibility: hidden },
      'secret.bad': { rule: '1 / 0' },
      omitted: { ...rows({}), visibility: hidden },
      'unvisited.bad': { rule: '1 / 0' },
      'kept.derived': { rule: '7' },
      flag: {},
      zero: {},
      text: {},
    });
    importStructuredData(
      engine,
      {
        preserve: 7,
        reset: 3,
        items: [{}, { cost: 1 }],
        secret: {},
        omitted: [{}],
        kept: {},
        flag: false,
        zero: 0,
        text: '',
      },
      replace,
    );
    expect(toStructuredData(engine)).toStrictEqual({
      preserve: 7,
      reset: null,
      items: [{}, {}],
      kept: { derived: 7 },
      flag: false,
      zero: 0,
      text: '',
    });
    expect(engine.exportState().values['items[1].cost']).toBe(1);
  });

  it('checks visibility errors before omission and skips unvisited computed errors', () => {
    const engine = setup({ items: rows({ 'a/b~': { rule: '1 / 0' } }) });
    engine.dispatch(metadata('items[94].a/b~', { rule: '1 / 0' }));
    const state = engine.exportState();
    expect(toStructuredData(engine, inputs)).toStrictEqual({ items: [{}] });
    expect(() => toStructuredData(engine)).toThrowError(
      rejected('evaluation', '/items/0/a~1b~0', ErrorCode.EvalDivisionByZero, 'items[94].a/b~'),
    );
    expect(engine.exportState()).toEqual(state);
    const visibility = { rule: '1 / 0', onHide: HiddenValueBehavior.Omit };
    const failed = setup({ bad: { visibility, value: 4 } });
    expect(() => toStructuredData(failed)).toThrowError(
      rejected('evaluation', '/bad', ErrorCode.EvalDivisionByZero, 'bad'),
    );
  });

  it('requires a compiled engine, committed projection and a writable import frame', () => {
    const engine = new WtEngine();
    const active = expect.objectContaining({ code: ErrorCode.TransactionAlreadyActive });
    const uncompiled = expect.objectContaining({ code: ErrorCode.EngineNotCompiled });
    expect(() => toStructuredData(engine)).toThrowError(uncompiled);
    expect(() => importStructuredData(engine, {}, patch)).toThrowError(uncompiled);
    engine.compile({ x: {} });
    engine.batch(() => {
      expect(() => toStructuredData(engine)).toThrowError(active);
      expect(importStructuredData(engine, { x: 4 }, patch).changes).toEqual({});
      expect(engine.explain('x').value).toBe(4);
    });
    engine.withPreview([], () => {
      expect(() => toStructuredData(engine)).toThrowError(active);
      expect(() => importStructuredData(engine, { x: 9 }, patch)).toThrowError(
        expect.objectContaining({ code: ErrorCode.InvalidCommand }),
      );
    });
    const seen = vi.fn();
    engine.subscribe(() => {
      try {
        importStructuredData(engine, {}, replace);
      } catch (error) {
        seen(error);
      }
    });
    importStructuredData(engine, { x: 1 }, patch);
    expect(seen).toHaveBeenCalledWith(
      expect.objectContaining({ code: ErrorCode.ReentrantTransaction }),
    );
  });
});

describe('shape and container lifecycle', () => {
  it('reports net presence in first-touch order, including previews, history and inverse flips', () => {
    const engine = setup({ 'z.n': {}, 'a.b.n': {} });
    const history = new EngineHistory(engine);
    history.attach();
    const revision = engine.getSchemaRevision();
    const events = vi.fn();
    engine.subscribe(events);
    const write = { type: CommandType.SetValue, path: 'z.n', payload: 5 } as const;
    expect(engine.preview([write]).presenceChangedPaths).toEqual(['z']);
    expect(engine.withPreview([write], (_, change) => change.presenceChangedPaths)).toEqual(['z']);
    expect(toStructuredData(engine)).toEqual({});
    engine.batch(() => {
      importStructuredData(engine, { z: {} }, patch);
      importStructuredData(engine, {}, replace);
    });
    expect(events).not.toHaveBeenCalled();
    expect(history.undo()).toBe(false);
    const delta = engine.batch(() => {
      importStructuredData(engine, { z: {} }, patch);
      importStructuredData(engine, { a: { b: {} } }, patch);
    });
    expect(events).toHaveBeenCalledExactlyOnceWith(delta);
    expect(delta.presenceChangedPaths).toEqual(['z', 'a', 'a.b']);
    expect(Object.isFrozen(delta.presenceChangedPaths)).toBe(true);
    expect(delta.orderChangedPaths).toBeUndefined();
    expect(delta.changes).toEqual({});
    expect(delta.deletedPaths).toEqual([]);
    expect(engine.getSchemaRevision()).toBe(revision);
    const snapshot = engine.exportState();
    expect(history.undo()).toBe(true);
    expect(toStructuredData(engine)).toEqual({});
    expect(history.redo()).toBe(true);
    expect(engine.exportState()).toEqual(snapshot);
    expect(engine.importState(snapshot).presenceChangedPaths).toBeUndefined();
  });

  it('indexes new concrete fields and drops stale overrides on rollback, reuse and replay', () => {
    const engine = setup({ items: rows({ cost: amount, sub: rows({ value: {} }) }), price: {} });
    const history = new EngineHistory(engine);
    history.attach();
    engine.dispatch(metadata('items[0].cost', { precision: PrecisionMode.Standard, value: 2 }));
    engine.dispatch(metadata('items[0].extra.y', { value: 5 }));
    engine.dispatch(metadata('items[0].sub[7].value', { value: 3 }));
    const old = { items: [{ cost: 2, extra: { y: 5 }, sub: [{ value: 3 }] }] };
    expect(toStructuredData(engine)).toEqual(old);
    const dense = { items: [{ cost: '1.05' }] };
    expect(() => importStructuredData(engine, old, patch)).toThrowError(
      rejected('decimal', '/items/0/cost'),
    );
    importStructuredData(engine, dense, patch);
    expect(toStructuredData(engine)).toEqual(dense);
    expect(history.undo()).toBe(true);
    expect(toStructuredData(engine)).toEqual(old);
    expect(history.redo()).toBe(true);
    expect(toStructuredData(engine)).toEqual(dense);
    const snapshot = engine.exportState();
    engine.batch(() => {
      expect(() =>
        engine.batch(() => {
          engine.dispatch(metadata('a.b', { value: 3 }));
          engine.dispatch(metadata('price', { rule: '1' }));
          expect(() => importStructuredData(engine, { price: 2 }, patch)).toThrowError(
            rejected('computed', '/price', ErrorCode.ReadOnlyComputedField),
          );
          throw new Error('undo');
        }),
      ).toThrow('undo');
      expect(() => importStructuredData(engine, { a: {} }, patch)).toThrowError(
        rejected('unknownKey', '/a'),
      );
      importStructuredData(engine, { price: 2 }, patch);
    });
    expect(toStructuredData(engine)).toEqual({ ...dense, price: 2 });
    engine.removeItem('items', 0);
    engine.importState(snapshot);
    expect(toStructuredData(engine)).toEqual(dense);
    engine.preview([metadata('x.y', { value: 7 })]);
    expect(() => importStructuredData(engine, { x: {} }, patch)).toThrowError(
      rejected('unknownKey', '/x'),
    );
    expect(() => engine.compile({ x: { rule: 'x' } })).toThrow();
    expect(toStructuredData(engine)).toEqual(dense);
  });

  it('keeps legacy schemas usable while rejecting ambiguous domain owners on either API', () => {
    for (const schema of [
      { x: {}, 'x.y': {} },
      { 'owners[4].n': {} },
      { x: rows({}), 'x.n': {} },
      { items: rows({ x: {}, 'x.y': {} }) },
    ]) {
      const engine = setup(schema);
      expect(engine.isCompiled()).toBe(true);
      expect(() => toStructuredData(engine)).toThrowError(rejected('shape'));
      expect(() => importStructuredData(engine, {}, patch)).toThrowError(rejected('shape'));
    }
  });
});
it('uses the restored declaration references after metadata rollback, preview and container patches', () => {
  const engine = setup({
    q: rows({ items: rows({ num: { visibility: hidden } }) }),
    x: { visibility: hidden },
  });
  const data = { q: [{ items: [{ num: 3 }] }], x: 2 };
  const verify = () => {
    importStructuredData(engine, data, replace);
    expect(toStructuredData(engine)).toStrictEqual({ q: [{ items: [{}] }] });
    expect(engine.exportState().values['q[0].items[0].num']).toBe(3);
  };
  expect(() =>
    engine.batch((send) => {
      send(metadata('x', { visibility: undefined }));
      throw new Error('rollback');
    }),
  ).toThrow('rollback');
  verify();
  engine.preview([metadata('q', { visibility: hidden })]);
  verify();
  engine.dispatch(metadata('q', { visibility: undefined }));
  verify();
});

it('applies a template array default separately to each new row', () => {
  const engine = setup({ items: rows({ value: { value: [[1], null] } }) });
  importStructuredData(engine, { items: [{}, {}, {}] }, { ...patch, applyDefaults: true });
  expect(toStructuredData(engine)).toStrictEqual({ items: Array(3).fill({ value: [[1], null] }) });
});

it('distinguishes implicit nested collections from numeric branches without a real owner', () => {
  const engine = setup({
    'items[1].nested[4].x': { value: 5 },
    items: rows({ nested: rows({ x: {} }) }),
  });
  expect(toStructuredData(engine)).toStrictEqual({ items: [{ nested: [{ x: 5 }] }] });
  importStructuredData(engine, { items: [{}] }, replace);
  expect(toStructuredData(engine)).toStrictEqual({ items: [{}] });
  expect(engine.exportState().rowKeys['items[1].nested']).toBeUndefined();
});
it('reads only committed results and returns detached diagnostics without callbacks', () => {
  const callback = vi.fn(() => true);
  const engine = new WtEngine();
  const validation = new WtValidation(engine);
  validation.registerValidator('checkInput', callback);
  engine.registerFunction('CHECK_VISIBLE', { kind: ArityKind.Exact, count: 0 }, callback);
  engine.registerPlugin({
    name: 'observe',
    init() {},
    onDestroy() {},
    deriveCommands() {
      callback();
      return [];
    },
    afterTransaction() {
      callback();
    },
  });
  const visibility = { rule: '1 / 0', onHide: HiddenValueBehavior.Omit };
  engine.compile({
    input: {
      value: 2,
      visibility: { ...visibility, rule: 'CHECK_VISIBLE()' },
      validations: [{ rule: 'checkInput', message: 'check input' }],
    },
    'absent.failed': { rule: '1 / 0', visibility },
    excluded: { group: true, visibility: hidden },
    'excluded.secret': { value: Number.MAX_SAFE_INTEGER + 1, visibility },
    failed: { rule: '1 / 0' },
  });
  const state = engine.exportState();
  const revision = validation.getValidationStatusRevision();
  const history = new EngineHistory(engine);
  history.attach();
  engine.subscribe(callback);
  expect(callback).toHaveBeenCalled();
  callback.mockClear();
  for (let i = 0; i < 2; i++) {
    expect(toStructuredData(engine, inputs)).toStrictEqual({ input: 2 });
    let caught: unknown;
    try {
      toStructuredData(engine);
    } catch (error) {
      caught = error;
    }
    if (!(caught instanceof WtProtocolError)) throw new Error('Missing evaluation error');
    const error = caught.details?.error;
    expect(error).toMatchObject({ code: ErrorCode.EvalDivisionByZero, path: 'failed' });
    if (error && typeof error === 'object') Reflect.set(error, 'path', 'changed');
  }
  expect(engine.exportState()).toEqual(state);
  expect(callback).not.toHaveBeenCalled();
  expect(validation.getValidationStatusRevision()).toBe(revision);
  expect(history.undo()).toBe(false);
  engine.destroy();
});
