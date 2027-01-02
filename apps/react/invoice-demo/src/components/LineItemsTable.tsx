import type { WtEngine } from '@welltaut/core';
import { WtField, useWtCollection, useWtField } from '@welltaut/react';
import { memo } from 'react';

import { fmtMoney } from '../invoice.models';

const LineTotalCell = memo(function LineTotalCell({ engine, path }: { engine: WtEngine; path: string }) {
  const field = useWtField(engine, path);
  const money = fmtMoney(field.value);
  const display = money === '—' ? money : money.startsWith('-') ? `-$${money.slice(1)}` : `$${money}`;
  return (
    <td className="px-3 py-2 align-top font-mono text-sm">
      <span className="flex h-9 items-center">{display}</span>
    </td>
  );
});

export function LineItemsTable({ engine, onClearAll }: { engine: WtEngine; onClearAll: () => void }) {
  const { rows, count, resolveFieldPath, append, removeByKey } = useWtCollection(engine, 'items');

  return (
    <section className="bg-surface border border-line rounded-lg p-5">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-sm font-semibold text-foreground">Line Items ({count})</h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => append({ description: 'New Service', quantity: 1, unitPrice: '100' })}
            className="h-8 px-3 text-xs font-semibold text-on-brand bg-brand hover:bg-brand-hover rounded-md transition-colors"
          >
            + Add
          </button>
          {count > 0 ? (
            <button
              type="button"
              onClick={onClearAll}
              className="h-8 px-3 text-xs font-medium text-muted hover:text-danger transition-colors"
            >
              Clear all
            </button>
          ) : null}
        </div>
      </div>

      {count > 0 ? (
        <div className="relative overflow-x-auto border border-line rounded-lg">
          <table className="w-full text-sm">
            <thead className="bg-inset border-b border-line">
              <tr>
                <th className="px-3 py-2 text-left text-xs font-semibold text-muted">#</th>
                <th className="px-3 py-2 text-left text-xs font-semibold text-muted">Description</th>
                <th className="px-3 py-2 text-left text-xs font-semibold text-muted">Quantity</th>
                <th className="px-3 py-2 text-left text-xs font-semibold text-muted">Unit Price</th>
                <th className="px-3 py-2 text-left text-xs font-semibold text-muted">Line Total</th>
                <th className="w-10 px-3 py-2">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((row, rowNum) => (
                <tr key={row.key}>
                  <td className="px-3 py-2 align-top text-xs font-mono text-muted">
                    <span className="flex h-9 items-center">{rowNum + 1}</span>
                  </td>
                  <td className="px-3 py-2 align-top">
                    <WtField
                      path={resolveFieldPath(row.key, 'description')}
                      label=""
                      aria-label={`Item ${rowNum + 1} description`}
                      showErrorsOnTouchOnly
                    />
                  </td>
                  <td className="px-3 py-2 align-top">
                    <WtField
                      path={resolveFieldPath(row.key, 'quantity')}
                      type="number"
                      label=""
                      aria-label={`Item ${rowNum + 1} quantity`}
                      showErrorsOnTouchOnly
                    />
                  </td>
                  <td className="px-3 py-2 align-top">
                    <WtField
                      path={resolveFieldPath(row.key, 'unitPrice')}
                      type="number"
                      label=""
                      aria-label={`Item ${rowNum + 1} unit price`}
                      showErrorsOnTouchOnly
                    />
                  </td>
                  <LineTotalCell engine={engine} path={resolveFieldPath(row.key, 'lineTotal')} />
                  <td className="px-3 py-2 align-top text-center">
                    <div className="flex h-9 items-center justify-center">
                      <button
                        type="button"
                        onClick={() => removeByKey(row.key)}
                        className="p-1 text-muted hover:text-danger transition-colors"
                        title="Remove item"
                        aria-label="Remove item"
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="14"
                          height="14"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          strokeWidth="2"
                        >
                          <path
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                          />
                        </svg>
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="border border-dashed border-line rounded-lg py-10 text-center">
          <p className="text-sm text-muted">No items added yet</p>
        </div>
      )}
    </section>
  );
}
