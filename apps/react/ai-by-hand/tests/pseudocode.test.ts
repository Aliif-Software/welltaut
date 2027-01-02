import { expect, it, vi } from 'vitest';
import { Evaluator } from 'welltaut';

import { set } from '../src/engine/commands';
import { lessons } from '../src/engine/lessons';
import { pseudocode } from '../src/engine/pseudocode';
import { createEngine, openLesson } from './engine';

it('evaluates each product and the scaled attention score at workbook precision', () => {
  const { engine } = openLesson(3);
  const steps = pseudocode(engine, 'score_2_1', new Set());
  expect(steps.map((line) => line.action)).toEqual(['Multiply', 'Multiply', 'Add', 'Square root', 'Divide']);
  expect(steps.at(-1)?.value).toBe(engine.explain('score_2_1').value);
  expect(pseudocode(engine, 'score_2_1', new Set(['Q_2_0']))).toEqual([]);
});

it('shows only the active softmax branch', () => {
  const { engine } = openLesson(3);
  const trace = () => pseudocode(engine, 'weight_A_1_1', new Set());
  expect(trace()).toContainEqual({ action: 'Check', code: 'if useExp == 1', value: 'False → else' });
  expect(trace().at(-1)?.code).toContain('power(');
  engine.dispatch(set('useExp', 1));
  expect(trace().at(-1)?.code).toContain('exp(');
  expect(trace().some((line) => line.action === 'Round')).toBe(false);
  expect(pseudocode(engine, 'weight_A_1_2', new Set()).at(-1)?.value).toBe('0');
});

it('matches the engine for the visible calculations in each lesson', () => {
  for (let i = 0; i < lessons.length; i++) {
    const { engine, b } = openLesson(i);
    for (const { cells } of b.blocks) {
      for (const path of cells.flat()) {
        const { rule, value, error } = engine.explain(path);
        if (!rule || error) continue;
        const trace = pseudocode(engine, path, new Set());
        expect(trace.at(-1)?.value, path + ' ' + rule).toBe(String(value));
      }
    }
  }
});

it('uses the preview inputs without changing the committed calculation', () => {
  const { engine } = openLesson(3);
  const preview = pseudocode(engine, 'Q_0_0', new Set(), (field) =>
    field === 'X_0_0' ? '3' : String(engine.explain(field).value),
  );
  expect(preview.at(-1)?.value).toBe('3');
  expect(engine.explain('Q_0_0').value).toBe('1');
});

it('explains compound training and generation conditions at engine precision', () => {
  for (const [lesson, fields] of [
    [2, ['canTrain', 'challengeWon', 'stalled']],
    [5, ['canGenerate']],
  ] as const) {
    const { engine } = openLesson(lesson);
    for (const field of fields) {
      const trace = pseudocode(engine, field, new Set());
      expect(trace.at(-1)?.value, field).toBe(String(engine.explain(field).value));
      expect(trace.some((step) => step.action === 'And')).toBe(true);
      if (field === 'stalled') expect(trace.some((step) => step.action === 'Not')).toBe(true);
    }
  }
});

it('skips inactive logical operands and preserves null preview values', () => {
  const engine = createEngine();
  engine.compile({
    x: { value: '2', numericInput: true },
    test: { rule: 'IF(IS_NULL(x) || 1 / x > 0, 1, 0)' },
  });
  const trace = pseudocode(engine, 'test', new Set(), () => '');
  expect(trace.some((step) => step.action === 'Divide')).toBe(false);
  expect(trace.some((step) => step.action === 'Or')).toBe(true);
  expect(trace.at(-1)?.value).toBe('1');
  expect(pseudocode(engine, 'test', new Set(), () => 'Error')).toEqual([]);
});

it('handles committed error dependencies during previews and avoids double condition evaluation', () => {
  const engine = createEngine();
  engine.compile({
    flag: { value: '0', numericInput: true },
    label: { value: 'ok' },
    bad: { rule: '1 / 0' },
    result: { rule: 'IF(flag == 0 && label == "ok", 42, bad + 1)' },
    recovered: { rule: 'bad + 1' },
  });
  expect(
    pseudocode(engine, 'result', new Set(), (dep) => (dep === 'bad' ? 'Error' : String(engine.explain(dep).value))).at(
      -1,
    )?.value,
  ).toBe('42');
  expect(pseudocode(engine, 'recovered', new Set(), () => '5').at(-1)?.value).toBe('6');
  const evaluate = vi.spyOn(Evaluator.prototype, 'evaluate');
  try {
    const steps = pseudocode(engine, 'result', new Set());
    expect(steps.filter((step) => step.action === 'Check')).toEqual([
      { action: 'Check', code: 'if condition_1', value: 'True → then' },
    ]);
    const nodes = evaluate.mock.calls.map(([node]) => node);
    expect(new Set(nodes).size).toBe(nodes.length);
  } finally {
    evaluate.mockRestore();
  }
});
