import { DatePipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import type { FinalizedInvoice } from './invoice.models';

@Component({
  selector: 'wt-invoice-history-table',
  standalone: true,
  imports: [DatePipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (invoices().length > 0) {
      <section>
        <div class="flex items-center justify-between mb-4">
          <h2 class="text-sm font-semibold text-foreground">Finalized Invoices</h2>
          @if (isFinalized()) {
            <button
              type="button"
              (click)="newInvoice.emit()"
              class="h-8 px-3 text-xs font-semibold text-on-brand bg-brand hover:bg-brand-hover rounded-md transition-colors"
            >
              + New Invoice
            </button>
          }
        </div>
        <div class="bg-surface border border-line rounded-lg overflow-hidden">
          <table data-cy="history-table" class="w-full text-sm">
            <thead class="bg-inset border-b border-line">
              <tr>
                <th class="px-4 py-2.5 text-left text-xs font-semibold text-muted">Customer</th>
                <th class="px-4 py-2.5 text-left text-xs font-semibold text-muted">Date</th>
                <th class="px-4 py-2.5 text-right text-xs font-semibold text-muted">Items</th>
                <th class="px-4 py-2.5 text-right text-xs font-semibold text-muted">Subtotal</th>
                <th class="px-4 py-2.5 text-right text-xs font-semibold text-muted">Total</th>
                <th class="px-4 py-2.5 text-right text-xs font-semibold text-muted">Finalized</th>
                <th class="px-4 py-2.5 text-right text-xs font-semibold text-muted">Actions</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line">
              @for (invoice of paginated(); track invoice.id) {
                <tr class="hover:bg-inset transition-colors">
                  <td class="px-4 py-3 font-medium text-foreground">{{ invoice.customerName }}</td>
                  <td class="px-4 py-3 text-muted">{{ invoice.invoiceDate }}</td>
                  <td class="px-4 py-3 text-right font-mono text-foreground">
                    {{ invoice.itemCount }}
                  </td>
                  <td class="px-4 py-3 text-right font-mono text-foreground">
                    {{ formatMoney(invoice.subtotal) }}
                  </td>
                  <td class="px-4 py-3 text-right font-mono font-medium text-foreground">
                    {{ formatMoney(invoice.total) }}
                  </td>
                  <td class="px-4 py-3 text-right text-xs text-muted">
                    {{ invoice.finalizedAt | date: 'short' }}
                  </td>
                  <td class="px-4 py-3 text-right">
                    <button
                      type="button"
                      (click)="duplicate.emit(invoice)"
                      class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
                    >
                      Duplicate
                    </button>
                  </td>
                </tr>
              }
            </tbody>
          </table>
          @if (totalPages() > 1) {
            <div class="flex items-center justify-between px-4 py-3 border-t border-line bg-inset">
              <span class="text-xs text-muted">
                {{ page() * pageSize() + 1 }}–{{ endIndex() }} of {{ invoices().length }}
              </span>
              <div class="flex items-center gap-1">
                <button
                  type="button"
                  (click)="previous.emit()"
                  [disabled]="page() === 0"
                  class="h-7 px-2 text-xs font-medium rounded-md transition-colors"
                  [class.text-muted]="page() === 0"
                  [class.hover:text-foreground]="page() > 0"
                  [class.cursor-not-allowed]="page() === 0"
                >
                  Prev
                </button>
                <span class="text-xs text-muted px-1">{{ page() + 1 }} / {{ totalPages() }}</span>
                <button
                  type="button"
                  (click)="next.emit()"
                  [disabled]="page() >= totalPages() - 1"
                  class="h-7 px-2 text-xs font-medium rounded-md transition-colors"
                  [class.text-muted]="page() >= totalPages() - 1"
                  [class.hover:text-foreground]="page() < totalPages() - 1"
                  [class.cursor-not-allowed]="page() >= totalPages() - 1"
                >
                  Next
                </button>
              </div>
            </div>
          }
        </div>
      </section>
    }
  `,
})
export class InvoiceHistoryTableComponent {
  private readonly moneyFormat = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  formatMoney(value: string): string {
    if (value === '' || !Number.isFinite(Number(value))) return '—';
    const formatted = String(Reflect.apply(this.moneyFormat.format, undefined, [value]));
    return formatted === 'NaN' || formatted === '∞' || formatted === '-∞' ? '—' : formatted;
  }

  readonly invoices = input.required<FinalizedInvoice[]>();
  readonly paginated = input.required<FinalizedInvoice[]>();
  readonly isFinalized = input(false);
  readonly page = input(0);
  readonly pageSize = input(10);
  readonly totalPages = input(0);
  readonly endIndex = input(0);

  readonly previous = output<void>();
  readonly next = output<void>();
  readonly newInvoice = output<void>();
  readonly duplicate = output<FinalizedInvoice>();
}
