import type { ValidationIssue } from '@welltaut/core';

import { formatValidationIssueMessage } from '../../../../shared/issue-focus';
import { fmtMoney, type InvoiceSummary } from '../invoice.models';

const percentFormat = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 2,
});

export function formatCurrency(value: unknown): string {
  const money = fmtMoney(value);
  if (money === '—') return money;
  return money.startsWith('-') ? `-$${money.slice(1)}` : `$${money}`;
}

function formatPercent(rate: string): string {
  if (rate === '' || !Number.isFinite(Number(rate))) return '—';
  const formatted = String(Reflect.apply(percentFormat.format, undefined, [rate]));
  return formatted === 'NaN%' || formatted === '∞%' || formatted === '-∞%' ? '—' : formatted;
}

export function InvoiceSummaryPanel({
  summary,
  amountsReady,
  showDiscount,
  isFinalized,
  validationError,
  issues = [],
  focusNotice = null,
  onFocusIssue,
}: {
  summary: InvoiceSummary;
  amountsReady: boolean;
  showDiscount: boolean;
  isFinalized: boolean;
  validationError: string | null;
  issues?: readonly ValidationIssue[];
  focusNotice?: string | null;
  onFocusIssue?: (issue: ValidationIssue) => void;
}) {
  const amount = (value: InvoiceSummary['total']) => {
    if (!amountsReady) return 'Unavailable';
    const money = fmtMoney(value);
    if (money === '—') return money;
    return money.startsWith('-') ? `-$${money.slice(1)}` : `$${money}`;
  };
  return (
    <section className="bg-surface border border-line rounded-lg p-5 space-y-3">
      <h2 className="text-sm font-semibold text-foreground pb-1">Summary</h2>
      <div className="flex justify-between text-sm">
        <span className="text-dim">Subtotal</span>
        <span className="font-mono font-medium text-foreground">{amount(summary.subtotal)}</span>
      </div>
      {showDiscount ? (
        <div className="flex justify-between text-sm">
          <span className="text-dim">Discount ({formatPercent(summary.discountRate)})</span>
          <span className="font-mono font-medium text-ok">
            {amountsReady &&
            summary.discountAmount !== '' &&
            summary.discountAmount !== '0' &&
            !summary.discountAmount.startsWith('-')
              ? '-'
              : ''}
            {amount(summary.discountAmount)}
          </span>
        </div>
      ) : null}
      <div className="flex justify-between text-sm">
        <span className="text-dim">Taxable</span>
        <span className="font-mono font-medium text-foreground">{amount(summary.taxableAmount)}</span>
      </div>
      <div className="flex justify-between text-sm">
        <span className="text-dim">Tax ({formatPercent(summary.taxRate)})</span>
        <span className="font-mono font-medium text-foreground">{amount(summary.taxAmount)}</span>
      </div>
      <div className="h-px bg-line" />
      <div className="flex justify-between items-baseline">
        <span className="text-sm font-medium text-foreground">Total</span>
        <span className="text-2xl font-semibold font-mono text-foreground">{amount(summary.total)}</span>
      </div>

      {validationError ? (
        <div className="bg-danger-soft border border-danger rounded-md p-3 text-sm text-danger space-y-2">
          <p className="font-medium">{validationError}</p>
          {issues.length > 0 && onFocusIssue ? (
            <ul className="space-y-1">
              {issues.map((issue, idx) => {
                const causes = issue.kind === 'evaluation' ? (issue.causePaths ?? []) : [];
                return (
                  <li key={`${issue.path}-${issue.kind}-${idx}`}>
                    <button
                      type="button"
                      onClick={() => onFocusIssue(issue)}
                      className="cursor-pointer w-full rounded border border-danger bg-surface px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-surface-hover transition-colors"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-1 font-mono">
                        <span className="font-semibold">{issue.path}</span>
                        {causes.length > 0 ? <span className="text-danger">cause: {causes.join(', ')}</span> : null}
                      </div>
                      <div className="text-danger">{formatValidationIssueMessage(issue)}</div>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}
          {focusNotice ? <p className="text-xs text-foreground">{focusNotice}</p> : null}
        </div>
      ) : null}

      {!isFinalized ? (
        <div className="mt-1 flex justify-end border-t border-line pt-4">
          <button
            type="submit"
            className="cursor-pointer w-full sm:w-auto h-9 px-4 text-sm font-semibold text-on-brand bg-brand hover:bg-brand-hover rounded-md transition-colors"
          >
            Finalize Invoice
          </button>
        </div>
      ) : (
        <div className="bg-surface border border-line border-l-4 border-l-brand rounded-md p-3 text-sm font-medium text-foreground">
          <p className="font-semibold">Invoice finalized.</p>
        </div>
      )}
    </section>
  );
}
