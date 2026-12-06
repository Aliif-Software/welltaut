import { fmtMoney, type InvoiceSummary } from '../invoice.models';

const percentFormat = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 2,
});

function formatPercent(rate: string): string {
  return rate === '' ? '—' : String(Reflect.apply(percentFormat.format, undefined, [rate]));
}

export function InvoiceSummaryPanel({
  summary,
  amountsReady,
  showDiscount,
  isFinalized,
  validationError,
}: {
  summary: InvoiceSummary;
  amountsReady: boolean;
  showDiscount: boolean;
  isFinalized: boolean;
  validationError: string | null;
}) {
  const amount = (value: InvoiceSummary['total']) => {
    if (!amountsReady) return 'Unavailable';
    const money = fmtMoney(value);
    if (money === '—') return money;
    return money.startsWith('-') ? `-$${money.slice(1)}` : `$${money}`;
  };
  return (
    <div>
      <h2 className="text-sm font-semibold text-foreground mb-4">Summary</h2>
      <div className="bg-surface border border-line rounded-lg p-5 space-y-3">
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
          <span className="font-mono font-medium text-foreground">
            {amount(summary.taxableAmount)}
          </span>
        </div>
        <div className="flex justify-between text-sm">
          <span className="text-dim">Tax ({formatPercent(summary.taxRate)})</span>
          <span className="font-mono font-medium text-foreground">{amount(summary.taxAmount)}</span>
        </div>
        <div className="h-px bg-line" />
        <div className="flex justify-between items-baseline">
          <span className="text-sm font-medium text-foreground">Total</span>
          <span className="text-2xl font-semibold font-mono text-foreground">
            {amount(summary.total)}
          </span>
        </div>

        {validationError ? (
          <div className="bg-danger-soft border border-danger/20 rounded-md p-3 text-sm text-danger">
            <p className="font-medium">{validationError}</p>
          </div>
        ) : null}

        {!isFinalized ? (
          <button
            type="submit"
            className="w-full h-10 text-sm font-semibold text-on-brand bg-brand hover:bg-brand-hover rounded-md transition-colors"
          >
            Finalize Invoice
          </button>
        ) : (
          <div className="bg-ok-soft border border-ok/20 rounded-md p-3 text-sm text-ok">
            <p className="font-semibold">Invoice finalized.</p>
          </div>
        )}
      </div>
    </div>
  );
}
