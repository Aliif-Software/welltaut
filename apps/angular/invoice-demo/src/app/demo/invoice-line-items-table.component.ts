import { ChangeDetectionStrategy, Component, signal } from '@angular/core';
import {
  WtCollectionComponent,
  WtCollectionTemplateDirective,
  WtFieldComponent,
  type WtCollectionRow,
} from '@welltaut/angular/runtime';

const ITEM_COLUMNS = [
  { key: 'description', label: 'Description' },
  { key: 'quantity', label: 'Quantity' },
  { key: 'unitPrice', label: 'Unit Price' },
  { key: 'lineTotal', label: 'Line Total' },
] as const;

/**
 * Application-owned invoice line-items table consuming headless `<wt-collection>`. Keeps invoice
 * markup, pagination, and alignment styles strictly inside the demo app.
 */
@Component({
  selector: 'wt-invoice-line-items-table',
  standalone: true,
  imports: [WtCollectionComponent, WtCollectionTemplateDirective, WtFieldComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="bg-surface border border-line rounded-lg p-5">
      <wt-collection collectionPath="items" order="presentation">
        <ng-template
          wtCollectionTemplate
          let-rows
          let-count="count"
          let-disabled="disabled"
          let-resolveFieldPath="resolveFieldPath"
          let-append="append"
          let-removeByKey="removeByKey"
          let-clear="clear"
        >
          <div class="mb-4 flex items-center justify-between gap-3">
            <h2 class="text-sm font-semibold text-foreground">Line Items ({{ count }})</h2>
            <div class="flex items-center gap-2">
              <button
                type="button"
                data-wt-action="add-item"
                [disabled]="disabled"
                (click)="append()"
                class="cursor-pointer h-8 rounded-md bg-brand px-3 text-xs font-semibold text-on-brand transition-colors hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                + Add
              </button>
              @if (count > 0) {
                <button
                  type="button"
                  data-wt-action="clear-items"
                  [disabled]="disabled"
                  (click)="clearAndResetPage(clear)"
                  class="cursor-pointer h-8 rounded-md px-3 text-xs font-medium text-muted transition-colors hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
                >
                  Clear all
                </button>
              }
            </div>
          </div>

          @if (count > 0) {
            <div
              class="overflow-x-auto overflow-y-auto max-h-[480px] rounded-lg border border-line"
            >
              <table class="w-full border-collapse text-sm">
                <thead class="sticky top-0 z-10">
                  <tr class="border-b border-line bg-page">
                    <th class="w-10 px-3 py-2.5 text-left text-xs font-semibold text-muted">#</th>
                    @for (col of columns; track col.key) {
                      <th class="px-3 py-2.5 text-left text-xs font-semibold text-muted">
                        {{ col.label }}
                      </th>
                    }
                    <th class="w-10 px-3 py-2.5"></th>
                  </tr>
                </thead>
                <tbody class="divide-y divide-line">
                  @for (row of slicePage(rows); track row.key; let pos = $index) {
                    <tr class="transition-colors hover:bg-surface-hover">
                      <td class="px-3 py-2 align-top font-mono text-xs text-muted">
                        <span class="flex h-10 items-center">{{ pageStart(count) + pos + 1 }}</span>
                      </td>
                      @for (col of columns; track col.key) {
                        <td class="min-w-[140px] px-3 py-2 align-top">
                          <wt-field
                            [fieldName]="resolveFieldPath(row.key, col.key)"
                            [hideLabel]="true"
                          />
                        </td>
                      }
                      <td class="px-3 py-2 align-top text-center">
                        <div class="flex h-10 items-center justify-center">
                          <button
                            type="button"
                            data-wt-action="remove-item"
                            [disabled]="disabled"
                            (click)="removeByKey(row.key)"
                            title="Remove"
                            aria-label="Remove item"
                            class="cursor-pointer rounded p-1 text-muted transition-colors hover:text-danger disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            <svg
                              xmlns="http://www.w3.org/2000/svg"
                              width="14"
                              height="14"
                              fill="none"
                              viewBox="0 0 24 24"
                              stroke="currentColor"
                              stroke-width="2"
                            >
                              <path
                                stroke-linecap="round"
                                stroke-linejoin="round"
                                d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                              />
                            </svg>
                          </button>
                        </div>
                      </td>
                    </tr>
                  }
                </tbody>
                <tfoot>
                  <tr class="border-t border-line bg-page">
                    <td [attr.colspan]="columns.length + 2" class="px-3 py-2">
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-xs text-muted">
                          {{ pageStart(count) + 1 }}-{{ pageEnd(count) }} of {{ count }}
                          {{ count === 1 ? 'row' : 'rows' }}
                        </span>
                        @if (totalPages(count) > 1) {
                          <div class="flex items-center gap-1">
                            <button
                              type="button"
                              data-wt-action="prev-page"
                              [disabled]="clampedPage(count) === 0"
                              (click)="prevPage(count)"
                              class="cursor-pointer h-7 rounded px-2 text-xs font-medium text-foreground hover:bg-surface-hover disabled:cursor-not-allowed disabled:text-muted disabled:hover:bg-transparent"
                            >
                              Prev
                            </button>
                            <span class="px-1 text-xs text-muted">
                              {{ clampedPage(count) + 1 }} / {{ totalPages(count) }}
                            </span>
                            <button
                              type="button"
                              data-wt-action="next-page"
                              [disabled]="clampedPage(count) >= totalPages(count) - 1"
                              (click)="nextPage(count)"
                              class="cursor-pointer h-7 rounded px-2 text-xs font-medium text-foreground hover:bg-surface-hover disabled:cursor-not-allowed disabled:text-muted disabled:hover:bg-transparent"
                            >
                              Next
                            </button>
                          </div>
                        }
                      </div>
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          } @else {
            <div class="rounded-lg border border-dashed border-line px-4 py-12 text-center">
              <p class="text-sm text-muted">No items added yet</p>
              <button
                type="button"
                data-wt-action="add-first-item"
                [disabled]="disabled"
                (click)="append()"
                class="cursor-pointer mt-2 rounded text-sm font-medium text-brand hover:text-brand-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                Add your first item
              </button>
            </div>
          }
        </ng-template>
      </wt-collection>
    </section>
  `,
})
export class InvoiceLineItemsTableComponent {
  readonly columns = ITEM_COLUMNS;
  readonly pageSize = 5;
  private readonly requestedPage = signal(0);

  totalPages(count: number): number {
    return Math.max(1, Math.ceil(count / this.pageSize));
  }

  clampedPage(count: number): number {
    const maxPage = Math.max(0, this.totalPages(count) - 1);
    return Math.max(0, Math.min(this.requestedPage(), maxPage));
  }

  pageStart(count: number): number {
    return this.clampedPage(count) * this.pageSize;
  }

  pageEnd(count: number): number {
    return Math.min(this.pageStart(count) + this.pageSize, count);
  }

  slicePage(rows: readonly WtCollectionRow[]): readonly WtCollectionRow[] {
    const start = this.pageStart(rows.length);
    return rows.slice(start, start + this.pageSize);
  }

  prevPage(count: number): void {
    this.requestedPage.set(Math.max(0, this.clampedPage(count) - 1));
  }

  nextPage(count: number): void {
    const maxPage = Math.max(0, this.totalPages(count) - 1);
    this.requestedPage.set(Math.min(maxPage, this.clampedPage(count) + 1));
  }

  clearAndResetPage(clear: () => void): void {
    clear();
    this.requestedPage.set(0);
  }
}
