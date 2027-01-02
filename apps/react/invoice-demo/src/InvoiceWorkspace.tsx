import {
  CommandOrigin,
  CommandType,
  importStructuredData,
  PrecisionMode,
  ResetMode,
  ResetScope,
  toStructuredData,
  type ValidationIssue,
  type WtEngine,
} from '@welltaut/core';
import {
  WtField,
  WtForm,
  useWtFormContext,
  useWtHistory,
  useWtValidationStatus,
  type UseWtEngineOptions,
  type UseWtEngineResult,
} from '@welltaut/react';
import { useCallback, useMemo, useRef, useState } from 'react';

import {
  getInvoiceScenario,
  INVOICE_SCENARIOS,
  InvoiceScenarioId,
  type InvoiceScenario,
} from '../../../shared/invoice-scenarios';
import { normalizeInvoiceNumericInput } from '../../../shared/invoice-schema';
import { deriveValidationBannerError, invoiceCalculationPaths } from '../../../shared/invoice-validation';
import { focusIssueTarget } from '../../../shared/issue-focus';
import { SHARE_PAYLOAD_VERSION, SchemaFormat, ShareMode } from '../../../shared/playground/constants';
import { encodeSharePayload } from '../../../shared/playground/share';
import type { DemoProps } from '../../../site/src/demos/contract';
import { EngineStatePanel } from './components/EngineStatePanel';
import { InvoiceHistoryTable } from './components/InvoiceHistoryTable';
import { InvoiceSummaryPanel } from './components/InvoiceSummaryPanel';
import { LineItemsTable } from './components/LineItemsTable';
import { SelectMenu } from './components/SelectMenu';
import { type FinalizedInvoice, sampleItems, type InvoiceSummary } from './invoice.models';
import { invoiceSchema } from './invoice.schema';

const DEFAULT_PLAYGROUND_URL = 'https://welltaut.aliif.dev/playground';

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
  'taxExempt',
  'taxRate',
  'notes',
] as const;

function applyScenarioToEngine(wt: UseWtEngineResult, scenario: InvoiceScenario, clearHistory: () => void): void {
  const descending = [...wt.engine.getCollectionRows('items')].map((row) => row.index).sort((a, b) => b - a);
  wt.batch((dispatch) => {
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
  clearHistory();
}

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
  const descending = [...wt.engine.getCollectionRows('items')].map((row) => row.index).sort((a, b) => b - a);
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
  renderTools,
  isFinalized,
  showValidationBanner,
  finalizedInvoices,
  snapshot,
  scenarioId,
  playgroundUrl,
  onSelectScenario,
  onDuplicateInvoice,
  onResetInvoice,
}: {
  wt: UseWtEngineResult;
  renderTools?: DemoProps['renderTools'];
  isFinalized: boolean;
  showValidationBanner: boolean;
  finalizedInvoices: FinalizedInvoice[];
  snapshot: FinalizedInvoice | null;
  scenarioId: string;
  playgroundUrl: string;
  onSelectScenario: (id: string, clear: () => void, wt: UseWtEngineResult) => void;
  onDuplicateInvoice: (invoice: FinalizedInvoice, wt: UseWtEngineResult, clearHistory: () => void) => void;
  onResetInvoice: (wt: UseWtEngineResult, clearHistory: () => void) => void;
}) {
  const history = useWtHistory(wt.engine);
  const formCtx = useWtFormContext();
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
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
      ? Object.fromEntries(Object.entries(snapshot).map(([key, value]) => [key, { kind: 'value', value }]))
      : wt.snapshot;
  const discountVisible = wt.visibility['discountRate'] !== false;
  const taxRateVisible = wt.visibility['taxRate'] !== false;
  const showDiscount = isFinalized ? summary.discountAmount !== '' && summary.discountAmount !== '0' : discountVisible;
  const activeScenario = getInvoiceScenario(scenarioId);

  return (
    <div ref={seedOnMountRef}>
      {wt.compiled && renderTools?.(wt.engine, wt.validation)}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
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
          <div className="flex flex-wrap items-center gap-2">
            <SelectMenu
              ariaLabel="Load invoice scenario"
              testId="invoice-scenario-selector"
              value={scenarioId}
              options={INVOICE_SCENARIOS.map((s) => ({ value: s.id, label: s.name }))}
              onChange={(nextId) => onSelectScenario(nextId, history.clear, wt)}
              className="min-w-[220px]"
            />
            <button
              type="button"
              disabled={!history.canUndo}
              onClick={() => history.undo()}
              className="cursor-pointer h-8 px-3 text-xs font-medium border border-line rounded-md bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              Undo
            </button>
            <button
              type="button"
              disabled={!history.canRedo}
              onClick={() => history.redo()}
              className="cursor-pointer h-8 px-3 text-xs font-medium border border-line rounded-md bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
            >
              Redo
            </button>
            <button
              type="button"
              onClick={() => {
                void (async () => {
                  try {
                    const data = toStructuredData(wt.engine, { includeComputed: false });
                    const encoded = await encodeSharePayload({
                      v: SHARE_PAYLOAD_VERSION,
                      mode: ShareMode.Inputs,
                      schemaFormat: SchemaFormat.WellTaut,
                      schema: invoiceSchema,
                      data: data as Record<string, unknown>,
                    });
                    window.location.assign(encoded.ok ? `${playgroundUrl}${encoded.hash}` : playgroundUrl);
                  } catch {
                    window.location.assign(playgroundUrl);
                  }
                })();
              }}
              className="cursor-pointer inline-flex h-8 items-center rounded-md border border-line bg-surface px-3 text-xs font-medium text-foreground hover:border-brand hover:bg-brand-soft transition-colors"
            >
              Open in Playground
            </button>
          </div>
        ) : null}
      </div>

      {!isFinalized ? (
        <div className="mb-6 grid grid-cols-2 gap-6 sm:grid-cols-4">
          <div className="rounded-lg border border-line bg-surface px-4 py-3">
            <div className="text-xs font-medium text-muted">Items</div>
            <div className="mt-0.5 text-lg font-semibold font-mono text-foreground">
              {wt.engine.getCollectionRows('items').length}
            </div>
          </div>
          <div className="rounded-lg border border-line bg-surface px-4 py-3">
            <div className="text-xs font-medium text-muted">Tax Mode</div>
            <div className="mt-0.5 text-sm font-semibold text-foreground">
              {taxRateVisible ? 'Taxable' : 'Tax Exempt'}
            </div>
          </div>
          <div className="rounded-lg border border-line bg-surface px-4 py-3">
            <div className="text-xs font-medium text-muted">Status</div>
            <div className={`mt-0.5 text-sm font-semibold ${formValidation.ready ? 'text-ok' : 'text-danger'}`}>
              {formValidation.ready ? 'Valid' : 'Needs Review'}
            </div>
          </div>
          <div className="rounded-lg border border-line bg-surface px-4 py-3">
            <div className="text-xs font-medium text-muted">Active Scenario</div>
            <div className="mt-0.5 truncate text-xs font-medium text-foreground">{activeScenario.description}</div>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        <div className="xl:col-span-2 flex flex-col gap-6">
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

              <section className="bg-surface border border-line rounded-lg p-5 space-y-4">
                <h2 className="text-sm font-semibold text-foreground">Pricing &amp; Tax</h2>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 items-start">
                  <WtField path="taxExempt" />
                  {taxRateVisible ? <WtField path="taxRate" /> : null}
                  {discountVisible ? <WtField path="discountRate" /> : null}
                </div>
              </section>

              <LineItemsTable engine={wt.engine} onClearAll={() => clearEngineItems(wt)} />

              <section className="bg-surface border border-line rounded-lg p-5">
                <h2 className="text-sm font-semibold text-foreground mb-4">Notes &amp; Terms</h2>
                <WtField path="notes" />
              </section>
            </>
          ) : null}

          <InvoiceHistoryTable
            invoices={finalizedInvoices}
            isFinalized={isFinalized}
            onNewInvoice={() => onResetInvoice(wt, history.clear)}
            onDuplicate={(invoice) => onDuplicateInvoice(invoice, wt, history.clear)}
          />
        </div>

        <aside className="xl:col-span-1">
          <div className="xl:sticky xl:top-20 flex flex-col gap-6">
            <InvoiceSummaryPanel
              summary={summary}
              amountsReady={amountsReady}
              showDiscount={showDiscount}
              isFinalized={isFinalized}
              validationError={validationError}
              issues={showValidationBanner ? formValidation.issues : []}
              focusNotice={focusNotice}
              onFocusIssue={(issue: ValidationIssue) => {
                if (!formCtx) return;
                const result = focusIssueTarget(issue, formCtx.requestFocus);
                if (result.outcome === 'unavailable') {
                  setFocusNotice(`No editable control is currently available for "${issue.path}".`);
                } else if (result.outcome === 'pending') {
                  setFocusNotice(`Queued focus for "${result.path}" once visible.`);
                } else {
                  setFocusNotice(null);
                }
              }}
            />
            <EngineStatePanel
              engine={isFinalized ? undefined : wt.engine}
              state={displayedEngineState}
              version={wt.schemaVersion}
            />
          </div>
        </aside>
      </div>
    </div>
  );
}

export type InvoiceWorkspaceProps = Pick<DemoProps, 'playgroundUrl' | 'renderTools' | 'onTrace'>;

export function InvoiceWorkspace({
  playgroundUrl = DEFAULT_PLAYGROUND_URL,
  renderTools,
  onTrace,
}: InvoiceWorkspaceProps = {}) {
  const options = useMemo(
    () =>
      onTrace
        ? { ...INVOICE_FORM_OPTIONS, engineOptions: { ...INVOICE_FORM_OPTIONS.engineOptions, onTrace } }
        : INVOICE_FORM_OPTIONS,
    [onTrace],
  );
  const nextIdRef = useRef(1);
  const [isFinalized, setIsFinalized] = useState(false);
  const [showValidationBanner, setShowValidationBanner] = useState(false);
  const [finalizedInvoices, setFinalizedInvoices] = useState<FinalizedInvoice[]>([]);
  const [snapshot, setSnapshot] = useState<FinalizedInvoice | null>(null);
  const [scenarioId, setScenarioId] = useState<string>(InvoiceScenarioId.Standard);

  const handleSelectScenario = useCallback((nextId: string, clearHistory: () => void, api: UseWtEngineResult) => {
    const scenario = getInvoiceScenario(nextId);
    setScenarioId(scenario.id);
    setShowValidationBanner(nextId === InvoiceScenarioId.ValidationError);
    applyScenarioToEngine(api, scenario, clearHistory);
  }, []);

  const handleValidSubmit = useCallback((api: UseWtEngineResult) => {
    setShowValidationBanner(false);
    const draft = toStructuredData(api.engine, { includeComputed: false });
    const record: FinalizedInvoice = {
      id: nextIdRef.current++,
      ...readSummary(api),
      finalizedAt: new Date().toLocaleTimeString(),
      draft: { ...draft },
    };
    setFinalizedInvoices((prev) => [record, ...prev]);
    setSnapshot(record);
    setIsFinalized(true);
    clearEngineItems(api);
  }, []);

  const handleDuplicateInvoice = useCallback(
    (invoice: FinalizedInvoice, api: UseWtEngineResult, clearHistory: () => void) => {
      importStructuredData(api.engine, invoice.draft, { mode: 'replace' });
      setIsFinalized(false);
      setSnapshot(null);
      setShowValidationBanner(false);
      clearHistory();
    },
    [],
  );

  const handleInvalidSubmit = useCallback(() => {
    setShowValidationBanner(true);
  }, []);

  const resetInvoice = useCallback((api: UseWtEngineResult, clearHistory: () => void) => {
    setIsFinalized(false);
    setSnapshot(null);
    setShowValidationBanner(false);
    setScenarioId(InvoiceScenarioId.Standard);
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
      options={options}
      textResolver={INVOICE_TEXT_RESOLVER}
      onValidSubmit={handleValidSubmit}
      onInvalidSubmit={handleInvalidSubmit}
    >
      {(wt) => (
        <InvoiceWorkspaceBody
          wt={wt}
          renderTools={renderTools}
          isFinalized={isFinalized}
          showValidationBanner={showValidationBanner}
          finalizedInvoices={finalizedInvoices}
          snapshot={snapshot}
          scenarioId={scenarioId}
          playgroundUrl={playgroundUrl}
          onSelectScenario={handleSelectScenario}
          onDuplicateInvoice={handleDuplicateInvoice}
          onResetInvoice={resetInvoice}
        />
      )}
    </WtForm>
  );
}
