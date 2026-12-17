// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ArityKind,
  AsyncValidationService,
  CommandOrigin,
  CommandType,
  WtEngine,
  testPattern,
  WtValidation,
  EngineHistory,
  ErrorCode,
  HiddenValueBehavior,
  InvalidNumericDraftMessage,
  ValidationRuleName,
  PrecisionMode,
  type AuthoringSchema,
  type WtSchema,
  type WtTextResolver,
} from '@welltaut/core';
import { Activity, memo, Profiler, useEffect, useMemo, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useWtEngineContext, WtCollection, WtField, WtForm, WtNode } from '../src/ui';
import { WtInputField } from '../src/ui/wt-input-field';
import { WtSelectField } from '../src/ui/wt-select-field';
import { WtTextareaField } from '../src/ui/wt-textarea-field';
import { useWtEngine } from '../src/use-wt-engine';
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
          <button
            type="button"
            onClick={() => api.engine.dispatch({ path: 'amount', type: CommandType.Reset })}
          >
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
  expect(document.getElementById(input.getAttribute('aria-describedby') ?? '')).toBe(
    screen.getByRole('alert'),
  );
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
    <WtForm
      schema={{ version: '1', fields: { amount: { type: 'number', value: null } } }}
      onValidSubmit={submit}
    >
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
])(
  'keeps the patched rule "$rule" and authoring labels across Activity',
  async ({ rule, before, after, invalid }) => {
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
  },
);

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
                          validations: [
                            { rule: ValidationRuleName.Required, message: 'Required row detail' },
                          ],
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

describe('WtInputField', () => {
  it('commits null when a number input is cleared', () => {
    const onValueChange = vi.fn();
    const onRawDraftChange = vi.fn();

    render(
      <WtInputField
        id="qty"
        errorId="qty-error"
        type="number"
        required={false}
        hasError={false}
        error={undefined}
        value={5}
        onValueChange={onValueChange}
        rawDraft="5"
        onRawDraftChange={onRawDraftChange}
        onInteract={vi.fn()}
        rest={{}}
      />,
    );

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '' } });
    expect(onValueChange).toHaveBeenCalledWith(null);
    expect(onRawDraftChange).toHaveBeenCalledWith('', null);
  });

  it('uses exported wt design tokens in inline styles', () => {
    render(
      <WtInputField
        id="name"
        errorId="name-error"
        type="text"
        required={false}
        hasError={false}
        error={undefined}
        value="Ada"
        onValueChange={vi.fn()}
        rawDraft={null}
        onRawDraftChange={vi.fn()}
        onInteract={vi.fn()}
        rest={{}}
      />,
    );

    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.style.border).toContain('--wt-color-line');
    expect(input.style.border).toContain('ButtonBorder');
    expect(input.style.backgroundColor).toContain('--wt-color-surface');
    expect(input.style.backgroundColor).toContain('Field');
  });
});

describe('field blur tracking', () => {
  it('calls onInteract and onBlur for textarea', () => {
    const onInteract = vi.fn();
    const onBlur = vi.fn();

    render(
      <WtTextareaField
        id="notes"
        errorId="notes-error"
        required={false}
        hasError={false}
        error={undefined}
        value="text"
        onValueChange={vi.fn()}
        onInteract={onInteract}
        onBlur={onBlur}
      />,
    );

    fireEvent.blur(screen.getByRole('textbox'));
    expect(onInteract).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it('calls onInteract and onBlur for select', () => {
    const onInteract = vi.fn();
    const onBlur = vi.fn();

    render(
      <WtSelectField
        id="color"
        errorId="color-error"
        required={false}
        hasError={false}
        error={undefined}
        value="red"
        options={[
          { label: 'Red', value: 'red' },
          { label: 'Blue', value: 'blue' },
        ]}
        onValueChange={vi.fn()}
        onInteract={onInteract}
        onBlur={onBlur}
      />,
    );

    fireEvent.blur(screen.getByRole('combobox'));
    expect(onInteract).toHaveBeenCalledTimes(1);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });
});

describe('WtForm submit gating', () => {
  it('calls onValidSubmit when the form is valid', async () => {
    const onValidSubmit = vi.fn();
    const onInvalidSubmit = vi.fn();

    const { container } = render(
      <WtForm
        schema={{ name: { value: 'Ada' } }}
        onValidSubmit={onValidSubmit}
        onInvalidSubmit={onInvalidSubmit}
      >
        <WtField path="name" label="Name" />
        <button type="submit">Save</button>
      </WtForm>,
    );

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing form element');
    fireEvent.submit(form);
    await waitFor(() => expect(onValidSubmit).toHaveBeenCalledTimes(1));
    expect(onInvalidSubmit).not.toHaveBeenCalled();
  });

  it('calls onInvalidSubmit with an error summary when required fields are empty', async () => {
    const onValidSubmit = vi.fn();
    const onInvalidSubmit = vi.fn();

    const { container } = render(
      <WtForm
        schema={{
          name: {
            value: '',
            validations: [{ rule: 'required', message: 'Name is required' }],
          },
        }}
        onValidSubmit={onValidSubmit}
        onInvalidSubmit={onInvalidSubmit}
      >
        <WtField path="name" label="Name" />
        <button type="submit">Save</button>
      </WtForm>,
    );

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing form element');
    fireEvent.submit(form);
    await waitFor(() => expect(onInvalidSubmit).toHaveBeenCalledTimes(1));
    expect(onValidSubmit).not.toHaveBeenCalled();
    expect(onInvalidSubmit.mock.calls[0]?.[1].errorsByPath.name).toContain('Name is required');
  });

  it('ignores a second submit while onValidSubmit is pending', async () => {
    let finishSubmit: (() => void) | undefined;
    const onValidSubmit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishSubmit = resolve;
        }),
    );

    const { container } = render(
      <WtForm schema={{ name: { value: 'Ada' } }} onValidSubmit={onValidSubmit}>
        <WtField path="name" label="Name" />
        <button type="submit">Save</button>
      </WtForm>,
    );

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing form element');
    fireEvent.submit(form);
    fireEvent.submit(form);
    await waitFor(() => expect(onValidSubmit).toHaveBeenCalledTimes(1));
    finishSubmit?.();
  });
});

describe('useWtEngine validation state', () => {
  it('surfaces resolved async failures through useWtEngine validations', async () => {
    function Harness() {
      const api = useWtEngine({ name: { value: 'bad' } });
      useEffect(() => {
        const service = new AsyncValidationService(api.validation, { debounceMs: 1 });
        api.validation.setAsyncValidationSource(service);
        service.registerAsyncValidator('name', async () => ({
          path: 'name',
          valid: false,
          message: 'Taken',
        }));
        void service.validateAsync('name', 'bad').then(() => api.setValue('name', 'bad'));
      }, []);
      const messages = api.validations
        .filter((result) => !result.valid)
        .flatMap((result) => result.errors.map((error) => error.message))
        .join(',');
      return <div data-testid="errors">{messages}</div>;
    }

    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId('errors').textContent).toContain('Taken'));
  });
});

describe('WtNode', () => {
  it('renders nested object fields from the authoring schema', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            group: {
              type: 'object',
              fields: {
                name: { type: 'text', value: 'Ada', ui: { label: 'Name' } },
              },
            },
          },
        }}
        onValidSubmit={() => {}}
      >
        <WtNode path="group" />
      </WtForm>,
    );

    expect(screen.getByLabelText('Name')).toBeTruthy();
  });

  it('renders fields for a collection declared with schemaRef', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            lineItems: {
              type: 'collection',
              collection: { itemSchema: 'LineItem' },
            },
          },
        }}
        options={{
          schemaRegistry: {
            LineItem: {
              version: '1.0',
              fields: {
                amount: { type: 'number', value: 10, ui: { label: 'Amount' } },
              },
            },
          },
        }}
        onValidSubmit={() => {}}
      >
        <WtNode path="lineItems" />
      </WtForm>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    expect(screen.getByLabelText('Amount')).toBeTruthy();
  });

  it('uses provided labels for collection buttons', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            lineItems: {
              type: 'collection',
              collection: {
                itemSchema: {
                  version: '1.0',
                  fields: { amount: { type: 'number', value: 1 } },
                },
              },
            },
          },
        }}
        onValidSubmit={() => {}}
      >
        <WtNode path="lineItems" labels={{ add: 'Ekle', remove: 'Sil' }} />
      </WtForm>,
    );

    expect(screen.getByRole('button', { name: 'Ekle' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Ekle' }));
    expect(screen.getByRole('button', { name: 'Sil' })).toBeTruthy();
  });
});

describe('WtCollection transactional row identity and atomic clear', () => {
  it('exposes rows, resolveFieldPath, removeByKey, and executes clear() as one atomic transaction', () => {
    let emissions = 0;
    const holder: { history: EngineHistory | null } = { history: null };

    function CollectionHarness() {
      const wt = useWtEngine({
        items: { collection: { itemSchema: { name: { value: '' } } } },
      });

      useEffect(() => {
        const history = new EngineHistory(wt.engine);
        history.attach();
        holder.history = history;
        const unsub = wt.engine.subscribe(() => {
          emissions += 1;
        });
        return () => {
          unsub();
          history.detach();
        };
      }, [wt.engine]);

      return (
        <WtCollection engine={wt} path="items">
          {({ rows, indices, resolveFieldPath, append, removeByKey, clear }) => (
            <div>
              <button
                type="button"
                onClick={() => {
                  append({ name: 'Alpha' });
                  append({ name: 'Beta' });
                  append({ name: 'Gamma' });
                }}
              >
                seed
              </button>
              <button
                type="button"
                onClick={() => {
                  const first = rows[0];
                  if (first) removeByKey(first.key);
                }}
              >
                remove-first
              </button>
              <button type="button" onClick={clear}>
                clear-all
              </button>
              <button type="button" onClick={() => holder.history?.undo()}>
                undo
              </button>
              <span data-testid="summary">
                {rows
                  .map(
                    (row) =>
                      `${row.key}@${row.index}:${resolveFieldPath(row.key, 'name')}=${String(
                        wt.getValue(resolveFieldPath(row.key, 'name')),
                      )}`,
                  )
                  .join('|')}
              </span>
              <span data-testid="indices">{indices.join(',')}</span>
            </div>
          )}
        </WtCollection>
      );
    }

    render(<CollectionHarness />);

    fireEvent.click(screen.getByText('seed'));
    expect(screen.getByTestId('indices').textContent).toBe('0,1,2');
    const initialSummary = screen.getByTestId('summary').textContent ?? '';
    expect(initialSummary).toContain('items[0].name=Alpha');
    expect(initialSummary).toContain('items[1].name=Beta');
    expect(initialSummary).toContain('items[2].name=Gamma');

    // Removing index 0 via removeByKey preserves sparse indices 1 and 2
    fireEvent.click(screen.getByText('remove-first'));
    expect(screen.getByTestId('indices').textContent).toBe('1,2');
    const afterRemove = screen.getByTestId('summary').textContent ?? '';
    expect(afterRemove).not.toContain('Alpha');
    expect(afterRemove).toContain('items[1].name=Beta');
    expect(afterRemove).toContain('items[2].name=Gamma');

    // Atomic clear() emits exactly one ChangeSet and creates one history checkpoint
    const historyDepth = holder.history?.depth().undo ?? 0;
    const emissionsBeforeClear = emissions;
    const undoDepthBeforeClear = historyDepth;
    fireEvent.click(screen.getByText('clear-all'));
    expect(screen.getByTestId('indices').textContent).toBe('');
    expect(emissions).toBe(emissionsBeforeClear + 1);
    expect(holder.history?.depth().undo).toBe(undoDepthBeforeClear + 1);

    // Single undo restores both rows with exact keys and values
    fireEvent.click(screen.getByText('undo'));
    expect(screen.getByTestId('summary').textContent).toBe(afterRemove);
  });
});

describe('WtForm O(1) stable WtEngineContext isolation', () => {
  it('triggers zero extra renders in sibling WtField when an unrelated field changes', () => {
    let probeBRenders = 0;
    let fieldBCommits = 0;

    const ProbeA = memo(function ProbeA() {
      return <WtField path="a" label="Field A" />;
    });

    const ProbeB = memo(function ProbeB() {
      probeBRenders += 1;
      return (
        <Profiler
          id="field-b"
          onRender={() => {
            fieldBCommits += 1;
          }}
        >
          <WtField path="b" label="Field B" />
        </Profiler>
      );
    });

    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            a: { type: 'text', value: 'alpha', ui: { label: 'Field A' } },
            b: { type: 'text', value: 'beta', ui: { label: 'Field B' } },
          },
        }}
        onValidSubmit={() => {}}
      >
        <ProbeA />
        <ProbeB />
      </WtForm>,
    );

    expect(probeBRenders).toBe(1);
    expect(fieldBCommits).toBe(1);

    fireEvent.change(screen.getByLabelText('Field A'), { target: { value: 'alpha-updated' } });
    fireEvent.change(screen.getByLabelText('Field A'), { target: { value: 'alpha-again' } });

    expect((screen.getByLabelText('Field A') as HTMLInputElement).value).toBe('alpha-again');
    expect((screen.getByLabelText('Field B') as HTMLInputElement).value).toBe('beta');
    expect(probeBRenders).toBe(1);
    expect(fieldBCommits).toBe(1);
  });

  it('keeps WtNode visibility reactive through stable WtEngineContext', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            showSecret: { type: 'checkbox', value: false, ui: { label: 'Show Secret' } },
            secret: {
              type: 'text',
              value: 'hidden-value',
              ui: { label: 'Secret' },
              visibility: {
                rule: 'showSecret == true',
                onHide: HiddenValueBehavior.Preserve,
              },
            },
          },
        }}
        onValidSubmit={() => {}}
      >
        <WtNode path="showSecret" />
        <WtNode path="secret" />
      </WtForm>,
    );

    expect(screen.queryByLabelText('Secret')).toBeNull();
    fireEvent.click(screen.getByLabelText('Show Secret'));
    expect(screen.getByLabelText('Secret')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Show Secret'));
    expect(screen.queryByLabelText('Secret')).toBeNull();
  });

  it('evaluates custom domain functions passed via WtForm options on initial render and edits', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            wealth: { type: 'number', value: 1000, ui: { label: 'Wealth' } },
            due: { type: 'computed', rule: 'ZAKAT_DUE(wealth)', ui: { label: 'Due' } },
          },
        }}
        options={{
          functions: [
            {
              name: 'ZAKAT_DUE',
              arity: { kind: ArityKind.Exact, count: 1 },
              evaluate: ([val]) => Number(val) * 0.025,
            },
          ],
        }}
        onValidSubmit={() => {}}
      >
        <WtField path="wealth" />
        <WtField path="due" />
      </WtForm>,
    );

    expect(screen.getByText('25')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Wealth'), { target: { value: '2000' } });
    expect(screen.getByText('50')).toBeTruthy();
  });

  it('resolves localized labels, hints, errors, and option labels reactively via WtForm textResolver', () => {
    function LocalizedFormHarness() {
      const [locale, setLocale] = useState<'en' | 'ar'>('en');
      const textResolver = useMemo<WtTextResolver>(
        () => ({
          label(path, field) {
            if (locale === 'ar' && path === 'madhhab') return 'المذهب';
            if (locale === 'ar' && path === 'agreed') return 'موافق';
            return field.ui?.label;
          },
          hint(path, field) {
            if (locale === 'ar' && path === 'madhhab') return 'اختر المذهب';
            return field.ui?.hint;
          },
          error(messageOrCode) {
            if (locale === 'ar' && messageOrCode === 'err.required') return 'مطلوب';
            return messageOrCode;
          },
          option(value, fallback) {
            if (locale === 'ar' && value === 'hanafi') return 'حنفي';
            return fallback;
          },
        }),
        [locale],
      );

      return (
        <div>
          <button type="button" onClick={() => setLocale((l) => (l === 'en' ? 'ar' : 'en'))}>
            toggle-locale
          </button>
          <WtForm
            schema={{
              version: '1.0',
              fields: {
                madhhab: {
                  type: 'select',
                  value: '',
                  validations: [{ rule: 'required', message: 'err.required' }],
                  ui: {
                    label: 'School',
                    hint: 'Choose a school',
                    options: [
                      { label: 'Select...', value: '' },
                      { label: 'Hanafi', value: 'hanafi' },
                    ],
                  },
                },
                agreed: {
                  type: 'checkbox',
                  value: false,
                  ui: { label: 'Agreed', hint: 'Confirm terms' },
                },
              },
            }}
            textResolver={textResolver}
            onValidSubmit={() => {}}
          >
            <WtNode path="madhhab" />
            <WtField path="agreed" />
          </WtForm>
        </div>
      );
    }

    render(<LocalizedFormHarness />);

    expect(screen.getByLabelText(/School/)).toBeTruthy();
    expect(screen.getByText('Hanafi')).toBeTruthy();
    expect(screen.getByText('err.required')).toBeTruthy();
    expect(screen.getByLabelText('Agreed')).toBeTruthy();
    expect(screen.getByText('Confirm terms')).toBeTruthy();

    fireEvent.click(screen.getByText('toggle-locale'));

    expect(screen.getByLabelText(/المذهب/)).toBeTruthy();
    expect(screen.getByText('حنفي')).toBeTruthy();
    expect(screen.getByText('مطلوب')).toBeTruthy();
    expect(screen.getByLabelText('موافق')).toBeTruthy();

    // Selecting a valid value hides error and reveals the localized hint
    fireEvent.change(screen.getByLabelText(/المذهب/), { target: { value: 'hanafi' } });
    expect(screen.queryByText('مطلوب')).toBeNull();
    expect(screen.getByText('اختر المذهب')).toBeTruthy();
  });
});

describe('WtForm lazy getters and static-children subscription isolation', () => {
  it('does not call blackboard.snapshot() or evaluateVisibility() on ordinary field edits unless read', () => {
    let capturedEngine: ReturnType<typeof useWtEngine> | null = null;
    let fieldRenders = 0;

    const NameField = memo(function NameField() {
      fieldRenders += 1;
      return <WtField path="name" label="Name" />;
    });

    function DirectHarness() {
      const wt = useWtEngine({
        name: { value: 'Ada' },
        greeting: { rule: 'CONCAT("Hello ", name)' },
      });
      capturedEngine = wt;
      return <WtField engine={wt} path="name" label="Direct Name" />;
    }

    const origGetBlackboard = WtEngine.prototype.getBlackboard;
    const blackboardSnapshotSpy = vi.fn();
    const getBlackboardSpy = vi
      .spyOn(WtEngine.prototype, 'getBlackboard')
      .mockImplementation(function (this: WtEngine) {
        const bb = origGetBlackboard.call(this);
        const origSnapshot = bb.snapshot.bind(bb);
        return {
          ...bb,
          snapshot: () => {
            blackboardSnapshotSpy();
            return origSnapshot();
          },
        };
      });
    const visibilitySpy = vi.spyOn(WtEngine.prototype, 'evaluateVisibility');

    try {
      const { unmount } = render(<DirectHarness />);
      if (!capturedEngine) throw new Error('Expected captured engine');
      const hookEngine: ReturnType<typeof useWtEngine> = capturedEngine;

      // Neither initial render nor ordinary field edits call snapshot() or evaluateVisibility()
      fireEvent.change(screen.getByLabelText('Direct Name'), { target: { value: 'Grace' } });
      fireEvent.change(screen.getByLabelText('Direct Name'), { target: { value: 'Alan' } });

      expect(blackboardSnapshotSpy).not.toHaveBeenCalled();
      expect(visibilitySpy).not.toHaveBeenCalled();

      // Reading lazy getters computes once per version and caches subsequent reads
      const snap1 = hookEngine.snapshot;
      const snap2 = hookEngine.snapshot;
      expect(snap1).toBe(snap2);
      expect(snap1['greeting']).toEqual({ kind: 'value', value: 'Hello Alan' });
      expect(blackboardSnapshotSpy).toHaveBeenCalledTimes(1);

      const vis1 = hookEngine.visibility;
      const vis2 = hookEngine.visibility;
      expect(vis1).toBe(vis2);
      expect(vis1['name']).toBe(true);
      expect(visibilitySpy).toHaveBeenCalledTimes(1);

      unmount();

      // Verify static <WtForm> children also avoid snapshot() / evaluateVisibility() and keep NameField isolated
      let staticHostRenders = 0;
      const StaticChild = memo(function StaticChild() {
        staticHostRenders += 1;
        return <NameField />;
      });

      render(
        <WtForm schema={{ name: { value: 'Ada' } }} onValidSubmit={() => {}}>
          <StaticChild />
        </WtForm>,
      );

      expect(staticHostRenders).toBe(1);
      expect(fieldRenders).toBe(1);
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Linus' } });
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Linus');
      expect(staticHostRenders).toBe(1);
      expect(fieldRenders).toBe(1);
      expect(blackboardSnapshotSpy).toHaveBeenCalledTimes(1);
      expect(visibilitySpy).toHaveBeenCalledTimes(1);
    } finally {
      getBlackboardSpy.mockRestore();
      visibilitySpy.mockRestore();
    }
  });

  it('skips whole-store re-renders for static JSX children while render-prop children receive updates', async () => {
    let staticShellRenders = 0;
    let submittedName: unknown;
    let submittedChangeSetName: unknown;
    let submittedValidations:
      | ReadonlyArray<{ readonly path: string; readonly valid: boolean }>
      | undefined;
    let submittedApi: ReturnType<typeof useWtEngine> | null = null;

    function StaticShell() {
      staticShellRenders += 1;
      return (
        <div>
          <WtField path="name" label="Name" />
          <WtField path="upper" label="Upper" type="computed" />
          <button type="submit">Save</button>
        </div>
      );
    }

    const { container, unmount } = render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            name: {
              type: 'text',
              value: 'Ada',
              validations: [{ rule: 'required', message: 'Name is required' }],
              ui: { label: 'Name' },
            },
            upper: { type: 'computed', rule: 'UPPER(name)', ui: { label: 'Upper' } },
          },
        }}
        onValidSubmit={(api) => {
          submittedApi = api;
          submittedName = api.snapshot['name'];
          submittedChangeSetName = api.changeSet?.changes['name'];
          submittedValidations = api.validations;
        }}
      >
        <StaticShell />
      </WtForm>,
    );

    expect(staticShellRenders).toBe(1);
    fireEvent.change(screen.getByLabelText(/Name/), { target: { value: 'Grace' } });
    expect(screen.getByText('GRACE')).toBeTruthy();
    expect(staticShellRenders).toBe(1);

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing form element');
    fireEvent.submit(form);
    await waitFor(() => expect(submittedName).toEqual({ kind: 'value', value: 'Grace' }));
    expect(submittedChangeSetName).toBe('Grace');
    expect(submittedValidations).toEqual([expect.objectContaining({ path: 'name', valid: true })]);

    if (!submittedApi) throw new Error('Expected submitted API reference');
    const capturedApi: ReturnType<typeof useWtEngine> = submittedApi;
    capturedApi.compile({
      name: { value: 'Fresh', validations: [{ rule: 'required', message: 'Required' }] },
    });
    expect(capturedApi.changeSet).toBeNull();
    expect(capturedApi.validations).toEqual([
      expect.objectContaining({ path: 'name', valid: true }),
    ]);
    unmount();

    // Render-prop children continue subscribing to whole-store updates cleanly
    let renderPropInvocations = 0;
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            name: { type: 'text', value: 'Ada', ui: { label: 'Name' } },
            upper: { type: 'computed', rule: 'UPPER(name)', ui: { label: 'Upper' } },
          },
        }}
        onValidSubmit={() => {}}
      >
        {(api) => {
          renderPropInvocations += 1;
          return (
            <div>
              <WtField path="name" label="RP Name" />
              <span data-testid="rp-upper">{String(api.getValue('upper'))}</span>
            </div>
          );
        }}
      </WtForm>,
    );

    const initialInvocations = renderPropInvocations;
    expect(screen.getByTestId('rp-upper').textContent).toBe('ADA');
    fireEvent.change(screen.getByLabelText('RP Name'), { target: { value: 'hopper' } });
    expect(screen.getByTestId('rp-upper').textContent).toBe('HOPPER');
    expect(renderPropInvocations).toBeGreaterThan(initialInvocations);
  });

  it('routes submission to onInvalidSubmit when a visible field has a computation error', async () => {
    const onValidSubmit = vi.fn();
    const onInvalidSubmit = vi.fn();

    const { container } = render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            divisor: { type: 'number', value: 0, ui: { label: 'Divisor' } },
            ratio: { type: 'computed', rule: '10 / divisor', ui: { label: 'Ratio' } },
          },
        }}
        onValidSubmit={onValidSubmit}
        onInvalidSubmit={onInvalidSubmit}
      >
        <WtField path="divisor" />
        <WtField path="ratio" />
        <button type="submit">Submit</button>
      </WtForm>,
    );

    const form = container.querySelector('form');
    if (!form) throw new Error('Missing form element');
    fireEvent.submit(form);

    await waitFor(() => expect(onInvalidSubmit).toHaveBeenCalledTimes(1));
    expect(onValidSubmit).not.toHaveBeenCalled();
    const summary = onInvalidSubmit.mock.calls[0]?.[1];
    expect(summary?.valid).toBe(true);
    expect(summary?.ready).toBe(false);
    expect(summary?.evaluationErrors['ratio']?.code).toBe(ErrorCode.EvalDivisionByZero);
  });

  it('scopes generated field DOM IDs uniquely across multiple WtForm instances while honoring explicit id overrides', () => {
    const schema = {
      version: '1.0',
      fields: {
        email: { type: 'text' as const, value: 'a@example.com', ui: { label: 'Email' } },
        note: { type: 'text' as const, value: 'hello', ui: { label: 'Note' } },
      },
    };

    const { container } = render(
      <div>
        <WtForm schema={schema} onValidSubmit={() => {}}>
          <WtField path="email" />
          <WtField path="note" id="explicit-note-id" />
        </WtForm>
        <WtForm schema={schema} onValidSubmit={() => {}}>
          <WtField path="email" />
        </WtForm>
      </div>,
    );

    const inputs = Array.from(container.querySelectorAll('input'));
    expect(inputs).toHaveLength(3);
    const firstEmail = inputs[0];
    const explicitNote = inputs[1];
    const secondEmail = inputs[2];
    if (!firstEmail || !explicitNote || !secondEmail) {
      throw new Error('Expected three rendered inputs');
    }

    expect(firstEmail.id).toMatch(/wt-field-email$/);
    expect(secondEmail.id).toMatch(/wt-field-email$/);
    expect(firstEmail.id).not.toBe(secondEmail.id);
    expect(explicitNote.id).toBe('explicit-note-id');

    const labels = Array.from(container.querySelectorAll('label'));
    expect(labels[0]?.htmlFor).toBe(firstEmail.id);
    expect(labels[1]?.htmlFor).toBe('explicit-note-id');
    expect(labels[2]?.htmlFor).toBe(secondEmail.id);
  });

  it('keeps hook order and generated input.id stable across conditional visibility transitions', () => {
    const schema = {
      version: '1.0',
      fields: {
        subtotal: { type: 'number' as const, value: 500, ui: { label: 'Subtotal' } },
        discountRate: {
          type: 'number' as const,
          value: 0.1,
          visibility: {
            rule: 'subtotal > 1000',
            onHide: HiddenValueBehavior.Preserve,
          },
          ui: { label: 'Discount Rate' },
        },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        <WtField path="subtotal" />
        <WtField path="discountRate" />
      </WtForm>,
    );

    // Initially false
    expect(screen.queryByLabelText('Discount Rate')).toBeNull();

    // false -> true
    fireEvent.change(screen.getByLabelText('Subtotal'), { target: { value: '1500' } });
    const firstVisibleInput = screen.getByLabelText('Discount Rate') as HTMLInputElement;
    const stableId = firstVisibleInput.id;
    expect(stableId).toMatch(/wt-field-discountRate$/);

    // true -> false
    fireEvent.change(screen.getByLabelText('Subtotal'), { target: { value: '500' } });
    expect(screen.queryByLabelText('Discount Rate')).toBeNull();

    // false -> true again: hook order stays intact and id remains identical
    fireEvent.change(screen.getByLabelText('Subtotal'), { target: { value: '1500' } });
    const secondVisibleInput = screen.getByLabelText('Discount Rate') as HTMLInputElement;
    expect(secondVisibleInput.id).toBe(stableId);
  });

  it('keeps prior uiSchema and resolveUiField intact when compile() fails', () => {
    let capturedApi: ReturnType<typeof useWtEngine> | null = null;

    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            customerName: { type: 'text', value: 'Ada', ui: { label: 'Customer Name' } },
          },
        }}
        onValidSubmit={() => {}}
      >
        {(wt) => {
          capturedApi = wt;
          return null;
        }}
      </WtForm>,
    );

    if (!capturedApi) throw new Error('Expected captured API');
    const api: ReturnType<typeof useWtEngine> = capturedApi;
    const originalUiSchema = api.uiSchema;
    expect(originalUiSchema).toBeDefined();
    expect(api.resolveUiField('customerName')?.ui?.label).toBe('Customer Name');

    expect(() =>
      api.compile({
        version: '2.0',
        fields: {
          broken: { type: 'computed', rule: '1 +', ui: { label: 'Broken' } },
        },
      }),
    ).toThrow();

    expect(api.uiSchema).toBe(originalUiSchema);
    expect(api.resolveUiField('customerName')?.ui?.label).toBe('Customer Name');
    expect(api.resolveUiField('broken')).toBeUndefined();
  });

  it('deeply freezes cached uiSchema without freezing caller input and rejects prototype keys', () => {
    let capturedApi: ReturnType<typeof useWtEngine> | null = null;
    const options = [{ label: 'Standard', value: 'std' }];
    const callerSchema: AuthoringSchema = {
      version: '1.0',
      fields: {
        tier: {
          type: 'select',
          value: 'std',
          ui: { label: 'Tier', options },
        },
      },
    };

    render(
      <WtForm schema={callerSchema} onValidSubmit={() => {}}>
        {(wt) => {
          capturedApi = wt;
          return null;
        }}
      </WtForm>,
    );

    if (!capturedApi) throw new Error('Expected captured API');
    const api: ReturnType<typeof useWtEngine> = capturedApi;
    const tierUi = api.resolveUiField('tier');

    expect(Object.isFrozen(api.uiSchema)).toBe(true);
    expect(Object.isFrozen(api.uiSchema?.fields)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options)).toBe(true);
    expect(Object.isFrozen(tierUi?.ui?.options?.[0])).toBe(true);

    expect(Object.isFrozen(callerSchema)).toBe(false);
    expect(Object.isFrozen(options)).toBe(false);
    expect(Object.isFrozen(options[0])).toBe(false);

    expect(api.resolveUiField('toString')).toBeUndefined();
    expect(api.resolveUiField('__proto__')).toBeUndefined();
  });

  it('subscribes custom field renderers inside WtForm to reactive engine updates', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        other: { type: 'text', value: 'initial', ui: { label: 'Other' } },
        custom: { type: 'text', value: 'x', ui: { label: 'Custom', component: 'watcher' } },
      },
    };

    render(
      <WtForm
        schema={schema}
        onValidSubmit={() => {}}
        renderers={{
          watcher: ({ engine }) => (
            <div data-testid="watched-other">{String(engine.getValue('other') ?? '')}</div>
          ),
        }}
      >
        <WtField path="other" />
        <WtField path="custom" />
      </WtForm>,
    );

    expect(screen.getByTestId('watched-other').textContent).toBe('initial');
    fireEvent.change(screen.getByLabelText('Other'), { target: { value: 'updated' } });
    expect(screen.getByTestId('watched-other').textContent).toBe('updated');
  });

  it('notifies only dirty field paths through the shared field subscription hub', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    try {
      const schema: Record<string, { value?: number; rule?: string }> = {
        f0: { value: 1 },
        f1: { rule: 'f0 * 2' },
      };
      for (let i = 2; i < 40; i += 1) {
        schema[`f${i}`] = { value: i };
      }
      engine.compile(schema);

      const sliceSpy = vi.spyOn(validation, 'getFieldSlice');
      function FieldProbe({ path }: { path: string }) {
        const field = useWtField(engine, path, validation);
        return <span data-testid={path}>{String(field.value ?? '')}</span>;
      }

      render(
        <div>
          {Object.keys(schema).map((path) => (
            <FieldProbe key={path} path={path} />
          ))}
        </div>,
      );

      sliceSpy.mockClear();
      act(() => {
        engine.dispatch({
          type: CommandType.SetValue,
          path: 'f0',
          payload: 21,
          origin: CommandOrigin.User,
        });
      });

      const checkedPaths = new Set(sliceSpy.mock.calls.map(([path]) => path));
      expect(checkedPaths.has('f0')).toBe(true);
      expect(checkedPaths.has('f1')).toBe(true);
      expect(checkedPaths.size).toBe(2);
      expect(screen.getByTestId('f1').textContent).toBe('42');
    } finally {
      validation.destroy();
      engine.destroy();
    }
  });

  it('preserves boolean option values in <WtField type="select" />', () => {
    let capturedApi: ReturnType<typeof useWtEngine> | null = null;
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        expedited: {
          type: 'select',
          value: false,
          ui: {
            label: 'Expedited',
            options: [
              { label: 'No', value: false },
              { label: 'Yes', value: true },
            ],
          },
        },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => {
          capturedApi = wt;
          return <WtField path="expedited" />;
        }}
      </WtForm>,
    );

    if (!capturedApi) throw new Error('Expected captured API');
    const api: ReturnType<typeof useWtEngine> = capturedApi;
    const select = screen.getByLabelText('Expedited') as HTMLSelectElement;
    expect(select.value).toBe('false');
    fireEvent.change(select, { target: { value: 'true' } });
    expect(api.getValue('expedited')).toBe(true);
    expect(typeof api.getValue('expedited')).toBe('boolean');

    fireEvent.change(select, { target: { value: 'false' } });
    expect(api.getValue('expedited')).toBe(false);
    expect(typeof api.getValue('expedited')).toBe('boolean');
  });

  it('publishes store snapshot changes from WtCollection.clear()', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        items: {
          type: 'collection',
          collection: {
            itemSchema: {
              version: '1.0',
              fields: {
                label: { type: 'text', value: '' },
              },
            },
          },
        },
        count: { type: 'computed', rule: 'COUNT(items[*].label)' },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => (
          <div>
            <span data-testid="count">{String(wt.getValue('count') ?? 0)}</span>
            <WtCollection path="items">
              {({ append, clear, rows }) => (
                <div>
                  <span data-testid="rows">{rows.length}</span>
                  <button type="button" onClick={() => append({ label: 'A' })}>
                    Add
                  </button>
                  <button type="button" onClick={() => clear()}>
                    Clear
                  </button>
                </div>
              )}
            </WtCollection>
          </div>
        )}
      </WtForm>,
    );

    fireEvent.click(screen.getByText('Add'));
    fireEvent.click(screen.getByText('Add'));
    expect(screen.getByTestId('count').textContent).toBe('2');
    expect(screen.getByTestId('rows').textContent).toBe('2');

    fireEvent.click(screen.getByText('Clear'));
    expect(screen.getByTestId('count').textContent).toBe('0');
    expect(screen.getByTestId('rows').textContent).toBe('0');
  });

  it('updates render-prop wt.visibility and wt.snapshot even when child field hooks subscribe first', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        amount: { type: 'number', value: 100, ui: { label: 'Amount' } },
        bonus: {
          type: 'number',
          value: 0,
          visibility: { rule: 'amount > 500', onHide: HiddenValueBehavior.Preserve },
          ui: { label: 'Bonus' },
        },
      },
    };

    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => (
          <div>
            <WtField path="amount" />
            <span data-testid="bonus-visible">{String(wt.visibility['bonus'])}</span>
            <span data-testid="snap-amount">
              {String((wt.snapshot['amount'] as { value?: unknown } | undefined)?.value ?? '')}
            </span>
          </div>
        )}
      </WtForm>,
    );

    expect(screen.getByTestId('bonus-visible').textContent).toBe('false');
    expect(screen.getByTestId('snap-amount').textContent).toBe('100');

    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '1000' } });
    expect(screen.getByTestId('bonus-visible').textContent).toBe('true');
    expect(screen.getByTestId('snap-amount').textContent).toBe('1000');
  });
});
