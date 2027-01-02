import { expect, it } from 'vitest';

import {
  WtEngine,
  WtValidation,
  EngineHistory,
  EngineTransitions,
  TransitionRepeatError,
  WtProtocolError,
  PrecisionMode,
  ArityKind,
  CommandType,
  HiddenValueBehavior,
} from '../src';

it('stages simultaneous writes and validates before committing each guarded iteration', () => {
  const e = new WtEngine();
  e.compile({
    a: { value: 1 },
    b: { value: 2 },
    count: { value: 0 },
    next: { rule: 'count + 1' },
    can: { rule: 'count < 2' },
    bad: { value: 9, validations: [{ rule: 'value > 5', message: 'too low' }] },
  });
  const validation = new WtValidation(e);
  const history = new EngineHistory(e);
  history.attach();
  const transitions = new EngineTransitions(validation, {
    swap: { condition: 'can', updates: { a: 'b', b: 'a', count: 'next' } },
    fail: { updates: { a: 'b', bad: 'a' } },
  });
  expect(transitions.previewTransition('swap')?.changes).toMatchObject({ a: 2, b: 1 });
  expect(history.canUndo()).toBe(false);
  expect(() => transitions.transition('fail')).toThrow(/validation/);
  expect(e.explain('a').value).toBe(1);
  expect(transitions.repeat('swap', 8)).toBe(2);
  expect(e.explain('a').value).toBe(1);
  history.undo();
  expect(e.explain('a').value).toBe(2);
  expect(e.explain('b').value).toBe(1);
  expect(e.explain('count').value).toBe(1);
  expect(() => transitions.repeat('swap', Infinity)).toThrow();
});

it('throws on evaluation errors, invalid guards and dependent validation failures before writes', () => {
  const e = new WtEngine();
  e.compile({
    a: { value: 2 },
    zero: { value: 0 },
    one: { value: 1 },
    ratio: { rule: '1 / a' },
    total: { rule: 'a * 2', validations: [{ rule: 'value > 3', message: 'Minimum total is 4' }] },
  });
  const steps = new EngineTransitions(new WtValidation(e), {
    divide: { updates: { a: 'zero' } },
    invalid: { updates: { a: 'one' }, validate: ['total'] },
    guard: { condition: 'a', updates: { a: 'one' } },
  });
  const before = e.exportState();
  for (const name of ['divide', 'invalid', 'guard'] as const) {
    expect(() => steps.transition(name), name).toThrow();
    expect(e.exportState()).toEqual(before);
  }
});

it('reports the committed count and original failure when the fourth step fails validation', () => {
  const engine = new WtEngine();
  engine.compile({
    count: { value: 0, validations: [{ rule: 'value < 4', message: 'Too many' }] },
    next: { rule: 'count + 1' },
  });
  const steps = new EngineTransitions(engine, { inc: { updates: { count: 'next' } } });
  const history = new EngineHistory(engine);
  history.attach();
  let notifications = 0;
  engine.subscribe(() => notifications++);
  let failure: unknown;
  try {
    steps.repeat('inc', 10);
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(TransitionRepeatError);
  expect(failure).toBeInstanceOf(WtProtocolError);
  expect(failure).toMatchObject({
    executedCount: 3,
    cause: expect.any(WtProtocolError),
    details: { executedCount: 3 },
  });
  expect(() => steps.previewTransition('inc')).toThrow(/validation/);
  expect(() => steps.transition('inc')).toThrow(/validation/);
  expect(engine.explain('count').value).toBe(3);
  expect(notifications).toBe(3);
  expect(history.depth().undo).toBe(3);
  expect(() => steps.repeat('inc', 1)).toThrow(expect.objectContaining({ executedCount: 0 }));
});

it('can group 50 commits into one manual checkpoint without coalescing subscriber updates', () => {
  const engine = new WtEngine();
  engine.compile({ count: { value: 0 }, next: { rule: 'count + 1' } });
  const steps = new EngineTransitions(engine, { inc: { updates: { count: 'next' } } });
  const history = new EngineHistory(engine, { autoCheckpoint: false });
  history.attach();
  let notifications = 0;
  engine.subscribe(() => notifications++);
  expect(steps.repeat('inc', 50)).toBe(50);
  history.checkpoint();
  expect(notifications).toBe(50);
  expect(history.depth().undo).toBe(1);
  history.undo();
  expect(engine.explain('count').value).toBe(0);
  history.redo();
  expect(engine.explain('count').value).toBe(50);
});

it('checks definitions at construction, even behind a false condition', () => {
  const engine = new WtEngine();
  const valid = { updates: { a: 'b' } };
  expect(() => new EngineTransitions(engine, { valid })).toThrow(/Compile/);
  engine.compile({
    a: { value: 0 },
    b: { rule: 'a + 1' },
    group: { group: true },
    list: { collection: { itemSchema: { id: {} } } },
  });
  for (const bad of [
    { updates: {} },
    { updates: { a: 'missing' } },
    { updates: { missing: 'a' } },
    { updates: { b: 'a' } },
    { updates: { group: 'a' } },
    { updates: { list: 'a' } },
    { ...valid, validate: ['missing'] },
  ]) {
    expect(() => new EngineTransitions(engine, { valid, bad: { ...bad, condition: 'a' } })).toThrow(WtProtocolError);
  }
  expect(() => new EngineTransitions(engine, { bad: { ...valid, condition: 'missing' } })).toThrow(/missing/);
});

it('snapshots definitions and rechecks paths after recompilation, including failed checks', () => {
  const engine = new WtEngine();
  const schema = { a: { value: 1 }, b: { rule: 'a + 1' } };
  engine.compile(schema);
  const updates = { a: 'b' };
  const steps = new EngineTransitions(engine, { inc: { updates } });
  updates.a = 'missing';
  steps.transition('inc');
  expect(engine.explain('a').value).toBe(2);
  engine.compile({ a: { value: 4 } });
  expect(() => steps.transition('inc')).toThrow(/"b"/);
  expect(() => steps.previewTransition('inc')).toThrow(/"b"/);
  engine.compile({ a: { rule: 'b + 2' }, b: { value: 3 } });
  expect(() => steps.transition('inc')).toThrow(/target/);
  engine.compile({ ...schema, b: { rule: 'a + 10' } });
  expect(steps.transition('inc')?.changes.a).toBe(11);
  engine.dispatch({ type: CommandType.PatchMetadata, path: 'a', payload: { rule: '2' } });
  expect(() => steps.transition('inc')).toThrow(/target/);
});

it('distinguishes a disabled step from an invalid or unevaluable condition', () => {
  const engine = new WtEngine();
  engine.registerFunction('NOT_FINITE', { kind: ArityKind.Exact, count: 0 }, () => NaN, { pure: true });
  engine.compile({
    a: { value: 0 },
    b: { value: 1 },
    absent: {},
    empty: { value: null },
    two: { value: 2 },
    no: { value: false },
    yes: { value: true },
    text: { value: '0' },
    invalid: { rule: '1 / a' },
    nan: { rule: 'NOT_FINITE()' },
  });
  const make = (condition: string) => new EngineTransitions(engine, { step: { updates: { a: 'b' }, condition } });
  for (const path of ['absent', 'empty', 'two', 'invalid', 'nan', 'text']) {
    const steps = make(path);
    expect(() => steps.previewTransition('step'), path).toThrow(/condition/);
    expect(() => steps.transition('step'), path).toThrow(/condition/);
    expect(() => steps.repeat('step', 2), path).toThrow(TransitionRepeatError);
    steps.destroy();
  }
  for (const path of ['a', 'no']) {
    const steps = make(path);
    expect(steps.transition('step')).toBeUndefined();
    expect(steps.repeat('step', 1)).toBe(0);
    steps.destroy();
  }
  expect(make('yes').transition('step')?.changes.a).toBe(1);
});

it('accepts numeric Decimal conditions and borrows validation without destroying it', () => {
  const engine = new WtEngine({ defaultPrecision: PrecisionMode.Decimal });
  engine.compile({ a: { value: '1', numericInput: true }, zero: { rule: '0' } });
  const validation = new WtValidation(engine);
  const steps = new EngineTransitions(validation, {
    stop: { updates: { a: 'zero' }, condition: 'a' },
    off: { updates: { a: 'zero' }, condition: 'zero' },
  });
  expect(steps.repeat('off', 1)).toBe(0);
  expect(steps.repeat('stop', 2)).toBe(1);
  steps.destroy();
  expect(() => steps.transition('stop')).toThrow(/disposed/);
  expect(validation.getValidationStatus().ready).toBe(true);
});

it('validates the exact captured updates even when a getter removes itself', () => {
  const e = new WtEngine();
  e.compile({ a: { value: 1, validations: [{ rule: 'value > 0', message: 'positive' }] }, b: { value: 0 } });
  const updates = Object.defineProperty({}, 'a', {
    configurable: true,
    enumerable: true,
    get() {
      Reflect.deleteProperty(this, 'a');
      return 'b';
    },
  });
  const t = new EngineTransitions(e, { copy: { updates } });
  expect(() => t.transition('copy')).toThrow(/validation/);
  expect(e.explain('a').value).toBe(1);
});

it('rejects visibility errors in guards and newly failing visibility expressions', () => {
  const e = new WtEngine();
  e.compile({
    a: { value: 1 },
    zero: { value: 0 },
    guard: { value: true, visibility: { rule: '1 / zero > 0', onHide: HiddenValueBehavior.Preserve } },
    other: { value: true, visibility: { rule: '1 / a > 0', onHide: HiddenValueBehavior.Preserve } },
  });
  const t = new EngineTransitions(e, {
    guarded: { condition: 'guard', updates: { a: 'a' } },
    fail: { updates: { a: 'zero' } },
  });
  expect(() => t.transition('guarded')).toThrow(/condition/);
  expect(() => t.transition('fail')).toThrow(/other/);
  expect(e.explain('a').value).toBe(1);
});

it.each([true, false])('checks plugin effects before committing (metadata %s)', (metadata) => {
  const e = new WtEngine();
  e.registerPlugin({
    name: 'derive',
    init() {},
    onDestroy() {},
    deriveCommands(command) {
      if (command.path !== 'a' || command.type !== CommandType.SetValue || !(command instanceof Object)) return [];
      return metadata
        ? [{ type: CommandType.PatchMetadata, path: 'a', payload: { rule: '123' } }]
        : [{ type: CommandType.SetValue, path: 'z', payload: 0 }];
    },
  });
  e.compile({
    a: { value: 1 },
    b: { value: 2 },
    z: { value: 1, validations: [{ rule: 'value > 0', message: 'positive' }] },
  });
  const t = new EngineTransitions(e, { copy: { updates: { a: 'b' }, validate: ['z'] } });
  expect(() => t.transition('copy')).toThrow(metadata ? /target/ : /validation/);
  expect(e.explain('a').value).toBe(1);
});
