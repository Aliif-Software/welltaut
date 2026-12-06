import { DecimalPipe, PercentPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, input } from '@angular/core';

import type { InvoiceSummary } from './invoice.models';

@Component({
  selector: 'wt-invoice-summary-panel',
  standalone: true,
  imports: [DecimalPipe, PercentPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div>
      <h2 class="text-sm font-semibold text-foreground mb-4">Summary</h2>
      <p class="text-sm font-medium text-dim mb-1.5">Review calculated totals before finalizing.</p>
      <div class="bg-surface border border-line rounded-lg p-5 space-y-3">
        <div class="flex justify-between text-sm">
          <span class="text-dim">Subtotal</span>
          <span class="font-mono font-medium text-foreground">{{
            amountsReady() ? (summary().subtotal | number: '1.2-2') : 'Unavailable'
          }}</span>
        </div>
        @if (showDiscount()) {
          <div class="flex justify-between text-sm">
            <span class="text-dim">Discount ({{ summary().discountRate | percent: '1.0-2' }})</span>
            <span class="font-mono font-medium text-ok"
              >{{ amountsReady() && summary().discountAmount > 0 ? '-' : ''
              }}{{
                amountsReady() ? (summary().discountAmount | number: '1.2-2') : 'Unavailable'
              }}</span
            >
          </div>
        }
        <div class="flex justify-between text-sm">
          <span class="text-dim">Taxable</span>
          <span class="font-mono font-medium text-foreground">{{
            amountsReady() ? (summary().taxableAmount | number: '1.2-2') : 'Unavailable'
          }}</span>
        </div>
        <div class="flex justify-between text-sm">
          <span class="text-dim">Tax</span>
          <span class="font-mono font-medium text-foreground">{{
            amountsReady() ? (summary().taxAmount | number: '1.2-2') : 'Unavailable'
          }}</span>
        </div>
        <div class="h-px bg-line"></div>
        <div class="flex justify-between items-baseline">
          <span class="text-sm font-medium text-foreground">Total</span>
          <span class="text-2xl font-semibold font-mono text-foreground">{{
            amountsReady() ? (summary().total | number: '1.2-2') : 'Unavailable'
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
  readonly summary = input.required<InvoiceSummary>();
  readonly amountsReady = input(true);
  readonly showDiscount = input(false);
  readonly isFinalized = input(false);
  readonly validationError = input<string | null>(null);
}
