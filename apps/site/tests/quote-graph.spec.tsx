import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { LandingPage } from '../src/landing/LandingPage';
import { QuoteGraph } from '../src/landing/QuoteGraph';

afterEach(cleanup);

describe('QuoteGraph', () => {
  it('recomputes only tax-dependent outputs when taxRate changes', () => {
    const { container } = render(<QuoteGraph />);
    const taxRateInput = screen.getByLabelText('taxRate');
    fireEvent.change(taxRateInput, { target: { value: '0.10' } });

    const recomputed = Array.from(container.querySelectorAll('[data-recomputed="true"]')).map((el) =>
      el.getAttribute('data-node-id'),
    );
    expect(recomputed).toEqual(['tax', 'total', 'perSeat']);
    expect(screen.getByText('Edited taxRate: 3 of 9 computed fields updated.')).toBeTruthy();
  });

  it('toggles approvalNote visibility when billingCycle switches to Monthly', () => {
    const { container } = render(<QuoteGraph />);
    const approvalBefore = container.querySelector('[data-node-id="approvalNote"]');
    expect(approvalBefore?.textContent).toContain('Not required');
    const monthly = screen.getByRole('button', { name: 'Monthly' });
    const annual = screen.getByRole('button', { name: 'Annual' });
    expect(annual.getAttribute('aria-pressed')).toBe('true');
    expect(monthly.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(monthly);
    expect(monthly.getAttribute('aria-pressed')).toBe('true');
    expect(annual.getAttribute('aria-pressed')).toBe('false');
    const approvalAfter = container.querySelector('[data-node-id="approvalNote"]');
    expect(approvalAfter?.textContent).toContain('Required');
    expect(approvalAfter?.getAttribute('data-recomputed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(annual.getAttribute('aria-pressed')).toBe('true');
    expect(monthly.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('[data-node-id="approvalNote"]')?.textContent).toContain('Not required');
  });

  it('shows division by zero on perSeat when seats is set to zero', () => {
    const { container } = render(<QuoteGraph />);
    fireEvent.change(screen.getByLabelText('seats'), { target: { value: '0' } });

    const perSeat = container.querySelector('[data-node-id="perSeat"]');
    expect(perSeat?.textContent).toContain('EVAL_DIVISION_BY_ZERO');
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
  });

  it('switches install commands and links to demo and playground on LandingPage', () => {
    render(
      <MemoryRouter>
        <LandingPage />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: /Invoice/ }).getAttribute('href')).toBe('/demos/invoice');
    expect(screen.getByRole('link', { name: 'Open the playground' }).getAttribute('href')).toBe('/playground');
    expect(screen.getByText('npm install @welltaut/core@blood')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Python' }));
    expect(screen.getByText('pip install welltaut==0.0.2')).toBeTruthy();
  });
});
