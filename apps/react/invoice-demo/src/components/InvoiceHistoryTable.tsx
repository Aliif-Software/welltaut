import type { FinalizedInvoice } from '../invoice.models';
import { formatCurrency } from './InvoiceSummaryPanel';

export function InvoiceHistoryTable({
  invoices,
  isFinalized,
  onNewInvoice,
  onDuplicate,
}: {
  invoices: FinalizedInvoice[];
  isFinalized: boolean;
  onNewInvoice: () => void;
  onDuplicate: (invoice: FinalizedInvoice) => void;
}) {
  if (invoices.length === 0) return null;

  return (
    <section>
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold text-foreground">Finalized Invoices</h2>
        {isFinalized ? (
          <button
            type="button"
            onClick={onNewInvoice}
            className="h-8 px-3 text-xs font-semibold text-on-brand bg-brand hover:bg-brand-hover rounded-md transition-colors"
          >
            + New Invoice
          </button>
        ) : null}
      </div>
      <div className="bg-surface border border-line rounded-lg overflow-hidden">
        <table data-cy="history-table" className="w-full text-sm">
          <thead className="bg-inset border-b border-line">
            <tr>
              <th className="px-4 py-2.5 text-left text-xs font-semibold text-muted">Customer</th>
              <th className="px-4 py-2.5 text-left text-xs font-semibold text-muted">Date</th>
              <th className="px-4 py-2.5 text-right text-xs font-semibold text-muted">Items</th>
              <th className="px-4 py-2.5 text-right text-xs font-semibold text-muted">Subtotal</th>
              <th className="px-4 py-2.5 text-right text-xs font-semibold text-muted">Total</th>
              <th className="px-4 py-2.5 text-right text-xs font-semibold text-muted">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {invoices.map((invoice) => (
              <tr key={invoice.id} className="hover:bg-inset transition-colors">
                <td className="px-4 py-3 font-medium text-foreground">{invoice.customerName}</td>
                <td className="px-4 py-3 text-muted">{invoice.invoiceDate}</td>
                <td className="px-4 py-3 text-right font-mono">{invoice.itemCount}</td>
                <td className="px-4 py-3 text-right font-mono">{formatCurrency(invoice.subtotal)}</td>
                <td className="px-4 py-3 text-right font-mono font-medium">{formatCurrency(invoice.total)}</td>
                <td className="px-4 py-3 text-right">
                  <button
                    type="button"
                    onClick={() => onDuplicate(invoice)}
                    className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
                  >
                    Duplicate
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
