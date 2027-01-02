import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';

import { App } from '../src/App';

afterEach(cleanup);
const cell = (label: string) =>
  screen.queryByLabelText(label) ??
  screen.getByLabelText((name, element) => name.startsWith(label + ' ') && !!element?.closest('button[data-computed]'));

it('shows one stable pair of controls for the selected input and outlines referenced ranges', () => {
  render(<App />);
  const steps = () => document.querySelectorAll('button[aria-label$=" +1"], button[aria-label$=" -1"]');
  expect(steps()).toHaveLength(0);
  const edges = (path: string) => cell(path).parentElement!.dataset.edges?.trim().split(/ +/);
  expect(edges('Q_2_0')).toEqual(['top', 'bottom', 'left']);
  expect(edges('Q_2_1')).toEqual(['top', 'bottom', 'right']);
  expect(edges('K_0_1')).toEqual(['top', 'left', 'right']);
  expect(edges('K_1_1')).toEqual(['bottom', 'left', 'right']);
  fireEvent.focus(cell('X_0_0'));
  fireEvent.mouseEnter(cell('X_1_1'));
  expect(steps()).toHaveLength(2);
  expect(cell('X_0_0 +1').closest('[data-block]')?.getAttribute('data-block')).toBe('X');
  fireEvent.click(cell('W_Q_0_0'));
  expect(steps()).toHaveLength(2);
  expect(screen.queryByLabelText('X_0_0 +1')).toBeNull();
  fireEvent.click(cell('Q_0_0'));
  expect(steps()).toHaveLength(0);
});

it('traces upstream through both projections to only the referenced input rows and weights', () => {
  render(<App />);
  const highlighted = (path: string) => cell(path).parentElement!.hasAttribute('data-edges');
  for (const path of ['Q_2_0', 'K_0_1', 'X_2_1', 'X_1_0', 'W_Q_0_1', 'W_K_1_0'])
    expect(highlighted(path), path).toBe(true);
  for (const path of ['X_0_0', 'W_V_0_0', 'V_1_1', 'Q_1_0', 'K_1_2']) expect(highlighted(path), path).toBe(false);
  fireEvent.focus(cell('out_2_0'));
  for (const path of ['A_2_1', 'mask_2_1', 'score_2_1', 'V_1_0', 'W_V_1_0', 'W_K_1_0', 'X_0_0'])
    expect(highlighted(path), path).toBe(true);
  expect(highlighted('W_V_1_1')).toBe(false);
  fireEvent.focus(cell('X_0_0'));
  expect(highlighted('W_K_1_0')).toBe(false);
  expect(highlighted('Q_0_1')).toBe(true);
});

it('switches between full and immediate traces without changing selection or history', () => {
  render(<App />);
  const toggle = () => screen.getByRole('checkbox', { name: 'Full trace' }) as HTMLInputElement;
  const highlighted = (path: string) => cell(path).parentElement!.hasAttribute('data-edges');
  expect(toggle().checked).toBe(true);
  expect(highlighted('W_K_0_1')).toBe(true);
  fireEvent.click(toggle());
  expect(highlighted('W_K_0_1')).toBe(false);
  expect(highlighted('K_0_1')).toBe(true);
  expect(highlighted('mask_2_1')).toBe(true);
  expect(document.querySelector('aside')?.textContent).toContain('score_2_1');
  expect((screen.getByText('↶ Undo') as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByText('Linear layer'));
  expect(toggle().checked).toBe(false);
  fireEvent.click(screen.getByText('Self-attention'));
  fireEvent.click(screen.getByText('↺ Reset lesson'));
  expect(toggle().checked).toBe(false);
  fireEvent.click(toggle());
  expect(highlighted('W_K_0_1')).toBe(true);
});

it('previews edits, commits them once and supports keyboard history', () => {
  render(<App />);
  fireEvent.click(cell('X_0_0'));
  const plus = cell('X_0_0 +1');
  fireEvent.mouseEnter(plus);
  expect(cell('Q_0_0').textContent).toBe('2');
  fireEvent.mouseLeave(plus);
  expect(cell('Q_0_0').textContent).toBe('1');
  fireEvent.click(plus);
  expect(cell('Q_0_0').textContent).toBe('2');
  fireEvent.keyDown(document.body, { ctrlKey: true, key: 'z' });
  expect(cell('Q_0_0').textContent).toBe('1');
  fireEvent.keyDown(document.body, { metaKey: true, shiftKey: true, key: 'Z' });
  expect(cell('Q_0_0').textContent).toBe('2');
  fireEvent.keyDown(plus, { ctrlKey: true, key: 'z' });
  expect(cell('Q_0_0').textContent).toBe('1');
  fireEvent.keyDown(plus, { ctrlKey: true, key: 'y' });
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
  fireEvent.click(cell('X_0_0'));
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
  fireEvent.click(cell('W2_0_0'));
  fireEvent.click(cell('W2_0_0 +1'));
  fireEvent.click(cell('W2_0_1'));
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

it('treats focused typing as a single edit and keeps rejected prefixes out of history', () => {
  render(<App />);
  fireEvent.click(screen.getByText('XOR network'));
  fireEvent.click(screen.getByText('Start XOR challenge'));
  const weight = cell('W2_0_0') as HTMLInputElement;
  function type(text: string) {
    fireEvent.focus(weight);
    for (let i = 1; i <= text.length; i++) fireEvent.change(weight, { target: { value: text.slice(0, i) } });
    fireEvent.blur(weight);
  }
  type('101');
  expect(weight.value).toBe('0');
  type('12');
  expect(screen.getByText(/1 edits/)).toBeTruthy();
  fireEvent.focus(weight);
  fireEvent.change(weight, { target: { value: '-' } });
  fireEvent.keyDown(weight, { ctrlKey: true, key: 'z' });
  expect(weight.value).toBe('12');
  fireEvent.blur(weight);
  fireEvent.click(screen.getByText('↶ Undo'));
  expect(weight.value).toBe('0');
});

it('keeps worksheet edits and focus and limits keyboard undo to the workbook', () => {
  render(
    <>
      <input aria-label="search" />
      <App />
    </>,
  );
  fireEvent.click(cell('X_0_0'));
  fireEvent.click(cell('X_0_0 +1'));
  fireEvent.click(screen.getByText('Linear layer'));
  fireEvent.click(screen.getByText('Self-attention'));
  expect(document.activeElement?.textContent).toContain('Self-attention');
  fireEvent.keyDown(cell('search'), { ctrlKey: true, key: 'z' });
  expect(cell('Q_0_0').textContent).toBe('2');
  fireEvent.click(screen.getByText('↶ Undo'));
  expect(cell('Q_0_0').textContent).toBe('1');
});

it('previews grades, rejects oversized answers and restores the exercise on undo', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Solve by Hand'));
  const practice = screen.getByLabelText(/Practice/) as HTMLSelectElement;
  fireEvent.change(practice, { target: { value: 'Q' } });
  fireEvent.click(screen.getByText('Solve by Hand'));
  expect(practice.value).toBe('Q');
  const answer = cell('Q_0_0');
  fireEvent.focus(answer);
  fireEvent.change(answer, { target: { value: '1' } });
  fireEvent.click(cell('X_0_0'));
  fireEvent.mouseEnter(cell('X_0_0 +1'));
  expect(answer.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByText(/0 \/ 6 correct/)).toBeTruthy();
  fireEvent.mouseLeave(cell('X_0_0 +1'));
  expect(answer.getAttribute('aria-invalid')).toBe('false');
  fireEvent.change(answer, { target: { value: '9'.repeat(70) } });
  expect(answer.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByText(/0 \/ 6 correct/)).toBeTruthy();
  fireEvent.change(answer, { target: { value: '1' } });
  fireEvent.click(screen.getByText('Explore'));
  fireEvent.click(screen.getByText('↶ Undo'));
  expect((cell('Q_0_0') as HTMLInputElement).value).toBe('1');
  fireEvent.click(screen.getByText('↷ Redo'));
  expect(cell('Q_0_0').textContent).toBe('1');
});

it('invalidates previews on append, commits range changes and selects a visible token', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Tiny LLM'));
  fireEvent.mouseEnter(screen.getByText('2×'));
  fireEvent.click(screen.getByText('Next Token'));
  expect(screen.queryByText('Preview')).toBeNull();
  const range = screen.getByRole('slider') as HTMLInputElement;
  fireEvent.change(range, { target: { value: '2' } });
  fireEvent.blur(range);
  expect(range.value).toBe('2');
  fireEvent.click(cell('a_A_2_2'));
  fireEvent.change(screen.getByLabelText('Starter prompt'), { target: { value: '1' } });
  expect(document.querySelector('aside')?.textContent).toContain('a_A_0_0');
  fireEvent.click(screen.getByText('Solve by Hand'));
  fireEvent.change(screen.getByLabelText(/Practice/), { target: { value: 'argmax' } });
  expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(1);
});

it('uses exact operands and decimal rounding and follows keyboard selection over hover', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Linear layer'));
  const input = cell('x_0_0') as HTMLInputElement;
  fireEvent.change(input, { target: { value: '1.0049999999999999999' } });
  expect(input.value).toBe('1');
  fireEvent.change(input, { target: { value: '0.004' } });
  fireEvent.change(cell('W_0_0'), { target: { value: '100' } });
  fireEvent.mouseEnter(cell('dot_1_0'));
  fireEvent.focus(cell('dot_0_0'));
  const bar = document.querySelector('aside')!;
  expect(bar.textContent).toContain('100 × 0.004');
  expect(bar.textContent).toContain('= 1.4');
  fireEvent.click(screen.getByText('x_0_0'));
  expect(document.activeElement).toBe(bar);
});

it('clears trial errors and keeps previews consistent with the challenge', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Q-learning'));
  fireEvent.click(cell('action_0_0'));
  const decrement = cell('action_0_0 -1');
  fireEvent.mouseEnter(decrement);
  expect(screen.getByRole('alert').textContent).toContain('Choose action');
  fireEvent.mouseLeave(decrement);
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByText('XOR network'));
  fireEvent.click(screen.getByText('Start XOR challenge'));
  fireEvent.click(cell('W2_0_0'));
  fireEvent.mouseEnter(cell('W2_0_0 +1'));
  expect(screen.getByText(/3 \/ 4 correct · 1 edits/)).toBeTruthy();
  fireEvent.mouseLeave(cell('W2_0_0 +1'));
  expect(screen.getByText(/2 \/ 4 correct · 0 edits/)).toBeTruthy();
  fireEvent.click(screen.getByText('Solve by Hand'));
  const options = Array.from((screen.getByLabelText(/Practice/) as HTMLSelectElement).options, (o) => o.value);
  expect(options).not.toContain('truth');
  expect(options).not.toContain('points');
});

it('requires a real training step and invalidates improvement after changing the target', () => {
  render(<App />);
  fireEvent.click(screen.getByText('Backpropagation'));
  fireEvent.click(screen.getByText('Step SGD'));
  expect(screen.getByText(/Improvement 0.8844/)).toBeTruthy();
  fireEvent.change(cell('target_0_0'), { target: { value: '1.34' } });
  expect(screen.queryByText('Solved within five steps.')).toBeNull();
  expect(screen.getByText(/Improvement —/)).toBeTruthy();
  fireEvent.click(screen.getByText('↺ Reset lesson'));
  fireEvent.change(cell('target_0_0'), { target: { value: '1.90000000001' } });
  expect(screen.queryByText('Solved within five steps.')).toBeNull();
  expect(screen.getByText(/Loss 0.00999/)).toBeTruthy();
});

it('anchors attention traces to the selected Q row, transposed K column and score cell', () => {
  let resize = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(update: () => void) {
        resize = update;
      }
      observe() {}
      disconnect() {}
    },
  );
  try {
    render(<App />);
    const bar = document.querySelector('aside')!;
    for (const action of ['↶ Undo', '↷ Redo', '↺ Reset lesson', 'Inspect']) {
      expect(bar.contains(screen.getByText(action))).toBe(true);
    }
    function bounds(element: Element, x: number, y: number, w: number, h: number) {
      element.getBoundingClientRect = () => new DOMRect(x, y - 300, w, h);
    }
    const svg = document.querySelector('svg:has(marker)')!;
    bounds(svg, 10, 20, 700, 900);
    for (const [name, x, y] of [
      ['Q', 100, 100],
      ['K', 300, 100],
      ['score', 100, 300],
    ] as const) {
      const block = document.querySelector('[data-block="' + name + '"]')!;
      bounds(block, x, y - 30, 120, 120);
      bounds(block.querySelector('[role=group]')!, x, y, 120, 90);
    }
    bounds(cell('Q_2_0').parentElement!, 100, 160, 60, 30);
    bounds(cell('Q_2_1').parentElement!, 160, 160, 60, 30);
    bounds(cell('K_0_1').parentElement!, 340, 100, 40, 45);
    bounds(cell('K_1_1').parentElement!, 340, 145, 40, 45);
    bounds(cell('score_2_1').parentElement!, 140, 360, 40, 30);
    act(() => resize());
    const paths = Array.from(svg.querySelectorAll(':scope > path[data-tone="up"]'), (el) => el.getAttribute('d')!);
    // The bottom-center score is only exposed on its bottom edge.
    expect(paths.sort()).toEqual([
      expect.stringMatching(/^M350 170 .* L161 370$/),
      expect.stringMatching(/^M90 165 .* L139 370$/),
    ]);
    bounds(cell('Q_1_0').parentElement!, 100, 130, 60, 30);
    bounds(cell('Q_1_1').parentElement!, 160, 130, 60, 30);
    bounds(cell('score_1_1').parentElement!, 140, 330, 40, 30);
    fireEvent.focus(cell('score_1_1'));
    const inner = Array.from(svg.querySelectorAll(':scope > path[data-tone="up"]'), (el) => el.getAttribute('d')!);
    expect(inner).toHaveLength(2);
    for (const path of inner) {
      const [x, y, tx, ty] = path
        .split(' ')
        .slice(-4)
        .map((v) => Number(v.replace('L', '')));
      // Only the final straight segment may cross the grid border.
      expect(x < 90 || x > 210 || y < 280 || y > 370).toBe(true);
      expect((x === tx && (ty === 310 || ty === 340)) || (y === ty && (tx === 130 || tx === 170))).toBe(true);
    }

    // A is level with Output. V descends from above, so its arrow must
    // take the upper slot even though the formula lists A first.
    for (const [name, x, y] of [
      ['A', 100, 600],
      ['V', 415, 300],
      ['out', 480, 600],
    ] as const) {
      const block = document.querySelector('[data-block="' + name + '"]')!;
      bounds(block, x, y - 30, 120, 105);
      bounds(block.querySelector('[role=group]')!, x, y, 120, 75);
    }
    for (let j = 0; j < 3; j++) {
      bounds(cell('A_2_' + j).parentElement!, 100 + j * 40, 650, 40, 24);
      bounds(cell('V_' + j + '_0').parentElement!, 415, 300 + j * 25, 60, 24);
    }
    bounds(cell('out_2_0').parentElement!, 480, 650, 60, 24);
    fireEvent.focus(cell('out_2_0'));
    const output = Array.from(svg.querySelectorAll(':scope > path[data-tone="up"]'), (el) => el.getAttribute('d')!);
    expect(output.sort()).toEqual([
      expect.stringMatching(/^M210 642 .* L470 649$/),
      expect.stringMatching(/^M435 355 .* L470 635$/),
    ]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('inspects the targeted cell by mouse or keyboard and preserves Shift+right-click', ({ onTestFinished }) => {
  // jsdom doesn't implement modal dialogs.
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true;
    },
  });
  onTestFinished(() => {
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  });
  render(<App />);
  const debuggerDialog = () => screen.queryByRole('dialog', { name: 'Calculation debugger' });
  expect(fireEvent.contextMenu(cell('Q_0_0'), { shiftKey: true })).toBe(true);
  expect(debuggerDialog()).toBeNull();
  expect(fireEvent.contextMenu(cell('Q_0_0'))).toBe(false);
  expect(debuggerDialog()?.textContent).toContain('Q_0_0');
  const dialog = within(debuggerDialog()!);
  const back = dialog.getByRole('button', { name: /Back/ }) as HTMLButtonElement;
  expect(back.disabled).toBe(true);
  expect(dialog.getByText('With values')).toBeTruthy();
  const toggle = () => dialog.getByRole('button', { name: 'Expand Q_0_0' });
  fireEvent.click(toggle());
  const input = () => dialog.getByRole('button', { name: 'X_0_0' });
  const steps = dialog.getByRole('list');
  steps.scrollTop = 30;
  fireEvent.click(input());
  expect(dialog.queryByText('Q_0_0')).toBeNull();
  expect(steps.scrollTop).toBe(0);
  fireEvent.click(back);
  expect(toggle().getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(input());
  expect(steps.scrollTop).toBe(30);
  expect(back.disabled).toBe(true);
  fireEvent(debuggerDialog()!, new Event('close'));
  expect(debuggerDialog()).toBeNull();
  fireEvent.keyDown(cell('X_1_1'), { key: 'F10', shiftKey: true });
  expect(debuggerDialog()?.textContent).toContain('X_1_1');
});
