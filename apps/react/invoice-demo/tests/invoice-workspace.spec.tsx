import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { WtValidation } from '@welltaut/core';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { GITHUB_URL } from '../../../shared/site-meta';
import { App } from '../src/App';
import { InvoiceWorkspace } from '../src/InvoiceWorkspace';

afterEach(cleanup);

describe('InvoiceWorkspace integration', () => {
  it('links to the static guides, demo, playground, and source repository', async () => {
    render(
      <MemoryRouter initialEntries={['/demo']}>
        <App />
      </MemoryRouter>,
    );
    expect(await screen.findByText('Line Items (10)')).toBeTruthy();
    const githubLink = screen.getByRole('link', { name: 'View WellTaut on GitHub' });
    expect(githubLink.getAttribute('href')).toBe(GITHUB_URL);
    expect(githubLink.getAttribute('target')).toBe('_blank');
    expect(githubLink.getAttribute('rel')).toBe('noopener noreferrer');
    expect(githubLink.querySelector('svg')).toBeTruthy();
    const nav = screen.getByRole('navigation', { name: 'Primary navigation' });
    expect(within(nav).getByRole('link', { name: 'Home' }).getAttribute('href')).toBe('/');
    expect(within(nav).getByRole('link', { name: 'Demo' }).getAttribute('href')).toBe('/demo');
    expect(within(nav).getByRole('link', { name: 'Docs' }).getAttribute('href')).toBe('/docs');
  });

  it('seeds sample line items, adds and clears items, and updates decimal totals', () => {
    render(<InvoiceWorkspace />);

    expect(screen.getByText('Line Items (10)')).toBeTruthy();
    expect(screen.getByText('$39,020.40')).toBeTruthy();
    expect(screen.getByText(/Discount \(0%\)/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '+ Add' }));
    expect(screen.getByText('Line Items (11)')).toBeTruthy();
    expect(screen.getByText('$39,128.40')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(screen.getByText('Line Items (0)')).toBeTruthy();
    expect(screen.queryByText(/Discount \(/)).toBeNull();
  });

  it('keeps cents beyond the safe integer range through editing and finalization', async () => {
    const { container } = render(<InvoiceWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add' }));
    const price = container.querySelector<HTMLInputElement>('input[data-wt-input-path$=".unitPrice"]');
    if (!price) throw new Error('Missing unit price input');
    fireEvent.change(price, { target: { value: '9007199254740993.005' } });
    fireEvent.blur(price);
    expect(price.value).toBe('9007199254740993.005');
    expect(screen.getAllByText('$9,007,199,254,740,993.01').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));
    expect(await screen.findByText('Invoice finalized.')).toBeTruthy();
    expect(screen.getAllByText('$9,007,199,254,740,993.01').length).toBeGreaterThan(0);
  });

  it('blocks invalid finalize submission and clears the banner once fixed', async () => {
    render(<InvoiceWorkspace />);

    const customerNameInput = screen.getByLabelText(/Customer Name/i);
    fireEvent.change(customerNameInput, { target: { value: '   ' } });
    expect(screen.getByText('$39,020.40')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));

    await waitFor(() => {
      expect(screen.getAllByText('Customer name must be non-empty text').length).toBeGreaterThan(1);
    });
    expect(screen.queryByText('Invoice finalized.')).toBeNull();

    fireEvent.change(customerNameInput, { target: { value: 'Ada Lovelace' } });
    await waitFor(() => {
      expect(screen.queryByText('Customer name must be non-empty text')).toBeNull();
    });
  });

  it('blocks submission and hides amounts while a numeric draft is invalid', async () => {
    const { container } = render(<InvoiceWorkspace />);
    const quantity = container.querySelector<HTMLInputElement>(
      'tbody tr:first-child input[data-wt-input-path$=".quantity"]',
    );
    if (!quantity?.form) throw new Error('Missing quantity input or invoice form');
    const form = quantity.form;
    fireEvent.input(quantity, { target: { value: '1e' } });
    expect(screen.queryByText('$39,020.40')).toBeNull();
    fireEvent.submit(form);
    await waitFor(() => expect(document.activeElement).toBe(quantity));
    expect(screen.queryByText('Invoice finalized.')).toBeNull();

    fireEvent.change(quantity, { target: { value: '41' } });
    fireEvent.submit(form);
    await waitFor(() => expect(screen.getByText('Invoice finalized.', { exact: true })).toBeTruthy());
  });

  it('finalizes a valid invoice, records history, and resets in one batch', async () => {
    render(<InvoiceWorkspace />);

    fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));

    await waitFor(() => {
      expect(screen.getByText('Invoice finalized.')).toBeTruthy();
    });
    expect(screen.getByText('Finalized Invoices')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '+ New Invoice' }));
    await waitFor(() => {
      expect(screen.getByText('Line Items (10)')).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: 'Finalize Invoice' })).toBeTruthy();
  });

  it('transitions Undo and Redo button states across edits', () => {
    render(<InvoiceWorkspace />);

    const undoButton = screen.getByRole('button', { name: 'Undo' }) as HTMLButtonElement;
    const redoButton = screen.getByRole('button', { name: 'Redo' }) as HTMLButtonElement;
    expect(undoButton.disabled).toBe(true);
    expect(redoButton.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '+ Add' }));
    expect(screen.getByText('Line Items (11)')).toBeTruthy();
    expect(undoButton.disabled).toBe(false);
    expect(redoButton.disabled).toBe(true);

    fireEvent.click(undoButton);
    expect(screen.getByText('Line Items (10)')).toBeTruthy();
    expect(undoButton.disabled).toBe(true);
    expect(redoButton.disabled).toBe(false);

    fireEvent.click(redoButton);
    expect(screen.getByText('Line Items (11)')).toBeTruthy();
    expect(undoButton.disabled).toBe(false);
    expect(redoButton.disabled).toBe(true);
  });

  it('blocks finalization on a numeric overflow in a committed calculation', async () => {
    const { container } = render(<InvoiceWorkspace />);
    const quantity = container.querySelector<HTMLInputElement>(
      'tbody tr:first-child input[data-wt-input-path$=".quantity"]',
    );
    if (!quantity) throw new Error('Missing quantity input');
    fireEvent.change(quantity, { target: { value: '9007199254740992' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));
    await waitFor(() =>
      expect(
        screen.getAllByText(/numeric overflow|unsafe integer|exceeds configured arithmetic limits/i).length,
      ).toBeGreaterThan(0),
    );
    expect(screen.queryByText('Invoice finalized.')).toBeNull();
  });

  it('keeps an invalid decimal draft visible and blocks invoice submission', async () => {
    const { container } = render(<InvoiceWorkspace />);
    const input = container.querySelector<HTMLInputElement>(
      'tbody tr:first-child input[data-wt-input-path$=".unitPrice"]',
    );
    if (!input) throw new Error('Missing unit price input');
    fireEvent.change(input, { target: { value: '1e-37' } });
    fireEvent.blur(input);
    expect(input?.value).toBe('1e-37');
    expect(input?.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));
    await waitFor(() => expect(input).toBe(document.activeElement));
    expect(screen.queryByText('Invoice finalized.')).toBeNull();

    fireEvent.change(input, { target: { value: '150.00' } });
    expect(input?.value).toBe('150.00');
    fireEvent.blur(input);
    expect(input?.value).toBe('150');
    fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));
    await waitFor(() => expect(screen.getByText('Invoice finalized.')).toBeTruthy());
  });

  it('advances the summary validation banner synchronously without polling for a submit summary', async () => {
    const summarySpy = vi.spyOn(WtValidation.prototype, 'withValidationSummary');
    try {
      render(<InvoiceWorkspace />);

      const customerNameInput = screen.getByLabelText(/Customer Name/i);
      const emailInput = screen.getByLabelText(/Email/i);
      fireEvent.change(customerNameInput, { target: { value: '' } });
      fireEvent.change(emailInput, { target: { value: '' } });
      expect(summarySpy).toHaveBeenCalledTimes(0);

      fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));
      await waitFor(() => {
        expect(screen.getAllByText('Customer name is required').length).toBeGreaterThan(1);
      });
      expect(summarySpy).toHaveBeenCalledTimes(1);

      fireEvent.change(customerNameInput, { target: { value: 'Ada Lovelace' } });
      expect(screen.queryByText('Customer name is required')).toBeNull();
      expect(screen.getAllByText('Email is required').length).toBeGreaterThan(1);
      expect(summarySpy).toHaveBeenCalledTimes(1);

      fireEvent.change(emailInput, { target: { value: 'ada@example.com' } });
      expect(screen.queryByText('Email is required')).toBeNull();
      expect(summarySpy).toHaveBeenCalledTimes(1);
    } finally {
      summarySpy.mockRestore();
    }
  });

  it('displays fractional discount percentages without rounding to whole integers', () => {
    render(<InvoiceWorkspace />);

    const discountInput = screen.getByLabelText(/Discount Rate/i);
    fireEvent.change(discountInput, { target: { value: '0.125' } });
    expect(screen.getByText('Discount (12.5%)')).toBeTruthy();
  });

  it('duplicates a finalized invoice back into an editable form', async () => {
    render(<InvoiceWorkspace />);

    const customerNameInput = screen.getByLabelText(/Customer Name/i);
    fireEvent.change(customerNameInput, { target: { value: 'Grace Hopper Labs' } });
    fireEvent.click(screen.getByRole('button', { name: 'Finalize Invoice' }));
    expect(await screen.findByText('Invoice finalized.')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }));
    expect(screen.queryByText('Invoice finalized.')).toBeNull();
    expect((screen.getByLabelText(/Customer Name/i) as HTMLInputElement).value).toBe('Grace Hopper Labs');
    expect(screen.getByText('Line Items (10)')).toBeTruthy();
  });

  it('redirects unknown routes back to the landing page', async () => {
    render(
      <MemoryRouter initialEntries={['/nonexistent-page']}>
        <App />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Exact rules for complex forms and pricing.' })).toBeTruthy();
  });
});
