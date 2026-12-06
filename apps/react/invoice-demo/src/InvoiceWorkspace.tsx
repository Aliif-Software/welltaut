import {
  CommandOrigin,
  CommandType,
  PrecisionMode,
  ResetMode,
  ResetScope,
  type WtEngine,
} from '@welltaut/core';
import {
  WtField,
  WtForm,
  useWtHistory,
  useWtValidationStatus,
  type UseWtEngineOptions,
  type UseWtEngineResult,
} from '@welltaut/react';
import { useCallback, useRef, useState } from 'react';

import { normalizeInvoiceNumericInput } from '../../../shared/invoice-schema';
import {
  deriveValidationBannerError,
  invoiceCalculationPaths,
} from '../../../shared/invoice-validation';
import { EngineStatePanel } from './components/EngineStatePanel';
import { InvoiceHistoryTable } from './components/InvoiceHistoryTable';
import { InvoiceSummaryPanel } from './components/InvoiceSummaryPanel';
import { LineItemsTable } from './components/LineItemsTable';
import { type FinalizedInvoice, sampleItems, type InvoiceSummary } from './invoice.models';
import { invoiceSchema } from './invoice.schema';

const INVOICE_FORM_OPTIONS: UseWtEngineOptions = {
  engineOptions: { defaultPrecision: PrecisionMode.Decimal },
};

const INVOICE_TEXT_RESOLVER = { numericInput: normalizeInvoiceNumericInput };

const seededEngines = new WeakSet<WtEngine>();

const EDITABLE_RESET_PATHS = [
  'customerName',
  'customerEmail',
  'invoiceDate',
  'discountRate',
  'taxRate',
] as const;

function readSummary(wt: UseWtEngineResult): InvoiceSummary {
  return {
    customerName: String(wt.getValue('customerName') ?? ''),
    invoiceDate: String(wt.getValue('invoiceDate') ?? ''),
    itemCount: Number(wt.getValue('itemCount') ?? 0),
    subtotal: String(wt.getValue('subtotal') ?? ''),
    discountRate: String(wt.getValue('discountRate') ?? ''),
    discountAmount: String(wt.getValue('discountAmount') ?? ''),
    taxableAmount: String(wt.getValue('taxableAmount') ?? ''),
    taxRate: String(wt.getValue('taxRate') ?? ''),
    taxAmount: String(wt.getValue('taxAmount') ?? ''),
    total: String(wt.getValue('total') ?? ''),
  };
}

function clearEngineItems(wt: UseWtEngineResult): void {
  const descending = [...wt.engine.getCollectionRows('items')]
    .map((row) => row.index)
    .sort((a, b) => b - a);
  if (descending.length === 0) return;
  wt.batch((dispatch) => {
    for (const index of descending) {
      dispatch({
        type: CommandType.RemoveItem,
        path: 'items',
        index,
        origin: CommandOrigin.User,
      });
    }
  });
}

function InvoiceWorkspaceBody({
  wt,
  isFinalized,
  showValidationBanner,
  finalizedInvoices,
  snapshot,
  onResetInvoice,
}: {
  wt: UseWtEngineResult;
  isFinalized: boolean;
  showValidationBanner: boolean;
  finalizedInvoices: FinalizedInvoice[];
  snapshot: FinalizedInvoice | null;
  onResetInvoice: (wt: UseWtEngineResult, clearHistory: () => void) => void;
}) {
  const history = useWtHistory(wt.engine);
  const seedOnMountRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || !wt.compiled || seededEngines.has(wt.engine)) return;
      seededEngines.add(wt.engine);
      if (wt.engine.getCollectionRows('items').length === 0) {
        wt.batch((dispatch) => {
          for (const item of sampleItems) {
            dispatch({
              type: CommandType.AppendItem,
              path: 'items',
              payload: item,
              origin: CommandOrigin.System,
            });
          }
        });
        history.clear();
      }
    },
    [history, wt],
  );

  const calculation = useWtValidationStatus(
    wt.validation,
    invoiceCalculationPaths(wt.engine.getCollectionRows('items')),
  );
  const formValidation = useWtValidationStatus(wt.validation);
  const validationError = showValidationBanner
    ? deriveValidationBannerError({
        validations: formValidation.results,
        state: wt.snapshot,
        isVisible: (path) => wt.visibility[path] !== false,
      })
    : null;

  const amountsReady = isFinalized || calculation.ready;
  const values = readSummary(wt);
  const summary = isFinalized && snapshot ? snapshot : values;
  const displayedEngineState: Record<string, unknown> =
    isFinalized && snapshot
      ? Object.fromEntries(
          Object.entries(snapshot).map(([key, value]) => [key, { kind: 'value', value }]),
        )
      : wt.snapshot;
  const discountVisible = wt.visibility['discountRate'] !== false;
  const showDiscount = isFinalized
    ? summary.discountAmount !== '' && summary.discountAmount !== '0'
    : discountVisible;

  return (
    <div ref={seedOnMountRef}>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-foreground tracking-tight">Invoice</h1>
          <p className="text-sm text-muted mt-1">
            {isFinalized
              ? 'Invoice finalized. Create a new one below.'
              : 'Complete the form to generate an invoice (shared AuthoringSchema v' +
                (wt.schemaVersion ?? invoiceSchema.version) +
                ').'}
          </p>
        </div>
        {!isFinalized ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!history.canUndo}
              onClick={() => history.undo()}
              className="h-8 px-3 text-xs font-medium border border-line rounded-md bg-surface text-foreground disabled:opacity-40"
            >
              Undo
            </button>
            <button
              type="button"
              disabled={!history.canRedo}
              onClick={() => history.redo()}
              className="h-8 px-3 text-xs font-medium border border-line rounded-md bg-surface text-foreground disabled:opacity-40"
            >
              Redo
            </button>
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-8">
        <div className="xl:col-span-2 space-y-8">
          {!isFinalized ? (
            <>
              <section className="bg-surface border border-line rounded-lg p-5">
                <h2 className="text-sm font-semibold text-foreground mb-4">Customer</h2>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                  <WtField path="customerName" />
                  <WtField path="customerEmail" />
                  <WtField path="invoiceDate" />
                </div>
              </section>

              {discountVisible ? (
                <section className="bg-surface border border-line rounded-lg p-5">
                  <h2 className="text-sm font-semibold text-foreground mb-3">
                    Volume Discount Unlocked (Subtotal &gt; $1,000)
                  </h2>
                  <div className="max-w-xs">
                    <WtField path="discountRate" />
                  </div>
                </section>
              ) : null}

              <LineItemsTable engine={wt.engine} onClearAll={() => clearEngineItems(wt)} />
            </>
          ) : null}

          <InvoiceHistoryTable
            invoices={finalizedInvoices}
            isFinalized={isFinalized}
            onNewInvoice={() => onResetInvoice(wt, history.clear)}
          />
        </div>

        <aside className="xl:col-span-1">
          <div className="xl:sticky xl:top-20 space-y-8">
            <InvoiceSummaryPanel
              summary={summary}
              amountsReady={amountsReady}
              showDiscount={showDiscount}
              isFinalized={isFinalized}
              validationError={validationError}
            />
            <EngineStatePanel state={displayedEngineState} version={wt.schemaVersion} />
          </div>
        </aside>
      </div>
    </div>
  );
}

export function InvoiceWorkspace() {
  const nextIdRef = useRef(1);
  const [isFinalized, setIsFinalized] = useState(false);
  const [showValidationBanner, setShowValidationBanner] = useState(false);
  const [finalizedInvoices, setFinalizedInvoices] = useState<FinalizedInvoice[]>([]);
  const [snapshot, setSnapshot] = useState<FinalizedInvoice | null>(null);

  const handleValidSubmit = useCallback((api: UseWtEngineResult) => {
    setShowValidationBanner(false);
    const record: FinalizedInvoice = {
      id: nextIdRef.current++,
      ...readSummary(api),
      finalizedAt: new Date().toLocaleTimeString(),
    };
    setFinalizedInvoices((prev) => [record, ...prev]);
    setSnapshot(record);
    setIsFinalized(true);
    clearEngineItems(api);
  }, []);

  const handleInvalidSubmit = useCallback(() => {
    setShowValidationBanner(true);
  }, []);

  const resetInvoice = useCallback((api: UseWtEngineResult, clearHistory: () => void) => {
    setIsFinalized(false);
    setSnapshot(null);
    setShowValidationBanner(false);
    api.batch((dispatch) => {
      for (const path of EDITABLE_RESET_PATHS) {
        dispatch({
          type: CommandType.Reset,
          path,
          payload: { scope: ResetScope.Path, mode: ResetMode.ToSchemaDefault },
          origin: CommandOrigin.System,
        });
      }
      for (const item of sampleItems) {
        dispatch({
          type: CommandType.AppendItem,
          path: 'items',
          payload: item,
          origin: CommandOrigin.System,
        });
      }
    });
    clearHistory();
  }, []);

  return (
    <WtForm
      schema={invoiceSchema}
      options={INVOICE_FORM_OPTIONS}
      textResolver={INVOICE_TEXT_RESOLVER}
      onValidSubmit={handleValidSubmit}
      onInvalidSubmit={handleInvalidSubmit}
    >
      {(wt) => (
        <InvoiceWorkspaceBody
          wt={wt}
          isFinalized={isFinalized}
          showValidationBanner={showValidationBanner}
          finalizedInvoices={finalizedInvoices}
          snapshot={snapshot}
          onResetInvoice={resetInvoice}
        />
      )}
    </WtForm>
  );
}
