// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ArityKind,
  CommandType,
  WtEngine,
  testPattern,
  ErrorCode,
  HiddenValueBehavior,
  InvalidNumericDraftMessage,
  ValidationRuleName,
  PrecisionMode,
  type AuthoringSchema,
  type WtSchema,
} from '@welltaut/core';
import { Activity } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { useWtEngineContext, WtCollection, WtField, WtForm } from '../src/ui';
import { useWtField } from '../src/use-wt-field';
import { useWtValidationStatus } from '../src/use-wt-validation-status';

afterEach(cleanup);

it('refreshes a bare field when only its pattern diagnostic changes', () => {
  const engine = new WtEngine();
  engine.registerFunction('CHECK_CODE', { kind: ArityKind.Exact, count: 1 }, ([source]) => {
    const result = testPattern('a', String(source));
    return result.ok ? result : { ok: false, error: { ...result.error, message: 'Invalid code' } };
  });
  engine.compile({
    source: { value: '[' },
    field: {
      value: 5,
      visibility: { rule: 'CHECK_CODE(source)', onHide: HiddenValueBehavior.Preserve },
    },
  });
  function Probe() {
    const field = useWtField(engine, 'field');
    return <output>{field.evaluationError?.patternProblem ?? 'clear'}</output>;
  }
  const { unmount } = render(<Probe />);
  expect(screen.getByText('syntax')).toBeTruthy();
  act(() => {
    engine.dispatch({ type: CommandType.SetValue, path: 'source', payload: '(?=a)' });
  });
  expect(screen.getByText('unsupported')).toBeTruthy();
  act(() => {
    engine.dispatch({ type: CommandType.SetValue, path: 'source', payload: 'a' });
  });
  expect(screen.getByText('clear')).toBeTruthy();
  unmount();
  engine.destroy();
});

it('updates a bare React field when a visibility diagnostic changes', () => {
  const engine = new WtEngine();
  engine.compile({
    divisor: { value: -1 },
    field: {
      value: 5,
      visibility: { rule: '1 / divisor > 0', onHide: HiddenValueBehavior.Preserve },
    },
  });
  const Probe = () => {
    const field = useWtField(engine, 'field');
    return <output>{field.evaluationError?.code ?? 'clear'}</output>;
  };
  render(<Probe />);
  expect(screen.getByText('clear')).toBeTruthy();
  act(() => {
    engine.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: 0 });
  });
  expect(screen.getByText(ErrorCode.EvalDivisionByZero)).toBeTruthy();
  act(() => {
    engine.dispatch({ type: CommandType.SetValue, path: 'divisor', payload: -1 });
  });
  expect(screen.getByText('clear')).toBeTruthy();
});

it('uses exact draft bounds for a flat decimal field and clears a draft on a same-value reset', async () => {
  const onValidSubmit = vi.fn();
  render(
    <WtForm
      schema={{ amount: { value: '1', precision: PrecisionMode.Decimal } }}
      options={{ engineOptions: { decimal: { maxScale: 2, divisionScale: 2 } } }}
      onValidSubmit={onValidSubmit}
    >
      {(api) => (
        <>
          <WtField path="amount" label="Amount" />
          <button type="button" onClick={() => api.engine.dispatch({ path: 'amount', type: CommandType.Reset })}>
            Reset
          </button>
          <button type="submit">Submit</button>
        </>
      )}
    </WtForm>,
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
  expect(input.getAttribute('inputmode')).toBe('decimal');
  fireEvent.change(input, { target: { value: '1.234' } });
  expect(input.value).toBe('1.234');
  expect(input.getAttribute('aria-invalid')).toBe('true');
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(document.activeElement).toBe(input));
  expect(onValidSubmit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
  expect(input.value).toBe('1');
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(onValidSubmit).toHaveBeenCalledOnce());
});

it('shows the numeric draft error before a committed required error', () => {
  const quantityRequired = 'Quantity is required';
  render(
    <WtForm
      schema={{
        version: '1',
        fields: {
          quantity: {
            type: 'number',
            value: null,
            validations: [{ rule: ValidationRuleName.Required, message: quantityRequired }],
          },
        },
      }}
      onValidSubmit={vi.fn()}
    >
      <WtField path="quantity" label="Quantity" />
    </WtForm>,
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Quantity' });
  expect(screen.getByRole('alert').textContent).toBe(quantityRequired);
  fireEvent.input(input, { target: { value: 'abc' } });
  expect(screen.getByRole('alert').textContent).toBe(InvalidNumericDraftMessage);
  expect(document.getElementById(input.getAttribute('aria-describedby') ?? '')).toBe(screen.getByRole('alert'));
  fireEvent.input(input, { target: { value: '' } });
  expect(screen.getByRole('alert').textContent).toBe(quantityRequired);
});

it('recovers after deleting rejected text from a field with an empty committed value', async () => {
  const submit = vi.fn();
  function Status() {
    const status = useWtValidationStatus(undefined, ['amount']);
    return <output>{status.ready ? 'Ready' : 'Blocked'}</output>;
  }
  render(
    <WtForm schema={{ version: '1', fields: { amount: { type: 'number', value: null } } }} onValidSubmit={submit}>
      <WtField path="amount" label="Amount" />
      <Status />
      <button type="submit">Submit</button>
    </WtForm>,
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
  fireEvent.input(input, { target: { value: 'abc' } });
  expect(screen.getByText('Blocked')).toBeTruthy();
  expect(screen.getByText('Enter a valid number')).toBeTruthy();
  fireEvent.blur(input);
  expect(screen.getByText('Blocked')).toBeTruthy();
  fireEvent.input(input, { target: { value: '' } });
  expect(screen.getByText('Ready')).toBeTruthy();
  expect(screen.queryByText('Enter a valid number')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(submit).toHaveBeenCalledOnce());
});

it('restores rejected Decimal edits across Activity and displays the draft error first', async () => {
  const submit = vi.fn();
  const invalid = vi.fn();
  const schema = {
    version: '1',
    fields: {
      amount: {
        type: 'number',
        value: null,
        precision: PrecisionMode.Decimal,
        validations: [{ rule: ValidationRuleName.Required, message: 'Amount is required' }],
      },
    },
  };
  function Form({ visible }: { visible: boolean }) {
    return (
      <WtForm schema={schema} onValidSubmit={submit} onInvalidSubmit={invalid}>
        <Activity mode={visible ? 'visible' : 'hidden'}>
          <WtField path="amount" label="Amount" />
        </Activity>
        <button type="submit">Submit</button>
      </WtForm>
    );
  }
  const { rerender } = render(<Form visible />);
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
  fireEvent.input(input, { target: { value: 'abc' } });
  expect(screen.getByText('Enter a valid number')).toBeTruthy();
  expect(screen.queryByText('Amount is required')).toBeNull();
  rerender(<Form visible={false} />);
  rerender(<Form visible />);
  expect(input.value).toBe('abc');
  expect(screen.getByText('Enter a valid number')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
  await waitFor(() => expect(invalid).toHaveBeenCalledOnce());
  expect(invalid).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      errorsByPath: { amount: expect.arrayContaining([InvalidNumericDraftMessage]) },
    }),
  );
  expect(submit).not.toHaveBeenCalled();
});

it('preserves a rejected edit and blocks submission when Activity hides the whole form', async () => {
  const valid = vi.fn();
  const invalid = vi.fn();
  const schema: AuthoringSchema = {
    version: '1',
    fields: { amount: { type: 'number', value: 7 } },
  };
  function Form({ hidden = false }: { hidden?: boolean }) {
    return (
      <Activity mode={hidden ? 'hidden' : 'visible'}>
        <WtForm schema={schema} onValidSubmit={valid} onInvalidSubmit={invalid}>
          <WtField path="amount" label="Amount" />
          <button type="submit">Submit</button>
        </WtForm>
      </Activity>
    );
  }
  const { rerender } = render(<Form />);
  fireEvent.input(screen.getByRole('textbox', { name: 'Amount' }), { target: { value: 'abc' } });
  await act(async () => rerender(<Form hidden />));
  rerender(<Form />);

  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
  const submit = screen.getByRole('button', { name: 'Submit' });
  expect(input.value).toBe('abc');
  fireEvent.click(submit);
  await waitFor(() => expect(invalid).toHaveBeenCalledOnce());
  expect(valid).not.toHaveBeenCalled();

  fireEvent.input(input, { target: { value: '8' } });
  fireEvent.click(submit);
  await waitFor(() => expect(valid).toHaveBeenCalledOnce());
});

it('switches an authoring field between editor and calculated output on metadata-only commits', () => {
  const schema: AuthoringSchema = {
    version: '1',
    fields: { amount: { type: 'number', value: 15 } },
  };
  function PatchButton({ rule, label }: { rule: string | undefined; label: string }) {
    const ctx = useWtEngineContext();
    return (
      <button
        type="button"
        onClick={() =>
          ctx?.engine.dispatch({
            type: CommandType.PatchMetadata,
            path: 'amount',
            payload: { rule },
          })
        }
      >
        {label}
      </button>
    );
  }
  render(
    <WtForm schema={schema} onValidSubmit={() => {}}>
      <WtField path="amount" label="Amount" />
      <PatchButton rule="10 + 5" label="Calculate" />
      <PatchButton rule={undefined} label="Edit" />
    </WtForm>,
  );

  expect(screen.getByRole('textbox', { name: 'Amount' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  expect(screen.queryByRole('textbox', { name: 'Amount' })).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('15');
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
  fireEvent.input(input, { target: { value: '16' } });
  expect(input.value).toBe('16');
});

it.each([
  { rule: 'x + 2', before: '3', after: '7', invalid: 'false' },
  { rule: 'missing + 2', before: '', after: '', invalid: 'true' },
])('keeps the patched rule "$rule" and authoring labels across Activity', async ({ rule, before, after, invalid }) => {
  const schema: AuthoringSchema = {
    version: '1',
    fields: {
      x: { type: 'number', value: 1, ui: { label: 'Base amount' } },
      amount: { type: 'number', value: 0, ui: { label: 'Amount' } },
    },
  };
  function PatchRule() {
    const ctx = useWtEngineContext();
    return (
      <button
        type="button"
        onClick={() =>
          ctx?.engine.dispatch({
            type: CommandType.PatchMetadata,
            path: 'amount',
            payload: { rule },
          })
        }
      >
        Calculate
      </button>
    );
  }
  function Form({ hidden = false }: { hidden?: boolean }) {
    return (
      <Activity mode={hidden ? 'hidden' : 'visible'}>
        <WtForm schema={schema} onValidSubmit={() => {}}>
          <WtField path="x" />
          <WtField path="amount" />
          <PatchRule />
        </WtForm>
      </Activity>
    );
  }
  const { rerender } = render(<Form />);
  fireEvent.click(screen.getByRole('button', { name: 'Calculate' }));
  expect(screen.getByRole('status', { name: 'Amount' }).textContent).toBe(before);
  await act(async () => rerender(<Form hidden />));
  rerender(<Form />);

  const output = screen.getByRole('status', { name: 'Amount' });
  expect(output.textContent).toBe(before);
  expect(output.getAttribute('aria-invalid')).toBe(invalid);
  fireEvent.input(screen.getByRole('textbox', { name: 'Base amount' }), {
    target: { value: '5' },
  });
  expect(output.textContent).toBe(after);
});

it('rejects an invalid draft immediately after a precision-only metadata patch', async () => {
  const valid = vi.fn();
  const invalid = vi.fn();
  function PatchPrecision() {
    const ctx = useWtEngineContext();
    return (
      <button
        type="button"
        onClick={() =>
          ctx?.engine.dispatch({
            type: CommandType.PatchMetadata,
            path: 'amount',
            payload: { precision: PrecisionMode.Decimal },
          })
        }
      >
        Use decimal
      </button>
    );
  }
  render(
    <WtForm schema={{ amount: { value: null } }} onValidSubmit={valid} onInvalidSubmit={invalid}>
      <WtField path="amount" label="Amount" />
      <PatchPrecision />
      <button type="submit">Submit</button>
    </WtForm>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Use decimal' }));
  const input = screen.getByRole('textbox', { name: 'Amount' });
  expect(input.getAttribute('inputmode')).toBe('decimal');
  fireEvent.input(input, { target: { value: 'abc' } });
  fireEvent.click(screen.getByRole('button', { name: 'Submit' }));

  await waitFor(() => expect(invalid).toHaveBeenCalledOnce());
  expect(valid).not.toHaveBeenCalled();
  expect(screen.getByText(InvalidNumericDraftMessage)).toBeTruthy();
});

it.each(['flat', 'empty', 'nested'])(
  'cleans up patched row values and validators after Activity (%s template)',
  async (template) => {
    const valid = vi.fn();
    const invalid = vi.fn();
    const nested = template === 'nested';
    const itemSchema: WtSchema = template === 'empty' ? {} : { name: { value: 'Row' } };
    if (nested) itemSchema['details'] = { collection: { itemSchema: { note: { value: '' } } } };
    const rowPath = nested ? 'items[0].details[0]' : 'items[0]';
    const feePath = `${rowPath}.fee`;
    const requiredPath = `${rowPath}.required`;
    const sumRule = nested ? 'SUM(items[*].details[*].fee)' : 'SUM(items[*].fee)';
    const schema: WtSchema = {
      items: { collection: { itemSchema } },
      total: { value: 0 },
    };
    function Form({ hidden = false }: { hidden?: boolean }) {
      return (
        <Activity mode={hidden ? 'hidden' : 'visible'}>
          <WtForm schema={schema} onValidSubmit={valid} onInvalidSubmit={invalid}>
            {(wt) => (
              <>
                <button
                  type="button"
                  onClick={() => {
                    wt.appendItem('items');
                    if (nested) wt.appendItem('items[0].details');
                    wt.batch((dispatch) => {
                      dispatch({
                        type: CommandType.PatchMetadata,
                        path: feePath,
                        payload: { value: 7 },
                      });
                      dispatch({
                        type: CommandType.PatchMetadata,
                        path: requiredPath,
                        payload: {
                          value: '',
                          validations: [{ rule: ValidationRuleName.Required, message: 'Required row detail' }],
                        },
                      });
                      dispatch({
                        type: CommandType.PatchMetadata,
                        path: 'total',
                        payload: { rule: sumRule },
                      });
                    });
                  }}
                >
                  Add row
                </button>
                <WtField path="total" label="Total fees" />
                <WtCollection path="items">
                  {({ rows, removeByKey }) => (
                    <ul>
                      {rows.map((row) => (
                        <li key={row.key}>
                          <button type="button" onClick={() => removeByKey(row.key)}>
                            Delete row
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </WtCollection>
                <button type="submit">Submit</button>
              </>
            )}
          </WtForm>
        </Activity>
      );
    }
    const { rerender } = render(<Form />);
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }));
    await act(async () => rerender(<Form hidden />));
    rerender(<Form />);

    const submit = screen.getByRole('button', { name: 'Submit' });
    expect(screen.getByRole('status', { name: 'Total fees' }).textContent).toBe('7');
    fireEvent.click(submit);
    await waitFor(() => expect(invalid).toHaveBeenCalledOnce());
    expect(invalid).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        errorsByPath: { [requiredPath]: ['Required row detail'] },
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Delete row' }));
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect.soft(screen.getByRole('status', { name: 'Total fees' }).textContent).toBe('0');
    fireEvent.click(submit);
    await waitFor(() => expect(valid).toHaveBeenCalledOnce());
  },
);
