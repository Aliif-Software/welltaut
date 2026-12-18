import { type FieldExplanation, toStructuredData, type WtEngine } from '@welltaut/core';

import { CodeEditor } from './CodeEditor';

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

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-xs font-semibold text-foreground">
            State (`toStructuredData()` including computed)
          </h3>
          <span className="text-[11px] font-mono text-muted">read-only</span>
        </div>
        {structuredError ? (
          <div className="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger">
            {structuredError}
          </div>
        ) : (
          <div className="h-52">
            <CodeEditor
              value={structuredJson}
              readOnly
              ariaLabel="Evaluated structured data"
              testId="inspect-structured-json"
            />
          </div>
        )}
      </section>

      <section className="space-y-2">
        <h3 className="text-xs font-semibold text-foreground">Field `explain(path)` Inspector</h3>
        <div className="flex flex-wrap gap-1.5">
          {allPaths.map((path) => {
            const active = path === selectedPath;
            return (
              <button
                key={path}
                type="button"
                data-testid={`inspect-field-${path}`}
                onClick={() => onSelectPath(path)}
                className={`cursor-pointer rounded border px-2 py-0.5 font-mono text-[11px] transition-colors ${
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

        {explanation ? (
          <div
            data-testid="explain-panel"
            className="rounded border border-line bg-page p-3 space-y-2 text-xs"
          >
            <div className="flex items-center justify-between border-b border-line pb-1.5">
              <span className="font-mono font-semibold text-foreground">{explanation.path}</span>
              <span
                className={`rounded px-1.5 py-0.5 font-mono text-[11px] ${
                  explanation.visible ? 'bg-ok-soft text-ok' : 'bg-surface-hover text-muted'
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
                {explanation.dependencies.length > 0 ? explanation.dependencies.join(', ') : 'none'}
              </dd>

              <dt className="text-muted">dependents</dt>
              <dd className="font-mono text-foreground">
                {explanation.dependents.length > 0 ? explanation.dependents.join(', ') : 'none'}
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
                      className="rounded border border-line bg-surface px-2 py-1 font-mono text-[11px]"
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
