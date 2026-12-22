// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AsyncValidationService } from '@welltaut/core';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { WtField, WtForm, WtNode } from '../src/ui';
import { WtInputField } from '../src/ui/wt-input-field';
import { WtSelectField } from '../src/ui/wt-select-field';
import { WtTextareaField } from '../src/ui/wt-textarea-field';
import { useWtEngine } from '../src/use-wt-engine';

afterEach(cleanup);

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
      <WtForm schema={{ name: { value: 'Ada' } }} onValidSubmit={onValidSubmit} onInvalidSubmit={onInvalidSubmit}>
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

  it('keeps row-distinguishing aria-label on nested default collection remove buttons', () => {
    render(
      <WtForm
        schema={{
          version: '1.0',
          fields: {
            groups: {
              type: 'collection',
              collection: {
                itemSchema: {
                  version: '1.0',
                  fields: {
                    items: {
                      type: 'collection',
                      collection: {
                        itemSchema: {
                          version: '1.0',
                          fields: { amount: { type: 'number', value: 1 } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }}
        onValidSubmit={() => {}}
      >
        <WtNode path="groups" />
      </WtForm>,
    );

    const addButtons = screen.getAllByRole('button', { name: 'Add' });
    fireEvent.click(addButtons[0] as HTMLElement);
    const nestedAdd = screen.getAllByRole('button', { name: 'Add' })[1] as HTMLElement;
    fireEvent.click(nestedAdd);
    expect(screen.getByRole('button', { name: 'Remove groups[0].items 1' })).toBeTruthy();
  });
});
