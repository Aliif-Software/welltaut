import { type FieldExplanation, toStructuredData, type WtEngine } from '@welltaut/core';
import { useState } from 'react';

import { CodeEditor } from './CodeEditor';
import { SelectMenu } from './SelectMenu';

export interface InspectorPanelProps {
  readonly engine: WtEngine;
  readonly compiled: boolean;
  readonly fieldPaths: readonly string[];
  readonly selectedPath: string;
  readonly onSelectPath: (path: string) => void;
}

function formatValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function InspectorPanel({
  engine,
  compiled,
  fieldPaths,
  selectedPath,
  onSelectPath,
}: InspectorPanelProps) {
  const [filterText, setFilterText] = useState('');

  let structuredJson = '{}';
  let structuredError: string | null = null;
  if (compiled) {
    try {
      structuredJson = JSON.stringify(toStructuredData(engine), null, 2);
    } catch (error) {
      structuredError = error instanceof Error ? error.message : 'Unable to export structured data';
    }
  }

  let explanation: FieldExplanation | null = null;
  if (compiled && selectedPath) {
    try {
      explanation = engine.explain(selectedPath);
    } catch {
      explanation = null;
    }
  }

  const blackboardKeys = compiled ? Object.keys(engine.getBlackboard().snapshot()) : [];
  const allPaths = Array.from(new Set([...fieldPaths, ...blackboardKeys])).sort();
  const normalizedFilter = filterText.trim().toLowerCase();
  const filteredPaths = normalizedFilter
    ? allPaths.filter((path) => path.toLowerCase().includes(normalizedFilter))
    : allPaths;

  const computedShortcuts = allPaths
    .filter((path) => {
      if (!compiled || path.includes('[')) return false;
      try {
        return Boolean(engine.explain(path).rule);
      } catch {
        return false;
      }
    })
    .slice(0, 6);

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-foreground">
            State (`toStructuredData()` including computed)
          </h3>
          <span className="text-xs font-mono text-muted">read-only</span>
        </div>
        {structuredError ? (
          <div className="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger">
            {structuredError}
          </div>
        ) : (
          <div className="h-60 overflow-hidden">
            <CodeEditor
              value={structuredJson}
              readOnly
              ariaLabel="Evaluated structured data"
              testId="inspect-structured-json"
            />
          </div>
        )}
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold text-foreground">Field `explain(path)` Inspector</h3>
          <span className="text-xs font-mono text-muted">
            {filteredPaths.length} / {allPaths.length} paths
          </span>
        </div>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            type="search"
            aria-label="Filter field paths"
            value={filterText}
            onChange={(event) => setFilterText(event.target.value)}
            placeholder="Filter paths (e.g. total, items[0])"
            className="w-full rounded border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted focus:border-brand"
          />
          <SelectMenu
            ariaLabel="Select field to inspect"
            testId="inspect-field-select"
            value={selectedPath}
            options={filteredPaths.map((path) => ({ value: path, label: path }))}
            onChange={onSelectPath}
            mono
            className="w-full"
          />
        </div>

        {computedShortcuts.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted">Computed:</span>
            {computedShortcuts.map((path) => {
              const active = path === selectedPath;
              return (
                <button
                  key={path}
                  type="button"
                  data-testid={`inspect-field-${path}`}
                  onClick={() => onSelectPath(path)}
                  className={`cursor-pointer rounded border px-2 py-0.5 font-mono text-xs transition-colors ${
                    active
                      ? 'border-brand bg-brand text-on-brand font-semibold'
                      : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                  }`}
                >
                  {path}
                </button>
              );
            })}
          </div>
        ) : null}

        {explanation ? (
          <div
            data-testid="explain-panel"
            className="rounded border border-line bg-page p-3 space-y-2 text-xs"
          >
            <div className="flex items-center justify-between border-b border-line pb-1.5">
              <span className="font-mono font-semibold text-foreground">{explanation.path}</span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-xs ${
                  explanation.visible
                    ? 'border-brand bg-brand-soft text-foreground font-semibold'
                    : 'border-line bg-surface-hover text-foreground'
                }`}
              >
                visible: {String(explanation.visible)}
              </span>
            </div>

            <dl className="grid grid-cols-[110px_1fr] gap-x-2 gap-y-1.5">
              <dt className="text-muted">value</dt>
              <dd className="font-mono text-foreground break-all">
                {formatValue(explanation.value)}
              </dd>

              <dt className="text-muted">rule</dt>
              <dd className="font-mono text-foreground break-all">
                {explanation.rule ?? <span className="text-muted">none (input field)</span>}
              </dd>

              <dt className="text-muted">visibilityRule</dt>
              <dd className="font-mono text-foreground break-all">
                {explanation.visibilityRule ?? <span className="text-muted">always visible</span>}
              </dd>

              <dt className="text-muted">dependencies</dt>
              <dd className="font-mono text-foreground">
                {explanation.dependencies.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {explanation.dependencies.map((dep) => (
                      <button
                        key={dep}
                        type="button"
                        onClick={() => onSelectPath(dep)}
                        className="cursor-pointer rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-foreground hover:border-brand hover:bg-brand-soft"
                      >
                        {dep}
                      </button>
                    ))}
                  </div>
                ) : (
                  'none'
                )}
              </dd>

              <dt className="text-muted">dependents</dt>
              <dd className="font-mono text-foreground">
                {explanation.dependents.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {explanation.dependents.map((dep) => (
                      <button
                        key={dep}
                        type="button"
                        onClick={() => onSelectPath(dep)}
                        className="cursor-pointer rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-foreground hover:border-brand hover:bg-brand-soft"
                      >
                        {dep}
                      </button>
                    ))}
                  </div>
                ) : (
                  'none'
                )}
              </dd>

              <dt className="text-muted">errors</dt>
              <dd className="font-mono text-foreground">
                {explanation.error ? (
                  <span className="text-danger">
                    {explanation.error.code}: {explanation.error.message}
                  </span>
                ) : (
                  <span className="text-ok">none</span>
                )}
              </dd>

              <dt className="text-muted">validations</dt>
              <dd className="space-y-1">
                {explanation.validations.length === 0 ? (
                  <span className="font-mono text-muted">none</span>
                ) : (
                  explanation.validations.map((rule, idx) => (
                    <div
                      key={`${rule.rule}-${idx}`}
                      className="rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
                    >
                      <span className="text-foreground">{rule.rule}</span>
                      <span className="ml-2 text-muted">{rule.message}</span>
                    </div>
                  ))
                )}
              </dd>
            </dl>
          </div>
        ) : (
          <p className="text-xs text-muted">Select a field above to inspect its explanation.</p>
        )}
      </section>
    </div>
  );
}
