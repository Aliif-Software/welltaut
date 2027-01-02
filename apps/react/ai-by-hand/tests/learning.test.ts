import { expect, it } from 'vitest';
import { EngineTransitions, EngineHistory, WtValidation } from 'welltaut';

import { set } from '../src/engine/commands';
import { differentiate } from '../src/engine/differentiate';
import { Workbook } from '../src/engine/matrixBuilder';
import { checkGradient } from '../src/engine/training';
import { append } from '../src/engine/transformer';
import { createEngine, openLesson } from './engine';

function session(index: number) {
  const { engine, b } = openLesson(index);
  const validation = new WtValidation(engine);
  const history = new EngineHistory(engine);
  history.attach();
  const get = (path: string) => Number(engine.explain(path).value);
  return { engine, get, b, history, validation };
}

function feedbackSession(index: number) {
  const model = session(index);
  const { b, validation } = model;
  if (!b.condition) throw new Error('Expected a feedback lesson');
  const steps = new EngineTransitions(validation, { advance: { condition: b.condition, updates: b.updates } });
  return { ...model, steps };
}

it('checks all parameters with speculative central differences away from ReLU corners', () => {
  const { engine, b, history } = feedbackSession(2);
  engine.execute([set('b1_1_0', -0.5), set('x_1_0', 0.25)]);
  const state = engine.exportState();
  const params = Object.keys(b.updates).filter((p) => b.schema['plus_' + p]);
  expect(params).toHaveLength(13);
  for (const path of params) expect(Number(checkGradient(engine, path).gap), path).toBeLessThan(1e-6);
  expect(engine.exportState()).toEqual(state);
  expect(history.depth().undo).toBe(1);
});

it('detects a kink and combines multiple uses of a shared value', () => {
  const { engine } = openLesson(2);
  expect(Number(checkGradient(engine, 'b1_1_0').gap)).toBeGreaterThan(0.1);
  const schema = { x: { value: 2 }, a: { rule: 'x * x' }, loss: { rule: 'a + a / 2' } };
  const e = createEngine();
  e.compile({ ...schema, ...differentiate(schema, { loss: 'loss', parameters: ['x'] }) });
  expect(Number(e.explain('d_x').value)).toBe(6);
  expect(() => differentiate({ ...schema, loss: { rule: 'SQRT(x)' } }, { loss: 'loss', parameters: ['x'] })).toThrow(
    /Unsupported/,
  );
});

it.each([0, 1, 2])('rewinds optimizer %i including moments and previous loss', (mode) => {
  const { engine, get, steps, history } = feedbackSession(2);
  engine.dispatch(set('optimizer', mode));
  const state = engine.exportState();
  expect(steps.previewTransition('advance')?.changes.iteration).toBe('1');
  expect(engine.exportState()).toEqual(state);
  steps.transition('advance');
  expect(get('loss_0_0')).toBeLessThan(1);
  expect(get('previousLoss')).toBe(1);
  history.undo();
  expect(engine.exportState()).toEqual(state);
  history.redo();
  expect(get('iteration')).toBe(1);
  steps.repeat('advance', 4);
  expect(get('iteration')).toBeLessThanOrEqual(5);
  expect(get('loss_0_0')).toBeGreaterThanOrEqual(0);
});

it('stops on convergence or invalid learning rate', () => {
  const { get, engine, steps, validation } = feedbackSession(2);
  expect(validation.validateFieldValue('lr_0_0', '-1').valid).toBe(false);
  engine.dispatch(set('lr_0_0', 0));
  expect(steps.repeat('advance', 5)).toBe(0);
  engine.dispatch(set('lr_0_0', 0.05));
  steps.repeat('advance', 5);
  expect(get('challengeWon')).toBe(1);
  expect(steps.transition('advance')).toBeUndefined();
});

it.each([0, 1])('normalizes, shifts and excludes future tokens in mode %i', (mode) => {
  const { engine, get } = session(3);
  engine.dispatch(set('useExp', mode));
  const prior = get('out_1_0');
  engine.dispatch(set('X_2_0', 100));
  expect(get('out_1_0')).toBe(prior);
  for (const i of [0, 1, 2]) {
    expect([0, 1, 2].reduce((n, j) => n + get('A_' + i + '_' + j), 0)).toBeCloseTo(1, 10);
  }
  const b = new Workbook();
  const row = [1, 2, 3].map((x, i) => b.input('x' + i, x));
  b.softmaxRow('p', row);
  const e = createEngine();
  e.compile(b.schema);
  e.dispatch(set('useExp', mode));
  const initial = e.explain('p_2').value;
  e.execute(row.map((path, i) => set(path, i + 1001)));
  expect(e.explain('p_2').value).toBe(initial);
});

it('ends on punctuation and rewinds a chosen token', () => {
  const { get, engine, history } = session(5);
  append(engine, 5);
  append(engine);
  expect(get('length')).toBe(3);
  expect(get('canGenerate')).toBe(0);
  history.undo();
  expect(get('length')).toBe(2);
  expect(get('canGenerate')).toBe(1);
});

it('updates recurrent memory and only the chosen action', () => {
  const r = feedbackSession(6);
  r.steps.repeat('advance', 2);
  expect(r.get('hidden_0_0')).toBe(1.5);
  expect(r.get('hidden_1_0')).toBe(1);
  const q = feedbackSession(7);
  q.steps.transition('advance');
  expect(q.get('Q_0_0')).toBe(0.5);
  expect(q.get('Q_1_0')).toBe(0);
});

it('rejects mismatched shapes and duplicate fields', () => {
  const b = new Workbook();
  b.stage('test');
  expect(() => b.inputMatrix('x', 2, 2, [[1, 2], [3]])).toThrow();
  expect(() => b.elemAdd('bad', [['a']], [['a', 'b']])).toThrow();
  b.input('x', 1);
  expect(() => b.rule('x', '1')).toThrow();
});

it.each([
  ['0.000005', -0.04995005],
  ['0.000000005', -0.025],
] as const)('preserves small Adam gradients for x₁ = %s', (input, expected) => {
  const { engine, get, steps } = feedbackSession(2);
  engine.execute([set('optimizer', 2), set('x_1_0', input)]);
  const preview = steps.previewTransition('advance');
  expect(Number(preview?.changes.W1_0_1)).toBeCloseTo(expected, 8);
  expect(get('W1_0_1')).toBe(0);
  steps.transition('advance');
  expect(get('second_W1_0_1')).toBeGreaterThan(0);
  expect(get('W1_0_1')).toBeCloseTo(expected, 8);
});

it('commits step 100 and stops before step 101 with a small learning rate', () => {
  const { engine, get, steps, history } = feedbackSession(2);
  engine.dispatch(set('lr_0_0', '0.0001'));
  expect(steps.repeat('advance', 99)).toBe(99);
  expect(steps.previewTransition('advance')?.changes.iteration).toBe('100');
  expect(steps.repeat('advance', 2)).toBe(1);
  expect(get('iteration')).toBe(100);
  expect(get('converged')).toBe(0);
  expect(steps.previewTransition('advance')).toBeUndefined();
  history.undo();
  expect(get('iteration')).toBe(99);
  history.redo();
  expect(get('iteration')).toBe(100);
});

it('bounds recurrent feedback across all 20 steps', () => {
  const { engine, steps, get } = feedbackSession(6);
  engine.dispatch(set('R_0_0', '0.333333'));
  expect(steps.repeat('advance', 21)).toBe(20);
  expect(get('hidden_0_0')).toBeCloseTo(1.5, 5);
});

it('allows full precision losses and perturbations and stops a rounded no-op', () => {
  const { engine, steps, get } = feedbackSession(2);
  engine.execute([set('x_0_0', '1.1234567890123456789012345678'), set('W1_0_0', '1.123')]);
  expect(checkGradient(engine, 'W1_0_0').matches).toBe('1');
  engine.execute([set('x_0_0', '0.12345678901234567'), set('W1_0_0', '0.12345678901234567')]);
  expect(steps.repeat('advance', 1)).toBe(1);
  expect(get('previousLoss')).toBeGreaterThan(0);
  const stopped = feedbackSession(2);
  stopped.engine.dispatch(set('lr_0_0', '0.0000000000001'));
  expect(stopped.steps.repeat('advance', 100)).toBe(0);
  expect(stopped.get('stalled')).toBe(1);
});

it('balances contributions to the derivative of a long product', () => {
  const schema = { x: { value: 1 }, loss: { rule: Array(36).fill('x').join(' * ') } };
  const engine = createEngine();
  engine.compile({ ...schema, ...differentiate(schema, { loss: 'loss', parameters: ['x'] }) });
  expect(Number(engine.explain('d_x').value)).toBe(36);
});
