import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import type { ValidationIssue } from '@welltaut/core';

import { formatValidationIssueMessage } from '../../../../../shared/issue-focus';
import type { InvoiceSummary } from './invoice.models';

@Component({
  selector: 'wt-invoice-summary-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="bg-surface border border-line rounded-lg p-5 space-y-3">
      <div>
        <h2 class="text-sm font-semibold text-foreground">Summary</h2>
        <p class="text-sm text-dim mt-0.5">Review calculated totals before finalizing.</p>
      </div>
      <div class="flex justify-between text-sm">
        <span class="text-dim">Subtotal</span>
        <span class="font-mono font-medium text-foreground">{{ formatMoney(summary().subtotal) }}</span>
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
        <span class="font-mono font-medium text-foreground">{{ formatMoney(summary().taxableAmount) }}</span>
      </div>
      <div class="flex justify-between text-sm">
        <span class="text-dim">Tax</span>
        <span class="font-mono font-medium text-foreground">{{ formatMoney(summary().taxAmount) }}</span>
      </div>
      <div class="h-px bg-line"></div>
      <div class="flex justify-between items-baseline">
        <span class="text-sm font-medium text-foreground">Total</span>
        <span class="text-2xl font-semibold font-mono text-foreground">{{ formatMoney(summary().total) }}</span>
      </div>
      @if (validationError()) {
        <div class="bg-danger-soft border border-danger rounded-md p-3 text-sm text-danger space-y-2">
          <p class="font-medium">{{ validationError() }}</p>
          @if (issues().length > 0) {
            <ul class="space-y-1">
              @for (issue of issues(); track $index) {
                <li>
                  <button
                    type="button"
                    (click)="focusIssue.emit(issue)"
                    class="cursor-pointer w-full rounded border border-danger bg-surface px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-surface-hover transition-colors"
                  >
                    <div class="flex flex-wrap items-center justify-between gap-1 font-mono">
                      <span class="font-semibold">{{ issue.path }}</span>
                      @if (getCausePaths(issue).length > 0) {
                        <span class="text-danger"> cause: {{ getCausePaths(issue).join(', ') }} </span>
                      }
                    </div>
                    <div class="text-danger">{{ formatIssue(issue) }}</div>
                  </button>
                </li>
              }
            </ul>
          }
          @if (focusNotice(); as notice) {
            <p class="text-xs text-foreground">{{ notice }}</p>
          }
        </div>
      }
      @if (!isFinalized()) {
        <button
          type="submit"
          class="cursor-pointer w-full h-10 text-sm font-semibold text-on-brand bg-brand hover:bg-brand-hover rounded-md transition-colors"
        >
          Finalize Invoice
        </button>
      } @else {
        <div
          class="bg-surface border border-line border-l-4 border-l-brand rounded-md p-3 text-sm font-medium text-foreground"
        >
          <p class="font-semibold">Invoice finalized.</p>
        </div>
      }
    </section>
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
    if (value === '' || !Number.isFinite(Number(value))) return '—';
    const formatted = String(Reflect.apply(this.moneyFormat.format, undefined, [value]));
    return formatted === 'NaN' || formatted === '∞' || formatted === '-∞' ? '—' : formatted;
  }

  formatPercent(value: string): string {
    if (value === '' || !Number.isFinite(Number(value))) return '—';
    const formatted = String(Reflect.apply(this.percentFormat.format, undefined, [value]));
    return formatted === 'NaN%' || formatted === '∞%' || formatted === '-∞%' ? '—' : formatted;
  }

  readonly summary = input.required<InvoiceSummary>();
  readonly amountsReady = input(true);
  readonly showDiscount = input(false);
  readonly isFinalized = input(false);
  readonly validationError = input<string | null>(null);
  readonly issues = input<readonly ValidationIssue[]>([]);
  readonly focusNotice = input<string | null>(null);
  readonly focusIssue = output<ValidationIssue>();

  getCausePaths(issue: ValidationIssue): readonly string[] {
    return issue.kind === 'evaluation' && issue.causePaths ? issue.causePaths : [];
  }

  formatIssue(issue: ValidationIssue): string {
    return formatValidationIssueMessage(issue);
  }
}
