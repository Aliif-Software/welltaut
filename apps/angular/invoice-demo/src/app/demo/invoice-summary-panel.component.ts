import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { InvoiceSummary } from './invoice.models';

@Component({
  selector: 'wt-invoice-summary-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div>
      <h2 class="text-sm font-semibold text-foreground mb-4">Summary</h2>
      <p class="text-sm font-medium text-dim mb-1.5">Review calculated totals before finalizing.</p>
      <div class="bg-surface border border-line rounded-lg p-5 space-y-3">
        <div class="flex justify-between text-sm">
          <span class="text-dim">Subtotal</span>
          <span class="font-mono font-medium text-foreground">{{
            formatMoney(summary().subtotal)
          }}</span>
        </div>
        @if (showDiscount()) {
          <div class="flex justify-between text-sm">
            <span class="text-dim">Discount ({{ formatPercent(summary().discountRate) }})</span>
            <span class="font-mono font-medium text-ok"
              >{{
                amountsReady() &&
                summary().discountAmount !== '' &&
                summary().discountAmount !== '0' &&
                !summary().discountAmount.startsWith('-')
                  ? '-'
                  : ''
              }}{{ formatMoney(summary().discountAmount) }}</span
            >
          </div>
        }
        <div class="flex justify-between text-sm">
          <span class="text-dim">Taxable</span>
          <span class="font-mono font-medium text-foreground">{{
            formatMoney(summary().taxableAmount)
          }}</span>
        </div>
        <div class="flex justify-between text-sm">
          <span class="text-dim">Tax</span>
          <span class="font-mono font-medium text-foreground">{{
            formatMoney(summary().taxAmount)
          }}</span>
        </div>
        <div class="h-px bg-line"></div>
        <div class="flex justify-between items-baseline">
          <span class="text-sm font-medium text-foreground">Total</span>
          <span class="text-2xl font-semibold font-mono text-foreground">{{
            formatMoney(summary().total)
          }}</span>
        </div>
        @if (validationError()) {
          <div class="bg-danger/10 border border-danger/20 rounded-md p-3 text-sm text-danger">
            <p class="font-medium">{{ validationError() }}</p>
          </div>
        }
        @if (!isFinalized()) {
          <button
            type="submit"
            class="w-full h-10 text-sm font-semibold text-on-brand bg-brand hover:bg-brand-hover rounded-md transition-colors"
          >
            Finalize Invoice
          </button>
        } @else {
          <div class="bg-ok/10 border border-ok/20 rounded-md p-3 text-sm text-ok">
            <p class="font-semibold">Invoice finalized.</p>
          </div>
        }
      </div>
    </div>
  `,
})
export class InvoiceSummaryPanelComponent {
  private readonly moneyFormat = new Intl.NumberFormat('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  private readonly percentFormat = new Intl.NumberFormat('en-US', {
    style: 'percent',
    maximumFractionDigits: 2,
  });

  formatMoney(value: string): string {
    if (!this.amountsReady()) return 'Unavailable';
    return value === '' ? '—' : String(Reflect.apply(this.moneyFormat.format, undefined, [value]));
  }

  formatPercent(value: string): string {
    return value === ''
      ? '—'
      : String(Reflect.apply(this.percentFormat.format, undefined, [value]));
  }

  readonly summary = input.required<InvoiceSummary>();
  readonly amountsReady = input(true);
  readonly showDiscount = input(false);
  readonly isFinalized = input(false);
  readonly validationError = input<string | null>(null);
}
