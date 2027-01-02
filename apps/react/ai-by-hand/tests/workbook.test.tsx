import { cleanup, fireEvent, render, screen } from '@testing-library/react';
// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';

import { App } from '../src/App';

afterEach(cleanup);
const cell = (label: string) => screen.getByLabelText(label);

it('previews edits, commits them once and supports keyboard history', () => {
  render(<App />);
  const plus = cell('X_0_0 +1');
  fireEvent.mouseEnter(plus);
  expect(cell('Q_0_0').textContent).toBe('2');
  fireEvent.mouseLeave(plus);
  expect(cell('Q_0_0').textContent).toBe('1');
  fireEvent.click(plus);
  expect(cell('Q_0_0').textContent).toBe('2');
  fireEvent.keyDown(window, { ctrlKey: true, key: 'z' });
  expect(cell('Q_0_0').textContent).toBe('1');
  fireEvent.keyDown(window, { metaKey: true, shiftKey: true, key: 'Z' });
  expect(cell('Q_0_0').textContent).toBe('2');
  const mask = screen.getByRole('switch');
  fireEvent.mouseEnter(mask);
  expect(cell('A_0_2').textContent).not.toBe('0');
  fireEvent.mouseLeave(mask);
  expect(cell('A_0_2').textContent).toBe('0');
});

it('grades answers, hides the result in hints and clears drafts on exit', () => {
  render(<App />);
  const solve = screen.getByText('Solve by Hand');
  fireEvent.click(solve);
  const input = cell('score_2_1') as HTMLInputElement;
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: '12' } });
  expect(input.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(input, { target: { value: '0.71' } });
  expect(input.getAttribute('aria-invalid')).toBe('false');
  fireEvent.click(screen.getByText('Hint'));
  expect(document.querySelector('aside')?.textContent).toContain('SQRT(2)');
  expect(document.querySelector('aside')?.textContent).not.toContain('0.71');
  fireEvent.click(screen.getByText('Reveal answer'));
  expect(cell('score_2_1').textContent).toBe('0.71');
  fireEvent.click(screen.getByText('Explore'));
  fireEvent.click(solve);
  expect((cell('score_2_1') as HTMLInputElement).value).toBe('');
});

it('changes context dimensions and restores the prompt on undo', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Tiny LLM'));
  expect(screen.queryByLabelText('a_A_2_2')).toBeNull();
  const temperature = screen.getByText('2×');
  const probability = cell('prob_2').textContent;
  fireEvent.mouseEnter(temperature);
  expect(cell('prob_2').textContent).not.toBe(probability);
  fireEvent.mouseLeave(temperature);
  expect(cell('prob_2').textContent).toBe(probability);
  fireEvent.click(screen.getByText('Next Token'));
  expect(screen.getByText('the cat sat')).toBeTruthy();
  expect(cell('a_A_2_2')).toBeTruthy();
  fireEvent.click(screen.getByText('↶ Undo'));
  expect(screen.queryByLabelText('a_A_2_2')).toBeNull();
});

it('regrades stored answers when an upstream input changes and persists them across targets', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Solve by Hand'));
  const practice = screen.getByLabelText(/Practice/) as HTMLSelectElement;
  fireEvent.change(practice, { target: { value: 'Q' } });
  const answer = cell('Q_0_0');
  fireEvent.change(answer, { target: { value: '1.01' } });
  expect(answer.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(answer, { target: { value: '1' } });
  expect(answer.getAttribute('aria-invalid')).toBe('false');
  expect(screen.getByText(/1 \/ 6 correct/)).toBeTruthy();
  fireEvent.click(cell('X_0_0 +1'));
  expect(answer.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(practice, { target: { value: 'K' } });
  fireEvent.change(practice, { target: { value: 'Q' } });
  expect((cell('Q_0_0') as HTMLInputElement).value).toBe('1');
});

it('previews training without advancing history, then reaches the goal and rewinds', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Backpropagation'));
  const button = screen.getByText('Step SGD');
  fireEvent.mouseEnter(button);
  expect(cell('loss_0_0').textContent).toBe('0.12');
  fireEvent.mouseLeave(button);
  expect(cell('loss_0_0').textContent).toBe('1');
  expect((screen.getByText('↶ Undo') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Run up to 5 steps'));
  expect(screen.getByText('Solved within five steps.')).toBeTruthy();
  fireEvent.click(screen.getByText('↶ Undo'));
  expect(screen.getByText('Step 2')).toBeTruthy();
});

it('counts XOR edits atomically and rejects invalid drafts without changing weights', () => {
  render(<App />);
  fireEvent.click(screen.getByText('XOR network'));
  fireEvent.click(screen.getByText('Start XOR challenge'));
  fireEvent.click(cell('W2_0_0 +1'));
  fireEvent.click(cell('W2_0_1 +1'));
  expect(screen.getByText(/4 \/ 4 correct · 2 edits · Solved/)).toBeTruthy();
  fireEvent.click(screen.getByText('↶ Undo'));
  expect(screen.getByText(/3 \/ 4 correct · 1 edits/)).toBeTruthy();
  fireEvent.change(cell('W2_0_0'), { target: { value: '101' } });
  expect(screen.getByRole('alert').textContent).toContain('100');
  expect((cell('W2_0_0') as HTMLInputElement).value).toBe('1');
});

it('counts only canonical changes to XOR weights', () => {
  render(<App />);
  fireEvent.click(screen.getByText('XOR network'));
  fireEvent.click(screen.getByText('Start XOR challenge'));
  const weight = cell('W2_0_0');
  for (const value of ['0.0', '-0.00', '00.000']) {
    fireEvent.change(weight, { target: { value } });
    expect(screen.getByText(/· 0 edits/)).toBeTruthy();
  }
  for (const value of ['0.1', '0.10', '00.100']) {
    fireEvent.change(weight, { target: { value } });
    expect(screen.getByText(/· 1 edits/)).toBeTruthy();
  }
  fireEvent.click(screen.getByText('↶ Undo'));
  expect(screen.getByText(/· 0 edits/)).toBeTruthy();
});
