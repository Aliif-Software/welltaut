import type { WtEngine } from '@welltaut/core';
import { useState } from 'react';

import { INVOICE_EXPLAIN_PATHS } from '../../../../shared/invoice-scenarios';
import { getNodeValue } from '../invoice.models';

export function EngineStatePanel({
  engine,
  state,
  version,
}: {
  engine?: WtEngine;
  state: Record<string, unknown>;
  version: string | undefined;
}) {
  const [selectedPath, setSelectedPath] = useState<string>(INVOICE_EXPLAIN_PATHS[0]);
  const explanation =
    engine && engine.isCompiled()
      ? (() => {
          try {
            return engine.explain(selectedPath);
          } catch {
            return null;
          }
        })()
      : null;

  return (
    <details className="group bg-surface border border-line rounded-lg p-4" open>
      <summary className="flex items-center justify-between cursor-pointer text-xs font-semibold text-foreground select-none">
        <span>Engine Inspector (v{version ?? '1'})</span>
        <span className="text-xs text-muted group-open:rotate-180 transition-transform">▼</span>
      </summary>

      {engine ? (
        <div className="mt-3 space-y-2 border-b border-line pb-3">
          <div className="text-xs font-medium text-muted">Formula explain(path)</div>
          <div className="flex flex-wrap gap-1.5">
            {INVOICE_EXPLAIN_PATHS.map((path) => {
              const active = path === selectedPath;
              return (
                <button
                  key={path}
                  type="button"
                  onClick={() => setSelectedPath(path)}
                  className={`cursor-pointer rounded border px-2 py-0.5 font-mono text-xs transition-colors ${
                    active
                      ? 'border-brand bg-brand text-on-brand font-semibold'
                      : 'border-line bg-page text-foreground hover:border-line-hover hover:bg-surface-hover'
                  }`}
                >
                  {path}
                </button>
              );
            })}
          </div>
          {explanation ? (
            <dl className="rounded border border-line bg-page p-2.5 text-xs space-y-1">
              <div className="flex items-baseline justify-between gap-2">
                <dt className="text-muted">value</dt>
                <dd className="font-mono font-semibold text-foreground">
                  {String(explanation.value ?? 'null')}
                </dd>
              </div>
              <div>
                <dt className="text-muted">rule</dt>
                <dd className="font-mono text-foreground break-all">
                  {explanation.rule ?? 'input'}
                </dd>
              </div>
              <div>
                <dt className="text-muted">deps</dt>
                <dd className="font-mono text-dim">
                  {explanation.dependencies.length > 0
                    ? explanation.dependencies.join(', ')
                    : 'none'}
                </dd>
              </div>
            </dl>
          ) : null}
        </div>
      ) : null}

      <div className="mt-3 bg-page border border-line rounded-lg overflow-hidden max-h-56 overflow-y-auto">
        <table className="w-full text-xs font-mono">
          <thead className="bg-surface border-b border-line">
            <tr>
              <th className="pl-3 pr-6 py-1.5 text-left text-muted font-medium">Key</th>
              <th className="px-3 py-1.5 text-left text-muted font-medium">Value</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {Object.entries(state).map(([key, value]) => (
              <tr key={key}>
                <td className="pl-3 pr-6 py-1.5 text-muted whitespace-nowrap">{key}</td>
                <td className="px-3 py-1.5 text-dim">{getNodeValue(value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}
