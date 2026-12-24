import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  CommandOrigin,
  CommandType,
  HiddenValueBehavior,
  InvalidNumericDraftMessage,
  PrecisionMode,
  WtEngine,
  WtValidation,
  type AuthoringSchema,
  type WtPluginFactory,
} from '@welltaut/core';
import { createNumericTransfer } from '@welltaut/internal-focus';
import { Activity, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { WtEngineContext, WtField, WtForm, useWtFormContext } from '../src/ui';
import { WtInputField } from '../src/ui/wt-input-field';
import { useWtEngine, type UseWtEngineResult } from '../src/use-wt-engine';
import { useWtHistory } from '../src/use-wt-history';

afterEach(cleanup);

describe('numeric drafts', () => {
  it('forgets a blurred draft on path changes and after a reset with the same text', () => {
    const schema = { a: { value: 1 }, b: { value: 2 } };
    const draft = { text: '1e-', message: InvalidNumericDraftMessage };
    function Probe({ path }: { path: string }) {
      const wt = useWtEngine(schema);
      return (
        <>
          <WtField engine={wt} path={path} type="number" />
          <button onClick={() => wt.validation.setDraft('b', draft)}>Draft</button>
          <button onClick={() => wt.validation.setDraft('b', undefined)}>Reset</button>
        </>
      );
    }
    const view = render(<Probe path="a" />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: draft.text } });
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByText('Draft'));
    view.rerender(<Probe path="b" />);
    expect(input.getAttribute('aria-invalid')).toBe('false');
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByText('Reset'));
    fireEvent.click(screen.getByText('Draft'));
    expect(input.getAttribute('aria-invalid')).toBe('false');
  });

  it('reports rejected numeric text atomically and commits null for an empty edit', () => {
    const onValueChange = vi.fn();
    const onDraftChange = vi.fn();
    render(
      <WtInputField
        id="amount"
        errorId="amount-error"
        type="number"
        required={false}
        hasError={false}
        error={undefined}
        value={10}
        onValueChange={onValueChange}
        rawDraft={null}
        onRawDraftChange={vi.fn()}
        onDraftChange={onDraftChange}
        onInteract={vi.fn()}
        rest={{}}
      />,
    );
    const input = screen.getByRole('textbox');
    for (const text of ['1e309', '1e-']) {
      fireEvent.input(input, { target: { value: text } });
      expect(onDraftChange).toHaveBeenLastCalledWith({ text, message: InvalidNumericDraftMessage });
    }
    expect(onValueChange).not.toHaveBeenCalled();
    fireEvent.input(input, { target: { value: '   ' } });
    expect(onValueChange).toHaveBeenCalledWith(null);
    expect(onDraftChange).toHaveBeenLastCalledWith(undefined);
  });

  it.each(['import', 'scoped reset'] as const)(
    'drops focused formatting after a %s while the editor is hidden in Activity',
    (operation) => {
      const schema: AuthoringSchema = {
        version: '1',
        fields: { amount: { type: 'number', precision: PrecisionMode.Decimal, value: '10' } },
      };
      function Harness({ hidden }: { hidden: boolean }) {
        return (
          <WtForm schema={schema} onValidSubmit={vi.fn()}>
            {(api) => (
              <>
                <Activity mode={hidden ? 'hidden' : 'visible'}>
                  <WtField path="amount" label="Amount" />
                </Activity>
                <button
                  type="button"
                  onClick={() => {
                    if (operation === 'import') api.engine.importState(api.engine.exportState());
                    else api.engine.dispatch({ type: CommandType.Reset, path: 'amount' });
                  }}
                >
                  Reset
                </button>
              </>
            )}
          </WtForm>
        );
      }

      const view = render(<Harness hidden={false} />);
      const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
      fireEvent.change(input, { target: { value: '10.00' } });
      expect(input.value).toBe('10.00');
      view.rerender(<Harness hidden />);
      fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
      view.rerender(<Harness hidden={false} />);
      expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' }).value).toBe('10');
    },
  );

  it('resets valid numeric formatting under a manually supplied validation provider', () => {
    const engine = new WtEngine();
    const validation = new WtValidation(engine);
    engine.compile({ amount: { value: '10', precision: PrecisionMode.Decimal } });
    const view = render(
      <WtEngineContext.Provider value={{ engine, validation, resolveUiField: () => undefined }}>
        <WtField path="amount" label="Amount" />
      </WtEngineContext.Provider>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.change(input, { target: { value: '10.00' } });
    expect(input.value).toBe('10.00');
    act(() => engine.importState(engine.exportState()));
    expect(input.value).toBe('10');
    view.unmount();
    engine.destroy();
  });

  it('tracks focused formatting on a mounted collection field after removal and undo', () => {
    const schema = {
      items: { collection: { itemSchema: { amount: { value: 10 } } } },
      other: { value: 0 },
    };
    const path = 'items[0].amount';
    function Harness() {
      const api = useWtEngine(schema);
      const history = useWtHistory(api.engine);
      return (
        <>
          <WtField engine={api} path={path} type="number" label="Amount" />
          <button type="button" onClick={() => api.engine.appendItem('items')}>
            Add row
          </button>
          <button type="button" onClick={() => api.engine.removeItem('items', 0)}>
            Remove row
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="button" onClick={() => api.setValue('other', 1)}>
            Edit other
          </button>
          <button type="button" onClick={() => api.setValue(path, 10)}>
            Write amount
          </button>
        </>
      );
    }

    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Add row' }));
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.click(screen.getByRole('button', { name: 'Remove row' }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(input.value).toBe('10');

    fireEvent.change(input, { target: { value: '10.00' } });
    expect(input.value).toBe('10.00');
    fireEvent.click(screen.getByRole('button', { name: 'Edit other' }));
    expect(input.value).toBe('10.00');
    fireEvent.click(screen.getByRole('button', { name: 'Write amount' }));
    expect(input.value).toBe('10');
  });

  it('displays the committed value when a plugin clamps a numeric edit', () => {
    const clamp: WtPluginFactory = () => ({
      name: 'clamp',
      init: () => {},
      onDestroy: () => {},
      deriveCommands: (command) => {
        if (
          command.type !== CommandType.SetValue ||
          command.path !== 'amount' ||
          typeof command.payload !== 'number' ||
          command.payload <= 10
        )
          return [];
        return [
          {
            type: CommandType.SetValue,
            path: 'amount',
            payload: 10,
            origin: CommandOrigin.System,
          },
        ];
      },
    });
    render(
      <WtForm
        schema={{ version: '1', fields: { amount: { type: 'number', value: 10 } } }}
        options={{ plugins: [clamp] }}
        onValidSubmit={vi.fn()}
      >
        <WtField path="amount" label="Amount" />
      </WtForm>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.change(input, { target: { value: '20.00' } });
    expect(input.value).toBe('10');
  });

  it('trims normalized numeric text and keeps whitespace-prefixed incomplete edits quiet until blur', () => {
    render(
      <WtForm
        schema={{ version: '1', fields: { amount: { type: 'number', value: 10 } } }}
        textResolver={{ numericInput: (text) => text }}
        onValidSubmit={vi.fn()}
      >
        <WtField path="amount" label="Amount" />
      </WtForm>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
    fireEvent.change(input, { target: { value: ' 42 ' } });
    expect(input.value).toBe(' 42 ');
    fireEvent.blur(input);
    expect(input.value).toBe('42');
    fireEvent.change(input, { target: { value: ' -' } });
    expect(input.value).toBe(' -');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(input);
    expect(screen.getByRole('alert').textContent).toBe(InvalidNumericDraftMessage);
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(input.value).toBe('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('clears numeric rawDraft on external undo/reset and resets state on path or visibility changes', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        show: { type: 'checkbox', value: true },
        first: {
          type: 'number',
          value: 42,
          ui: { label: 'First' },
          visibility: { rule: 'show == true', onHide: HiddenValueBehavior.Preserve },
        },
        second: {
          type: 'number',
          value: 7,
          ui: { label: 'Second' },
        },
      },
    };

    const api: { current: UseWtEngineResult | null } = { current: null };
    function Harness() {
      const [path, setPath] = useState<'first' | 'second'>('first');
      const wt = useWtEngine(schema);
      api.current = wt;
      return (
        <div>
          <WtField engine={wt} path={path} />
          <button type="button" onClick={() => setPath('second')}>
            Switch
          </button>
        </div>
      );
    }

    render(<Harness />);
    const input = screen.getByLabelText('First') as HTMLInputElement;
    expect(input.value).toBe('42');

    const setRawNumericDraft = (el: HTMLInputElement, raw: string) => fireEvent.input(el, { target: { value: raw } });

    // Type non-finite draft (stored locally, engine still holds 42)
    setRawNumericDraft(input, '1e309');
    expect(api.current?.getValue('first')).toBe(42);

    // External engine value change clears stale draft
    act(() => {
      api.current?.setValue('first', 99);
    });
    expect(input.value).toBe('99');

    // Visibility toggle clears draft
    setRawNumericDraft(input, '1e309');
    act(() => {
      api.current?.setValue('show', false);
    });
    expect(screen.queryByLabelText('First')).toBeNull();
    act(() => {
      api.current?.setValue('show', true);
    });
    expect((screen.getByLabelText('First') as HTMLInputElement).value).toBe('99');

    // Path switch resets displayed value cleanly
    fireEvent.click(screen.getByRole('button', { name: 'Switch' }));
    expect((screen.getByLabelText('Second') as HTMLInputElement).value).toBe('7');
  });

  it('does not hide programmatic incomplete-looking drafts on non-numeric text fields', () => {
    const apiRef: { current?: UseWtEngineResult } = {};
    function Capture() {
      const form = useWtFormContext();
      if (form) apiRef.current = form.engine;
      return null;
    }

    render(
      <WtForm schema={{ code: { value: 'ABC' } }} onValidSubmit={() => {}}>
        <Capture />
        <WtField path="code" type="text" label="Code" />
      </WtForm>,
    );

    const api = apiRef.current;
    if (!api) throw new Error('Expected form engine');

    act(() => {
      api.validation.setDraft('code', { text: '-', message: 'Code cannot be a dash' });
    });

    const input = screen.getByLabelText('Code') as HTMLInputElement;
    expect(input.value).toBe('-');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Code cannot be a dash');
  });
});

it('retains a nonempty localized edit that normalizes to empty until explicitly cleared', async () => {
  const valid = vi.fn(),
    invalid = vi.fn();
  let api: UseWtEngineResult | undefined;
  render(
    <WtForm
      schema={{
        version: '1',
        fields: { amount: { type: 'number', precision: PrecisionMode.Decimal, value: '1234.5' } },
      }}
      textResolver={{ numericInput: (raw) => raw.replaceAll('.', '').replace(',', '.') }}
      onValidSubmit={valid}
      onInvalidSubmit={invalid}
    >
      {(wt) => {
        api = wt;
        return (
          <>
            <WtField path="amount" label="Amount" />
            <button type="submit">Submit</button>
          </>
        );
      }}
    </WtForm>,
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Amount' });
  fireEvent.change(input, { target: { value: '.' } });
  fireEvent.blur(input);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(invalid).toHaveBeenCalledOnce());
  expect(input.value).toBe('.');
  expect(api?.getValue('amount')).toBe('1234.5');
  expect(valid).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '' } });
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(valid).toHaveBeenCalledOnce());
  expect(api?.getValue('amount')).toBeNull();
});

it('preserves localized fractions across blur, canonical reload and submission', async () => {
  let api: UseWtEngineResult | undefined;
  const valid = vi.fn();
  render(
    <WtForm
      schema={{ version: '1', fields: { amount: { type: 'number', precision: PrecisionMode.Decimal, value: '1' } } }}
      textResolver={{ numericInput: (raw) => raw.replaceAll('.', '').replace(',', '.') }}
      onValidSubmit={valid}
    >
      {(wt) => {
        api = wt;
        return (
          <>
            <WtField path="amount" />
            <button type="submit">Submit</button>
          </>
        );
      }}
    </WtForm>,
  );
  const input = screen.getByRole<HTMLInputElement>('textbox');
  const enter = (...edits: string[]) => {
    for (const value of edits) fireEvent.change(input, { target: { value } });
  };
  enter('', '1', '1.', '1.2', '1.23', '1.234');
  expect(api?.getValue('amount')).toBe('1234');
  enter('', '1.234');
  expect(api?.getValue('amount')).toBe('1234');
  act(() => {
    api?.setValue('amount', '0.5');
  });
  enter('.5', '.');
  expect(api?.getValue('amount')).toBe('0.5');
  enter('.2');
  expect(api?.getValue('amount')).toBe('0.2');
  act(() => {
    api?.setValue('amount', '1.2');
  });
  enter('1.2e', '1.2e-', '1.2e1');
  expect(api?.getValue('amount')).toBe('12');
  enter('', '1.234');
  expect(api?.getValue('amount')).toBe('1234');
  fireEvent.change(input, { target: { value: '1.234,5' } });
  fireEvent.blur(input);
  expect(input.value).toBe('1.234,5');
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: input.value + '6' } });
  fireEvent.blur(input);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(valid).toHaveBeenCalledOnce());
  expect(api?.getValue('amount')).toBe('1234.56');
  act(() => {
    api?.setValue('amount', '1234.5');
  });
  expect(input.value).toBe('1234.5');
  fireEvent.change(input, { target: { value: input.value + '0' } });
  fireEvent.change(input, { target: { value: input.value + '6' } });
  expect(api?.getValue('amount')).toBe('1234.506');
  fireEvent.change(input, { target: { value: '2.345,6' } });
  expect(api?.getValue('amount')).toBe('2345.6');
});

it.each([
  { initial: '1.2', start: 0, action: 'paste', raw: '1.234', expected: '1234' },
  { initial: '10.4', start: 0, action: 'paste', raw: '1.234', expected: '1234' },
  { initial: '1.2', start: 2, action: 'paste', raw: '1.234', expected: '1.234' },
  { initial: '1.2', start: 0, action: 'drop', raw: '1.234', expected: '1234' },
  { initial: '1.2', start: 0, action: 'drop', raw: '1.234', expected: '123', maxLength: 4 },
  { initial: '1.2', start: 2, action: 'drop', raw: '1.234', expected: '1.234' },
  { initial: '1.2', start: 0, action: 'change', raw: '1.23', expected: '1.23' },
  { initial: '1.2', start: 0, action: 'cancel paste', raw: '1.234', expected: '1.234' },
  { initial: '1.2', start: 0, action: 'expire paste', raw: '1.234', expected: '1.234' },
  { initial: '1.2', start: 0, action: 'blur after paste', raw: '1.234', expected: '1.234' },
])(
  'handles $action over $initial with selection starting at $start',
  async ({ initial, start, action, raw, expected, maxLength }) => {
    let api: UseWtEngineResult | undefined;
    render(
      <WtForm
        schema={{
          version: '1',
          fields: { amount: { type: 'number', precision: PrecisionMode.Decimal, value: initial } },
        }}
        textResolver={{ numericInput: (raw) => raw.replaceAll('.', '').replace(',', '.') }}
        onValidSubmit={() => {}}
      >
        {(wt) => {
          api = wt;
          return (
            <WtField
              path="amount"
              maxLength={maxLength}
              onPaste={(event) => {
                if (action === 'cancel paste') event.preventDefault();
              }}
            />
          );
        }}
      </WtForm>,
    );
    const input = screen.getByRole<HTMLInputElement>('textbox');
    input.focus();
    input.setSelectionRange(start, input.value.length);
    if (action === 'change') fireEvent.change(input, { target: { value: raw } });
    else {
      const dataTransfer = { getData: () => raw.slice(start) };
      if (action === 'drop') fireEvent.drop(input, { dataTransfer });
      else fireEvent.paste(input, { clipboardData: dataTransfer });
      if (action === 'blur after paste') fireEvent.blur(input);
      if (action === 'expire paste') await new Promise<void>((resolve) => setTimeout(resolve, 0));
      fireEvent.input(input, {
        target: { value: action === 'drop' && start === 0 ? (initial + raw).slice(0, maxLength) : raw },
        inputType: action === 'drop' ? 'insertFromDrop' : 'insertFromPaste',
        data: null,
      });
    }
    fireEvent.blur(input);
    expect(api?.getValue('amount')).toBe(expected);
  },
);

it('cancels transfer expiration on consumption and clearing', () => {
  vi.useFakeTimers();
  try {
    const input = document.createElement('input');
    const event = { clipboardData: { getData: () => '1.234' } } as unknown as ClipboardEvent;
    const transfer = createNumericTransfer();
    transfer.capture(event, input);
    transfer.capture(event, input);
    expect(vi.getTimerCount()).toBe(1);
    transfer.read('1.234', new InputEvent('input', { inputType: 'insertFromPaste' }));
    expect(vi.getTimerCount()).toBe(0);
    transfer.capture(event, input);
    transfer.clear();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

it('preserves the receiver of a numericInput method', () => {
  class Resolver {
    separator = ',';
    numericInput(text: string) {
      return text.replace(this.separator, '.');
    }
  }
  let api: UseWtEngineResult | undefined;
  render(
    <WtForm
      schema={{ version: '1', fields: { amount: { type: 'number', precision: PrecisionMode.Decimal, value: '1' } } }}
      textResolver={new Resolver()}
      onValidSubmit={() => {}}
    >
      {(wt) => {
        api = wt;
        return <WtField path="amount" />;
      }}
    </WtForm>,
  );
  const input = screen.getByRole<HTMLInputElement>('textbox');
  fireEvent.input(input, { target: { value: '1,25' } });
  expect(api?.getValue('amount')).toBe('1.25');
});
