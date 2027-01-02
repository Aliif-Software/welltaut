import { PrecisionMode } from '@welltaut/core';
import { type CSSProperties, useMemo, useState } from 'react';

import {
  BillingCycle,
  COMPUTED_NODE_COUNT,
  createQuoteSession,
  getNodeSpec,
  GRAPH_HEIGHT,
  GRAPH_WIDTH,
  isValidDecimalInput,
  NODE_WIDTH,
  QUOTE_COLUMNS,
  QUOTE_EDGES,
  QUOTE_NODES,
  type QuoteInputId,
  type QuoteNodeId,
  type QuoteNodeSpec,
  type QuoteSnapshot,
} from './quote-graph';

type DraftState = {
  unitPrice: string;
  seats: string;
  couponPct: string;
  taxRate: string;
};

type QuoteSession = ReturnType<typeof createQuoteSession>;

// Retain one lightweight engine instance across client navigation so returning
// to "/" is immediate and needs no cleanup effect.
let sharedSession: QuoteSession | undefined;
function getQuoteSession(): QuoteSession {
  sharedSession ??= createQuoteSession();
  return sharedSession;
}

function draftFromSnapshot(snapshot: QuoteSnapshot): DraftState {
  return {
    unitPrice: snapshot.inputs.unitPrice,
    seats: String(snapshot.inputs.seats),
    couponPct: snapshot.inputs.couponPct,
    taxRate: snapshot.inputs.taxRate,
  };
}

export function QuoteGraph() {
  const session = useMemo(() => getQuoteSession(), []);
  const [snapshot, setSnapshot] = useState<QuoteSnapshot>(() => session.initial());
  const [drafts, setDrafts] = useState<DraftState>(() => draftFromSnapshot(session.initial()));
  const [selectedId, setSelectedId] = useState<QuoteNodeId>('tax');
  const [inputError, setInputError] = useState<string | null>(null);

  const changedSet = useMemo(() => new Set(snapshot.changedNodes), [snapshot.changedNodes]);
  const activeEdgeSet = useMemo(() => new Set(snapshot.activeEdges), [snapshot.activeEdges]);
  const selectedSpec = getNodeSpec(selectedId);
  const selectedCell = snapshot.cells[selectedId];

  function commitDecimal(field: 'unitPrice' | 'couponPct' | 'taxRate', raw: string) {
    setDrafts((prev) => ({ ...prev, [field]: raw }));
    const trimmed = raw.trim();
    if (!isValidDecimalInput(trimmed)) {
      setInputError(`Enter a non-negative decimal number for ${field}.`);
      return;
    }
    try {
      const next = session.edit(field, trimmed);
      setInputError(null);
      setSelectedId(field);
      setSnapshot(next);
    } catch (error) {
      setInputError(error instanceof Error ? error.message : `Invalid decimal value for ${field}.`);
    }
  }

  function commitSeats(raw: string) {
    setDrafts((prev) => ({ ...prev, seats: raw }));
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      setInputError('Enter a non-negative integer for seats.');
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isSafeInteger(parsed) || parsed > 100000) {
      setInputError('Enter a seat count between 0 and 100000.');
      return;
    }
    setInputError(null);
    setSelectedId('seats');
    setSnapshot(session.edit('seats', parsed));
  }

  function selectBillingCycle(cycle: BillingCycle) {
    setSelectedId('billingCycle');
    if (snapshot.inputs.billingCycle === cycle) return;
    setInputError(null);
    setSnapshot(session.edit('billingCycle', cycle));
  }

  function handleReset() {
    const next = session.reset();
    setSnapshot(next);
    setDrafts(draftFromSnapshot(next));
    setInputError(null);
    setSelectedId('tax');
  }

  function renderInputControl(spec: QuoteNodeSpec) {
    const id = spec.id as QuoteInputId;
    if (id === 'billingCycle') {
      return (
        <div
          role="group"
          aria-label="billingCycle"
          className="mt-1 grid grid-cols-2 rounded border border-line bg-inset p-0.5 text-xs font-medium"
        >
          {(
            [
              [BillingCycle.Monthly, 'Monthly'],
              [BillingCycle.Annual, 'Annual'],
            ] as const
          ).map(([cycle, label]) => {
            const active = snapshot.inputs.billingCycle === cycle;
            return (
              <button
                key={cycle}
                type="button"
                aria-pressed={active}
                onClick={() => selectBillingCycle(cycle)}
                className={`h-6 cursor-pointer rounded-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-brand-text ${
                  active ? 'bg-brand text-on-brand' : 'text-dim hover:bg-surface-hover hover:text-foreground'
                }`}
              >
                {label}
              </button>
            );
          })}
        </div>
      );
    }
    if (id === 'seats') {
      return (
        <div className="mt-1 flex items-center gap-1">
          <button
            type="button"
            aria-label="Decrease seats"
            onClick={() => commitSeats(String(Math.max(0, snapshot.inputs.seats - 1)))}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-line bg-surface text-xs font-medium text-foreground hover:bg-surface-hover"
          >
            -
          </button>
          <input
            type="text"
            inputMode="numeric"
            aria-label="seats"
            value={drafts.seats}
            onChange={(event) => commitSeats(event.target.value)}
            className="h-7 w-full min-w-0 rounded border px-2 font-mono text-xs tabular-nums"
          />
          <button
            type="button"
            aria-label="Increase seats"
            onClick={() => commitSeats(String(snapshot.inputs.seats + 1))}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded border border-line bg-surface text-xs font-medium text-foreground hover:bg-surface-hover"
          >
            +
          </button>
        </div>
      );
    }
    const draftValue = drafts[id];
    return (
      <input
        type="text"
        inputMode="decimal"
        aria-label={id}
        value={draftValue}
        onChange={(event) => commitDecimal(id, event.target.value)}
        className="mt-1 h-7 w-full min-w-0 rounded border px-2 font-mono text-xs tabular-nums"
      />
    );
  }

  function renderNode(spec: QuoteNodeSpec) {
    const cell = snapshot.cells[spec.id];
    const isChanged = changedSet.has(spec.id) && spec.id !== snapshot.lastEdited;
    const isLastEdited = spec.id === snapshot.lastEdited;
    const isSelected = spec.id === selectedId;
    const hasError = cell.errorCode !== null;

    let borderClass = 'border-line';
    let bgClass = 'bg-surface';
    if (hasError) {
      borderClass = 'border-danger';
      bgClass = 'bg-danger-soft';
    } else if (isChanged) {
      borderClass = 'border-ok';
      bgClass = 'bg-ok-soft';
    } else if (isLastEdited || isSelected) {
      borderClass = 'border-line-hover';
      bgClass = spec.role === 'input' ? 'bg-surface' : 'bg-inset';
    } else if (spec.role === 'visibility' && !cell.visible) {
      borderClass = 'border-dashed border-line';
      bgClass = 'bg-inset';
    }

    const pulseClass = isChanged ? 'wt-node-flash' : '';
    const positionStyle = {
      '--wt-x': `${(spec.x / GRAPH_WIDTH) * 100}%`,
      '--wt-y': `${(spec.y / GRAPH_HEIGHT) * 100}%`,
      '--wt-w': `${(NODE_WIDTH / GRAPH_WIDTH) * 100}%`,
      '--wt-h': `${(spec.height / GRAPH_HEIGHT) * 100}%`,
    } as CSSProperties;
    const positionClass =
      'relative lg:absolute lg:left-[var(--wt-x)] lg:top-[var(--wt-y)] lg:w-[var(--wt-w)] lg:h-[var(--wt-h)]';

    if (spec.role === 'input') {
      return (
        <div
          key={spec.id}
          data-node-id={spec.id}
          data-recomputed={isChanged ? 'true' : 'false'}
          onClick={() => setSelectedId(spec.id)}
          style={positionStyle}
          className={`${positionClass} flex flex-col justify-center rounded-md border px-2.5 py-2 ${borderClass} ${bgClass}`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-[12px] font-medium text-code-key">{spec.label}</span>
            {spec.precision === PrecisionMode.Decimal ? (
              <span className="text-[12px] text-muted">dec</span>
            ) : spec.id === 'billingCycle' ? (
              <span className="shrink-0 text-[12px] text-muted">yr −15%</span>
            ) : null}
          </div>
          {renderInputControl(spec)}
        </div>
      );
    }

    return (
      <button
        key={isChanged ? `${spec.id}-${snapshot.editSeq}` : spec.id}
        type="button"
        data-node-id={spec.id}
        data-recomputed={isChanged ? 'true' : 'false'}
        aria-pressed={isSelected}
        onClick={() => setSelectedId(spec.id)}
        style={positionStyle}
        className={`${positionClass} flex flex-col justify-center rounded-md border px-3 py-2 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground ${borderClass} ${bgClass} ${pulseClass}`}
      >
        <div className="flex w-full items-center justify-between gap-2">
          <span className="truncate font-mono text-[12px] font-medium text-foreground">{spec.label}</span>
          {isChanged ? (
            <span className="text-[12px] font-medium text-ok">updated</span>
          ) : spec.role === 'visibility' ? (
            <span className="text-[12px] text-muted">{cell.visible ? 'shown' : 'hidden'}</span>
          ) : null}
        </div>
        <span
          className={`mt-1 truncate font-mono text-sm font-semibold tabular-nums ${
            hasError ? 'text-danger' : spec.role === 'visibility' && !cell.visible ? 'text-muted' : 'text-foreground'
          }`}
        >
          {cell.display}
        </span>
      </button>
    );
  }

  const statusText = snapshot.lastEdited
    ? `Edited ${snapshot.lastEdited}: ${snapshot.computedChangedCount} of ${COMPUTED_NODE_COUNT} computed fields updated.`
    : 'Edit any input to trace which dependent rules recompute.';

  return (
    <section aria-label="Interactive quote calculation graph" className="rounded-lg border border-line bg-surface">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3 sm:px-5">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">Live quote graph</h2>
          <p aria-live="polite" className="text-xs text-muted">
            {statusText}
          </p>
        </div>
        <div className="flex items-center gap-3">
          {snapshot.lastEdited ? (
            <span className="hidden items-center gap-1.5 text-xs text-muted sm:inline-flex">
              <span className="inline-block h-2 w-2 rounded-full bg-ok" aria-hidden="true" />
              Recomputed
            </span>
          ) : null}
          <button
            type="button"
            onClick={handleReset}
            className="rounded-md border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover"
          >
            Reset
          </button>
        </div>
      </div>

      {inputError ? (
        <p role="alert" className="border-b border-line bg-danger-soft px-4 py-2 text-xs text-danger sm:px-5">
          {inputError}
        </p>
      ) : null}

      {/* Single DOM tree: stacked grid on mobile/tablet, positioned DAG on desktop */}
      <div className="overflow-x-auto px-3 py-4">
        <div
          style={{ '--wt-aspect': `${GRAPH_WIDTH} / ${GRAPH_HEIGHT}` } as CSSProperties}
          className="relative mx-auto grid w-full max-w-[1116px] grid-cols-1 gap-4 p-1 sm:grid-cols-2 lg:block lg:aspect-[var(--wt-aspect)] lg:p-0"
        >
          <svg
            viewBox={`0 0 ${GRAPH_WIDTH} ${GRAPH_HEIGHT}`}
            className="pointer-events-none hidden lg:block absolute inset-0 h-full w-full"
            aria-hidden="true"
          >
            {/* Render idle connectors first so active recomputed paths sit cleanly on top. */}
            {QUOTE_EDGES.filter((edge) => !activeEdgeSet.has(edge.id)).map((edge) => (
              <path
                key={edge.id}
                d={edge.d}
                fill="none"
                className="wt-edge-idle"
                strokeWidth={1.25}
                strokeLinecap="round"
              />
            ))}
            {QUOTE_EDGES.filter((edge) => activeEdgeSet.has(edge.id)).map((edge) => (
              <path
                key={`${edge.id}-${snapshot.editSeq}`}
                d={edge.d}
                fill="none"
                className="wt-edge-active"
                strokeWidth={2.25}
                strokeLinecap="round"
              />
            ))}
          </svg>

          {QUOTE_COLUMNS.map((column) => (
            <div key={column.id} className="space-y-2 lg:contents">
              <h3
                style={
                  {
                    '--wt-x': `${(column.x / GRAPH_WIDTH) * 100}%`,
                    '--wt-y': `${(10 / GRAPH_HEIGHT) * 100}%`,
                    '--wt-w': `${(NODE_WIDTH / GRAPH_WIDTH) * 100}%`,
                  } as CSSProperties
                }
                className="text-xs font-medium text-muted lg:absolute lg:left-[var(--wt-x)] lg:top-[var(--wt-y)] lg:w-[var(--wt-w)]"
              >
                {column.label}
              </h3>
              <div className="flex flex-col gap-2 lg:contents">
                {QUOTE_NODES.filter((node) => node.column === column.id).map((spec) => renderNode(spec))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Rule inspector footer */}
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-line bg-inset px-4 py-3 text-xs sm:px-5">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 min-w-0">
          <span className="font-mono font-semibold text-foreground">{selectedSpec.label}</span>
          {selectedSpec.formula ? (
            <code className="font-mono text-dim">{`= ${selectedSpec.formula}`}</code>
          ) : (
            <span className="text-muted">input field</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted">
          <span>
            Precision: <strong className="font-mono font-medium text-foreground">{selectedSpec.precision}</strong>
          </span>
          {selectedSpec.dependsOn.length > 0 ? (
            <span>
              Reads: <span className="font-mono text-dim">{selectedSpec.dependsOn.join(', ')}</span>
            </span>
          ) : null}
          <span>
            Value:{' '}
            <strong
              className={`font-mono font-medium tabular-nums ${selectedCell.errorCode ? 'text-danger' : 'text-foreground'}`}
            >
              {selectedCell.raw}
            </strong>
          </span>
        </div>
      </div>
    </section>
  );
}
