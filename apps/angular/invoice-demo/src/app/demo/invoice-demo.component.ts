import {
  ChangeDetectionStrategy,
  Component,
  afterNextRender,
  computed,
  inject,
  signal,
} from '@angular/core';
import { Router } from '@angular/router';
import {
  WtEngineService,
  WtFormComponent,
  WtFormService,
  WtHistoryService,
  WtNodeComponent,
  provideWtEngineOptions,
  provideWtForm,
  provideWtTextResolver,
} from '@welltaut/angular/runtime';
import {
  CommandOrigin,
  CommandType,
  importStructuredData,
  PrecisionMode,
  ResetMode,
  ResetScope,
  toStructuredData,
  type ValidationIssue,
} from '@welltaut/core';

import {
  INVOICE_SCENARIOS,
  InvoiceScenarioId,
  getInvoiceScenario,
} from '../../../../../shared/invoice-scenarios';
import { normalizeInvoiceNumericInput } from '../../../../../shared/invoice-schema';
import {
  deriveValidationBannerError,
  invoiceCalculationPaths,
} from '../../../../../shared/invoice-validation';
import { focusIssueTarget } from '../../../../../shared/issue-focus';
import {
  PresetId,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from '../../../../../shared/playground/constants';
import { encodeSharePayload } from '../../../../../shared/playground/share';
import { SelectMenuComponent } from '../playground/select-menu.component';
import { EngineStatePanelComponent } from './engine-state-panel.component';
import { InvoiceHistoryTableComponent } from './invoice-history-table.component';
import { InvoiceLineItemsTableComponent } from './invoice-line-items-table.component';
import { InvoiceSummaryPanelComponent } from './invoice-summary-panel.component';
import type { FinalizedInvoice, InvoiceSummary } from './invoice.models';
import { invoiceSchema } from './invoice.schema';

@Component({
  selector: 'wt-invoice-demo',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [
    ...provideWtForm(),
    provideWtTextResolver({ numericInput: normalizeInvoiceNumericInput }),
    provideWtEngineOptions({ defaultPrecision: PrecisionMode.Decimal }),
  ],
  imports: [
    WtFormComponent,
    WtNodeComponent,
    SelectMenuComponent,
    EngineStatePanelComponent,
    InvoiceHistoryTableComponent,
    InvoiceLineItemsTableComponent,
    InvoiceSummaryPanelComponent,
  ],
  template: `
    <wt-form [schema]="schema" (submitted)="onValidSubmit()" (invalidSubmit)="onInvalidSubmit()">
      <div class="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 class="text-2xl font-semibold text-foreground tracking-tight">Invoice</h1>
          <p class="text-sm text-muted mt-1">
            @if (isFinalized()) {
              Invoice finalized. Create a new one below.
            } @else {
              Complete the form to generate an invoice.
            }
          </p>
        </div>
        @if (!isFinalized()) {
          <div class="flex flex-wrap items-center gap-2">
            <app-select-menu
              ariaLabel="Load invoice scenario"
              testId="invoice-scenario-selector"
              [value]="scenarioId()"
              [options]="scenarioOptions"
              (valueChange)="selectScenario($event)"
              hostClass="min-w-[220px]"
            />
            <button
              type="button"
              data-cy="undo-btn"
              [disabled]="!history.canUndo()"
              (click)="history.undo()"
              class="cursor-pointer h-8 px-3 text-xs font-medium border border-line rounded-md bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
            >
              Undo
            </button>
            <button
              type="button"
              data-cy="redo-btn"
              [disabled]="!history.canRedo()"
              (click)="history.redo()"
              class="cursor-pointer h-8 px-3 text-xs font-medium border border-line rounded-md bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40 transition-colors"
            >
              Redo
            </button>
            <button
              type="button"
              (click)="openInPlayground()"
              class="cursor-pointer inline-flex h-8 items-center rounded-md border border-line bg-surface px-3 text-xs font-medium text-foreground hover:border-brand hover:bg-brand-soft transition-colors"
            >
              Open in Playground
            </button>
          </div>
        }
      </div>

      @if (!isFinalized()) {
        <div class="mb-6 grid grid-cols-2 gap-6 sm:grid-cols-4">
          <div class="rounded-lg border border-line bg-surface px-4 py-3">
            <div class="text-xs font-medium text-muted">Items</div>
            <div class="mt-0.5 text-lg font-semibold font-mono text-foreground">
              {{ itemCount() }}
            </div>
          </div>
          <div class="rounded-lg border border-line bg-surface px-4 py-3">
            <div class="text-xs font-medium text-muted">Tax Mode</div>
            <div class="mt-0.5 text-sm font-semibold text-foreground">
              {{ taxRateVisible() ? 'Taxable' : 'Tax Exempt' }}
            </div>
          </div>
          <div class="rounded-lg border border-line bg-surface px-4 py-3">
            <div class="text-xs font-medium text-muted">Status</div>
            <div
              [class]="
                formReady()
                  ? 'mt-0.5 text-sm font-semibold text-ok'
                  : 'mt-0.5 text-sm font-semibold text-danger'
              "
            >
              {{ formReady() ? 'Valid' : 'Needs Review' }}
            </div>
          </div>
          <div class="rounded-lg border border-line bg-surface px-4 py-3">
            <div class="text-xs font-medium text-muted">Active Scenario</div>
            <div class="mt-0.5 truncate text-xs font-medium text-foreground">
              {{ activeScenario().description }}
            </div>
          </div>
        </div>
      }

      <div class="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div class="xl:col-span-2 flex flex-col gap-6">
          @if (!isFinalized()) {
            <section class="bg-surface border border-line rounded-lg p-5">
              <h2 class="text-sm font-semibold text-foreground mb-4">Customer</h2>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
                @for (path of customerPaths; track path) {
                  <wt-node [path]="path" />
                }
              </div>
            </section>
            <section class="bg-surface border border-line rounded-lg p-5 space-y-4">
              <h2 class="text-sm font-semibold text-foreground">Pricing &amp; Tax</h2>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-4 items-start">
                <wt-node path="taxExempt" />
                @if (taxRateVisible()) {
                  <wt-node path="taxRate" />
                }
                @if (discountVisible()) {
                  <wt-node path="discountRate" />
                }
              </div>
            </section>
            <wt-invoice-line-items-table class="block" />
            <section class="bg-surface border border-line rounded-lg p-5">
              <h2 class="text-sm font-semibold text-foreground mb-4">Notes &amp; Terms</h2>
              <wt-node path="notes" />
            </section>
          }

          <wt-invoice-history-table
            class="block empty:hidden"
            [invoices]="finalizedInvoices()"
            [paginated]="paginatedHistory()"
            [isFinalized]="isFinalized()"
            [page]="historyCurrentPage()"
            [pageSize]="historyPageSize"
            [totalPages]="historyTotalPages()"
            [endIndex]="historyEndIndex()"
            (previous)="prevHistoryPage()"
            (next)="nextHistoryPage()"
            (newInvoice)="reset()"
            (duplicate)="duplicateInvoice($event)"
          />
        </div>

        <aside class="xl:col-span-1">
          <div class="xl:sticky xl:top-20 flex flex-col gap-6">
            <wt-invoice-summary-panel
              class="block"
              [summary]="summary()"
              [amountsReady]="amountsReady()"
              [showDiscount]="showDiscount()"
              [isFinalized]="isFinalized()"
              [validationError]="validationError()"
              [issues]="validationIssues()"
              [focusNotice]="focusNotice()"
              (focusIssue)="onFocusIssue($event)"
            />
            <wt-engine-state-panel
              class="block"
              [rows]="engineRows()"
              [engine]="engineService.getEngine()"
              [version]="engineService.version()"
            />
          </div>
        </aside>
      </div>
    </wt-form>
  `,
})
export class InvoiceDemoComponent {
  readonly schema = invoiceSchema;
  readonly customerPaths = ['customerName', 'customerEmail', 'invoiceDate'] as const;
  readonly scenarioOptions = INVOICE_SCENARIOS.map((s) => ({ value: s.id, label: s.name }));
  readonly scenarioId = signal<string>(InvoiceScenarioId.Standard);
  readonly activeScenario = computed(() => getInvoiceScenario(this.scenarioId()));

  protected readonly engineService = inject(WtEngineService);
  protected readonly history = inject(WtHistoryService);
  private readonly formService = inject(WtFormService);
  private readonly router = inject(Router);
  readonly engineState = this.engineService.state;

  private readonly sampleItems = [
    { description: 'Consulting Services', quantity: 40, unitPrice: '150' },
    { description: 'UI/UX Design', quantity: 25, unitPrice: '120' },
    { description: 'Frontend Development', quantity: 80, unitPrice: '95' },
    { description: 'Backend API Development', quantity: 60, unitPrice: '110' },
    { description: 'Database Architecture', quantity: 20, unitPrice: '130' },
    { description: 'DevOps Setup', quantity: 15, unitPrice: '140' },
    { description: 'QA & Testing', quantity: 30, unitPrice: '85' },
    { description: 'Project Management', quantity: 35, unitPrice: '100' },
    { description: 'Technical Documentation', quantity: 12, unitPrice: '75' },
    { description: 'Deployment & Launch', quantity: 8, unitPrice: '160' },
  ];

  constructor() {
    afterNextRender(() => {
      this.addSampleItems();
      this.history.clear();
    });
  }

  private addSampleItems(): void {
    this.engineService.batch((dispatch) => {
      for (const item of this.sampleItems) {
        dispatch({
          type: CommandType.AppendItem,
          path: 'items',
          payload: item,
          origin: CommandOrigin.System,
        });
      }
    });
  }

  readonly customerName = this.engineService.selectString('customerName');
  readonly invoiceDate = this.engineService.selectString('invoiceDate');
  readonly itemCount = this.engineService.selectNumber('itemCount');
  readonly subtotal = this.engineService.selectString('subtotal');
  readonly discountRate = this.engineService.selectString('discountRate');
  readonly discountAmount = this.engineService.selectString('discountAmount');
  readonly taxableAmount = this.engineService.selectString('taxableAmount');
  readonly taxAmount = this.engineService.selectString('taxAmount');
  readonly total = this.engineService.selectString('total');

  readonly isFinalized = signal(false);
  readonly finalizedInvoices = signal<FinalizedInvoice[]>([]);
  private readonly showValidationBanner = signal(false);
  readonly focusNotice = signal<string | null>(null);

  private readonly coreValidationStatus = this.engineService.selectValidationStatus();
  readonly validationIssues = computed<readonly ValidationIssue[]>(() =>
    this.showValidationBanner() ? (this.coreValidationStatus()?.issues ?? []) : [],
  );
  readonly validationError = computed<string | null>(() => {
    if (!this.showValidationBanner()) return null;
    this.engineService.version();
    return deriveValidationBannerError({
      validations: this.coreValidationStatus()?.results ?? [],
      state: this.engineState(),
      isVisible: (path) => this.formService.isFieldVisibleSafe(path),
    });
  });

  readonly historyPageSize = 10;
  readonly historyCurrentPage = signal(0);
  readonly paginatedHistory = computed(() => {
    const start = this.historyCurrentPage() * this.historyPageSize;
    return this.finalizedInvoices().slice(start, start + this.historyPageSize);
  });
  readonly historyTotalPages = computed(() =>
    Math.ceil(this.finalizedInvoices().length / this.historyPageSize),
  );
  readonly historyEndIndex = computed(() =>
    Math.min(
      (this.historyCurrentPage() + 1) * this.historyPageSize,
      this.finalizedInvoices().length,
    ),
  );
  private nextInvoiceId = 1;

  readonly snapshot = signal<InvoiceSummary | null>(null);

  private captureSummary(): InvoiceSummary {
    return {
      customerName: this.customerName(),
      invoiceDate: this.invoiceDate(),
      itemCount: this.itemCount(),
      subtotal: this.subtotal(),
      discountRate: this.discountRate(),
      discountAmount: this.discountAmount(),
      taxableAmount: this.taxableAmount(),
      taxAmount: this.taxAmount(),
      total: this.total(),
    };
  }

  private readonly calculationStatus = this.engineService.selectValidationStatus(() =>
    invoiceCalculationPaths(this.engineService.getEngine()?.getCollectionRows('items') ?? []),
  );
  readonly amountsReady = computed(
    () => this.isFinalized() || this.calculationStatus()?.ready === true,
  );
  readonly summary = computed<InvoiceSummary>(() => this.snapshot() ?? this.captureSummary());

  readonly formReady = computed(() => this.coreValidationStatus()?.ready === true);
  readonly taxRateVisible = computed(() => {
    this.engineService.version();
    return this.formService.isFieldVisibleSafe('taxRate');
  });
  readonly discountVisible = computed(() => {
    this.engineService.version();
    return this.formService.isFieldVisibleSafe('discountRate');
  });
  readonly showDiscount = computed(() =>
    this.isFinalized()
      ? Boolean(this.snapshot()?.discountAmount && this.snapshot()?.discountAmount !== '0')
      : this.discountVisible(),
  );

  readonly engineRows = computed(() => {
    const captured = this.isFinalized() ? this.snapshot() : null;
    if (captured) {
      return Object.entries(captured).map(([key, value]) => ({ key, value }));
    }
    return Object.keys(this.engineState()).map((key) => ({
      key,
      value: this.engineService.getValue(key) ?? '-',
    }));
  });

  onValidSubmit(): void {
    this.showValidationBanner.set(false);
    const engine = this.engineService.getEngine();
    const draft = engine ? { ...toStructuredData(engine, { includeComputed: false }) } : {};

    const captured = this.captureSummary();
    const invoice: FinalizedInvoice = {
      id: this.nextInvoiceId++,
      ...captured,
      finalizedAt: new Date(),
      draft,
    };

    this.finalizedInvoices.update((list) => [invoice, ...list]);
    this.snapshot.set(captured);
    this.isFinalized.set(true);

    this.engineService.clearCollection('items');
  }

  duplicateInvoice(invoice: FinalizedInvoice): void {
    const engine = this.engineService.getEngine();
    if (!engine) return;
    importStructuredData(engine, invoice.draft, { mode: 'replace' });
    this.isFinalized.set(false);
    this.snapshot.set(null);
    this.showValidationBanner.set(false);
    this.history.clear();
  }

  onInvalidSubmit(): void {
    this.showValidationBanner.set(true);
    this.focusNotice.set(null);
    this.formService.markAllTouched();
  }

  onFocusIssue(issue: ValidationIssue): void {
    const result = focusIssueTarget(issue, (path) => this.formService.requestFocus(path));
    if (result.outcome === 'unavailable') {
      this.focusNotice.set(`No editable control is currently available for "${issue.path}".`);
    } else if (result.outcome === 'pending') {
      this.focusNotice.set(`Queued focus for "${result.path}" once visible.`);
    } else {
      this.focusNotice.set(null);
    }
  }

  selectScenario(nextId: string): void {
    const scenario = getInvoiceScenario(nextId);
    this.scenarioId.set(scenario.id);
    this.showValidationBanner.set(nextId === InvoiceScenarioId.ValidationError);
    const engine = this.engineService.getEngine();
    const descending = [...(engine?.getCollectionRows('items') ?? [])]
      .map((row) => row.index)
      .sort((a, b) => b - a);
    this.engineService.batch((dispatch) => {
      for (const index of descending) {
        dispatch({
          type: CommandType.RemoveItem,
          path: 'items',
          index,
          origin: CommandOrigin.System,
        });
      }
      dispatch({
        type: CommandType.SetValue,
        path: 'customerName',
        payload: scenario.customerName,
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.SetValue,
        path: 'customerEmail',
        payload: scenario.customerEmail,
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.SetValue,
        path: 'invoiceDate',
        payload: scenario.invoiceDate,
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.SetValue,
        path: 'discountRate',
        payload: scenario.discountRate,
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.SetValue,
        path: 'taxExempt',
        payload: scenario.taxExempt,
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.SetValue,
        path: 'taxRate',
        payload: scenario.taxRate,
        origin: CommandOrigin.System,
      });
      dispatch({
        type: CommandType.SetValue,
        path: 'notes',
        payload: scenario.notes,
        origin: CommandOrigin.System,
      });
      for (const item of scenario.items) {
        dispatch({
          type: CommandType.AppendItem,
          path: 'items',
          payload: { ...item },
          origin: CommandOrigin.System,
        });
      }
    });
    this.history.clear();
  }

  reset(): void {
    this.isFinalized.set(false);
    this.snapshot.set(null);
    this.showValidationBanner.set(false);
    this.scenarioId.set(InvoiceScenarioId.Standard);
    this.historyCurrentPage.set(0);
    this.engineService.batch((dispatch) => {
      for (const path of [
        'customerName',
        'customerEmail',
        'invoiceDate',
        'discountRate',
        'taxExempt',
        'taxRate',
        'notes',
      ]) {
        dispatch({
          type: CommandType.Reset,
          path,
          payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
          origin: CommandOrigin.System,
        });
      }
      for (const item of this.sampleItems) {
        dispatch({
          type: CommandType.AppendItem,
          path: 'items',
          payload: item,
          origin: CommandOrigin.System,
        });
      }
    });
    this.history.clear();
  }

  async openInPlayground(): Promise<void> {
    const engine = this.engineService.getEngine();
    if (!engine) {
      void this.router.navigate(['/playground']);
      return;
    }
    try {
      const data = toStructuredData(engine, { includeComputed: false });
      const encoded = await encodeSharePayload({
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.Inputs,
        schemaFormat: SchemaFormat.WellTaut,
        preset: PresetId.NativeInvoice,
        schema: this.schema as unknown as Record<string, unknown>,
        data: data as Record<string, unknown>,
      });
      if (encoded.ok) {
        window.location.assign(`/playground${encoded.hash}`);
      } else {
        void this.router.navigate(['/playground']);
      }
    } catch {
      void this.router.navigate(['/playground']);
    }
  }

  prevHistoryPage(): void {
    this.historyCurrentPage.update((page) => Math.max(0, page - 1));
  }

  nextHistoryPage(): void {
    this.historyCurrentPage.update((page) => Math.min(this.historyTotalPages() - 1, page + 1));
  }
}
