import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CommandType, ValidationRuleName, type AuthoringSchema, type WtValidation } from '@welltaut/core';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// @vitest-environment jsdom
import { WtField, WtForm } from '../src/ui';
import { useWtEngine, type UseWtEngineResult } from '../src/use-wt-engine';
import { useWtHistory } from '../src/use-wt-history';

afterEach(cleanup);

describe('field rendering', () => {
  it('keeps the required mark out of the accessible name and exposes field spacing through CSS variables', () => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: {
        budget: {
          type: 'number',
          value: 10,
          validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
        },
        reason: { type: 'textarea', value: '' },
        confirm: { type: 'checkbox', value: false },
      },
    };
    render(
      <WtForm schema={schema} onValidSubmit={vi.fn()}>
        <WtField path="budget" label="Target budget ($)" />
        <WtField path="reason" label="Reason" style={{ padding: 2, borderRadius: 3 }} />
        <WtField path="confirm" label="Confirm" />
      </WtForm>,
    );
    const budget = screen.getByRole('textbox', { name: 'Target budget ($)' });
    expect(budget.hasAttribute('required')).toBe(true);
    expect(budget.closest('div')?.style.gap).toBe('var(--wt-field-gap, 4px)');
    expect(budget.closest('div')?.style.marginBottom).toBe('var(--wt-field-margin-bottom, 12px)');
    expect(budget.style.padding).toBe('var(--wt-input-padding, 8px 10px)');
    expect(budget.style.borderRadius).toBe('var(--wt-input-radius, 6px)');
    const reason = screen.getByRole('textbox', { name: 'Reason' });
    expect(reason.style.padding).toBe('2px');
    expect(reason.style.borderRadius).toBe('3px');
    expect(screen.getByRole('checkbox').closest('label')?.style.gap).toBe('var(--wt-checkbox-gap, 8px)');
  });

  it('keeps touch-only errors visible after changing and blurring a nonnumeric field', () => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: {
        email: {
          type: 'email',
          value: 'first@example.com',
          validations: [{ rule: ValidationRuleName.Email, message: 'Invalid email' }],
        },
      },
    };
    render(
      <WtForm schema={schema} onValidSubmit={vi.fn()}>
        <WtField path="email" label="Email" showErrorsOnTouchOnly />
      </WtForm>,
    );
    const field = screen.getByLabelText('Email');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(field, { target: { value: 'invalid' } });
    expect(screen.getByRole('alert').textContent).toBe('Invalid email');
    fireEvent.blur(field);
    fireEvent.change(field, { target: { value: 'still-invalid' } });
    expect(screen.getByRole('alert').textContent).toBe('Invalid email');
  });

  it('gates programmatic drafts behind showErrorsOnTouchOnly until interaction', () => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: { amount: { type: 'number', value: 10 } },
    };
    const captured: { validation: WtValidation | null } = { validation: null };
    render(
      <WtForm schema={schema} onValidSubmit={vi.fn()}>
        {(wt) => {
          captured.validation = wt.validation;
          return <WtField path="amount" label="Amount" showErrorsOnTouchOnly />;
        }}
      </WtForm>,
    );
    const input = screen.getByLabelText('Amount') as HTMLInputElement;
    act(() => {
      captured.validation?.setDraft('amount', { text: 'abc', message: 'Bad number' });
    });
    expect(input.value).toBe('abc');
    expect(input.getAttribute('aria-invalid')).toBe('false');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(input);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Bad number');
  });

  it('updates the required attribute when a valid field gains or loses a runtime rule', () => {
    const schema: AuthoringSchema = {
      version: '1',
      fields: { code: { type: 'text', value: 'present' } },
    };
    function Harness() {
      const api = useWtEngine(schema);
      const history = useWtHistory(api.engine);
      return (
        <>
          <WtField engine={api} path="code" />
          <button
            type="button"
            onClick={() =>
              api.dispatch({
                type: CommandType.PatchMetadata,
                path: 'code',
                payload: {
                  validations: [{ rule: ValidationRuleName.Required, message: 'Required' }],
                },
              })
            }
          >
            Require
          </button>
          <button type="button" onClick={history.undo}>
            Undo
          </button>
          <button type="button" onClick={history.redo}>
            Redo
          </button>
        </>
      );
    }
    render(<Harness />);
    const input = screen.getByRole('textbox');
    expect(input.hasAttribute('required')).toBe(false);
    fireEvent.click(screen.getByText('Require'));
    expect(input.getAttribute('aria-required')).toBe('true');
    expect(input.hasAttribute('required')).toBe(true);
    fireEvent.click(screen.getByText('Undo'));
    expect(input.hasAttribute('required')).toBe(false);
    fireEvent.click(screen.getByText('Redo'));
    expect(input.hasAttribute('required')).toBe(true);
  });

  it('renders radio fields, distinguishes colliding select/radio options, renders rule fields as output, and forwards rest/placeholder', () => {
    const schema: AuthoringSchema = {
      version: '1.0',
      fields: {
        choice: {
          type: 'radio',
          value: 1,
          ui: {
            label: 'Choice',
            options: [
              { label: 'String One', value: '1' },
              { label: 'Number One', value: 1 },
            ],
          },
        },
        flag: {
          type: 'select',
          value: true,
          ui: {
            label: 'Flag',
            options: [
              { label: 'Bool True', value: true },
              { label: 'String True', value: 'true' },
            ],
          },
        },
        notes: {
          type: 'textarea',
          value: '',
          ui: { label: 'Notes', placeholder: 'Write here' },
        },
        derived: {
          type: 'number',
          rule: '10 + 5',
          ui: { label: 'Derived' },
        },
      },
    };

    const wtRef: { current: UseWtEngineResult | null } = { current: null };
    render(
      <WtForm schema={schema} onValidSubmit={() => {}}>
        {(wt) => {
          wtRef.current = wt;
          return (
            <div>
              <WtField path="choice" data-testid="radio-group" />
              <WtField path="flag" data-testid="flag-select" />
              <WtField path="notes" data-testid="notes-area" />
              <WtField path="derived" data-testid="derived-out" />
            </div>
          );
        }}
      </WtForm>,
    );

    expect(screen.getByTestId('radio-group').dataset.wtPath).toBe('choice');
    expect(screen.getByTestId('flag-select').dataset.wtPath).toBe('flag');
    expect(screen.getByTestId('notes-area').dataset.wtPath).toBe('notes');
    expect(screen.getByTestId('derived-out').dataset.wtPath).toBe('derived');

    const radios = screen.getAllByRole('radio') as HTMLInputElement[];
    expect(radios).toHaveLength(2);
    expect(radios[1]?.checked).toBe(true);
    fireEvent.click(radios[0] as HTMLInputElement);
    expect(wtRef.current?.getValue('choice')).toBe('1');
    fireEvent.click(radios[1] as HTMLInputElement);
    expect(wtRef.current?.getValue('choice')).toBe(1);

    const select = screen.getByTestId('flag-select') as HTMLSelectElement;
    const stringOption = Array.from(select.options).find((opt) => opt.text === 'String True');
    expect(stringOption).toBeDefined();
    fireEvent.change(select, { target: { value: stringOption?.value ?? '' } });
    expect(wtRef.current?.getValue('flag')).toBe('true');

    const textarea = screen.getByTestId('notes-area') as HTMLTextAreaElement;
    expect(textarea.placeholder).toBe('Write here');

    const derived = screen.getByTestId('derived-out');
    expect(derived.tagName).toBe('OUTPUT');
    expect(derived.textContent).toBe('15');
  });
});
