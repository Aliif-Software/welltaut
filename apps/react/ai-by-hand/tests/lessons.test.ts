import { expect, it } from 'vitest';
import { lintSchema, EngineHistory, EngineTransitions, WtValidation } from 'welltaut';

import { set } from '../src/engine/commands';
import { lessons } from '../src/engine/lessons';
import { precision } from '../src/engine/softmaxMode';
import { append, contextSize, finishSentence, promptCommands, prompts, vocab } from '../src/engine/transformer';
import { openLesson } from './engine';

lessons.forEach(({ title }, i) =>
  it(title, () => {
    const { engine: e, b } = openLesson(i);
    const lint = lintSchema(b.schema, { defaultPrecision: precision, registry: e.getFunctionRegistry() });
    expect(lint.issues.filter((x) => x.severity === 'error')).toEqual([]);
    function check() {
      expect(
        Object.entries(e.getBlackboard().snapshot())
          .filter(([, v]) => v.kind === 'error')
          .slice(0, 2),
      ).toEqual([]);
    }
    check();
    if (b.schema.useExp) {
      e.dispatch(set('useExp', 1));
      check();
    }
  }),
);

it('traces transposed keys and previews future attention', () => {
  const { engine: e } = openLesson(lessons.findIndex((l) => l.title === 'Self-attention'));
  expect(e.explain('score_2_1').dependencies.sort()).toEqual(['K_0_1', 'K_1_1', 'Q_2_0', 'Q_2_1']);
  expect(e.withPreview([set('causal', 0)], (v) => Number(v.explain('A_0_2').value))).toBeGreaterThan(0);
  expect(Number(e.explain('A_0_2').value)).toBe(0);
});

it('solves XOR in point order', () => {
  const { engine: e } = openLesson(1);
  expect(['0_0', '0_1', '1_0', '1_1'].map((id) => Number(e.explain('prediction_' + id).value))).toEqual([0, 1, 1, 0]);
});

it('applies simultaneous updates and rewinds the whole step', () => {
  const { engine: e, b } = openLesson(2);
  const history = new EngineHistory(e);
  history.attach();
  const loss = () => Number(e.explain('loss_0_0').value);
  expect(loss()).toBe(1);
  expect(Number(e.explain('d_W1_0_0').value)).toBe(2);
  new EngineTransitions(new WtValidation(e), { train: { updates: b.updates, condition: b.condition } }).transition(
    'train',
  );
  expect(loss()).toBeCloseTo(0.1156);
  history.undo();
  expect(loss()).toBe(1);
  history.redo();
  expect(loss()).toBeCloseTo(0.1156);
});

it('grows causal context, previews temperature and rewinds', () => {
  const { engine: e } = openLesson(5);
  const h = new EngineHistory(e);
  h.attach();
  const get = (p: string) => Number(e.explain(p).value);
  expect(get('argmax')).toBe(2);
  expect(e.withPreview([set('temperature', 2)], (v) => Number(v.explain('prob_2').value))).toBeLessThan(get('prob_2'));
  expect(get('temperature')).toBe(1);
  append(e);
  expect(get('token_2')).toBe(2);
  append(e);
  expect(get('token_3')).toBe(3);
  h.undo();
  expect(get('length')).toBe(3);
  h.redo();
  expect(get('length')).toBe(4);
  e.execute(promptCommands([0]));
  expect(get('length')).toBe(1);
});

it('excludes masked zeros from the maximum even when all allowed scores are negative', () => {
  const { engine } = openLesson(3);
  engine.dispatch(set('W_Q_0_0', -4));
  for (const mode of [0, 1]) {
    engine.dispatch(set('useExp', mode));
    expect(Number(engine.explain('max_A_0').value)).toBeLessThan(0);
    expect(Number(engine.explain('A_0_0').value)).toBe(1);
    expect(Number(engine.explain('weight_A_0_1').value)).toBe(0);
  }
});

it('predicts complete sentences with the editable model and respects the context limit', () => {
  const { engine } = openLesson(5);
  const get = (path: string) => Number(engine.explain(path).value);
  const sentences = [
    'the cat sat on the mat.',
    'the cat sat on the mat.',
    'the dog ran home.',
    'birds can fly.',
    'the birds can fly.',
    'the dog sat on the mat.',
    'the cat ran home.',
  ];
  for (const mode of [0, 1]) {
    engine.dispatch(set('useExp', mode));
    for (const [index, prompt] of prompts.entries()) {
      engine.execute(promptCommands(prompt));
      finishSentence(engine);
      const words = Array.from({ length: get('length') }, (_, i) => vocab[get('token_' + i)]);
      expect(words.join(' ').replace(' .', '.')).toBe(sentences[index]);
      expect(get('canGenerate')).toBe(0);
    }
  }
  engine.execute(promptCommands(Array(contextSize).fill(0)));
  finishSentence(engine);
  expect(get('length')).toBe(contextSize);
  expect(get('canGenerate')).toBe(0);
  expect(() => promptCommands(Array(contextSize + 1).fill(0))).toThrow();
});

it('rejects missing and out of range vocabulary IDs', () => {
  const { engine } = openLesson(5);
  for (const id of [-1, vocab.length, 1.5, Number.NaN]) {
    expect(() => promptCommands([id])).toThrow();
    expect(() => append(engine, id)).toThrow();
  }
  const sparse: number[] = [];
  sparse.length = 1;
  expect(() => promptCommands(sparse)).toThrow();
});
