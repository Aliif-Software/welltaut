import {
  CommandOrigin,
  CommandType,
  type ActionCommand,
  type EngineValue,
  type ValidationIssue,
  type WtEngine,
  type WtValidation,
} from '@welltaut/core';
import { useState } from 'react';

import { SelectMenu } from './SelectMenu';

export interface PreviewPanelProps {
  readonly engine: WtEngine;
  readonly validation: WtValidation;
  readonly compiled: boolean;
  readonly fieldPaths: readonly string[];
  readonly stagedCommands: readonly ActionCommand[];
  readonly onChangeStagedCommands: (next: readonly ActionCommand[]) => void;
  readonly sampleCommands?: readonly ActionCommand[];
  readonly onCommitted?: () => void;
}

interface ProjectedRow {
  readonly path: string;
  readonly committed: string;
  readonly projected: string;
  readonly changed: boolean;
}

interface PreviewSummary {
  readonly rows: readonly ProjectedRow[];
  readonly committedIssues: readonly ValidationIssue[];
  readonly projectedIssues: readonly ValidationIssue[];
  readonly previewError: string | null;
}

function formatIssueMessage(issue: ValidationIssue): string {
  if (issue.kind === 'pending') return 'Validation pending';
  if (issue.kind === 'evaluation') return `${issue.error.code}: ${issue.error.message}`;
  return issue.messages.map((entry) => entry.message).join('; ') || issue.kind;
}

function formatPreviewValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function parseCommandValue(raw: string): EngineValue {
  const trimmed = raw.trim();
  if (trimmed === 'null') return null;
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed;
    } catch {
      /* fall through to raw string */
    }
  }
  return raw;
}

function computePreview(
  engine: WtEngine,
  validation: WtValidation,
  compiled: boolean,
  stagedCommands: readonly ActionCommand[],
): PreviewSummary {
  if (!compiled || stagedCommands.length === 0) {
    return {
      rows: [],
      committedIssues: compiled ? validation.getValidationStatus({}).issues : [],
      projectedIssues: compiled ? validation.getValidationStatus({}).issues : [],
      previewError: null,
    };
  }

  const committedIssues = validation.getValidationStatus({}).issues;
  try {
    return validation.withPreview([...stagedCommands], (view, changes) => {
      const touched = new Set<string>();
      for (const path of Object.keys(changes.changes)) touched.add(path);
      for (const path of changes.deletedPaths) touched.add(path);
      for (const command of stagedCommands) {
        if ('path' in command) touched.add(command.path);
      }

      const rows: ProjectedRow[] = [...touched].sort().map((path) => {
        const committedNode = engine.getBlackboard().get(path);
        const committedVal =
          committedNode?.kind === 'value'
            ? formatPreviewValue(committedNode.value)
            : committedNode?.kind === 'error'
              ? `ERROR(${committedNode.error.code})`
              : 'undefined';

        const projectedNode = view.getValue(path);
        const projectedVal =
          projectedNode?.kind === 'value'
            ? formatPreviewValue(projectedNode.value)
            : projectedNode?.kind === 'error'
              ? `ERROR(${projectedNode.error.code})`
              : 'undefined';

        return {
          path,
          committed: committedVal,
          projected: projectedVal,
          changed: committedVal !== projectedVal,
        };
      });

      const projectedIssues = view.getValidationStatus({}).issues;
      return {
        rows,
        committedIssues,
        projectedIssues,
        previewError: null,
      };
    });
  } catch (error) {
    return {
      rows: [],
      committedIssues,
      projectedIssues: committedIssues,
      previewError: error instanceof Error ? error.message : 'Preview failed.',
    };
  }
}

export function PreviewPanel({
  engine,
  validation,
  compiled,
  fieldPaths,
  stagedCommands,
  onChangeStagedCommands,
  sampleCommands,
  onCommitted,
}: PreviewPanelProps) {
  const [draftPath, setDraftPath] = useState(fieldPaths[0] ?? '');
  const [draftValue, setDraftValue] = useState('');
  const [applyError, setApplyError] = useState<string | null>(null);

  const selectedDraftPath =
    draftPath && fieldPaths.includes(draftPath) ? draftPath : (fieldPaths[0] ?? '');

  const preview = computePreview(engine, validation, compiled, stagedCommands);

  const stageCommand = () => {
    if (!selectedDraftPath) return;
    setApplyError(null);
    const command: ActionCommand = {
      type: CommandType.SetValue,
      path: selectedDraftPath,
      payload: parseCommandValue(draftValue),
      origin: CommandOrigin.User,
    };
    onChangeStagedCommands([...stagedCommands, command]);
    setDraftValue('');
  };

  const applyStaged = () => {
    if (stagedCommands.length === 0) return;
    try {
      setApplyError(null);
      engine.batch((dispatch) => {
        for (const command of stagedCommands) {
          dispatch(command);
        }
      });
      onChangeStagedCommands([]);
      onCommitted?.();
    } catch (error) {
      setApplyError(error instanceof Error ? error.message : 'Failed to apply staged commands.');
    }
  };

  const discardStaged = () => {
    setApplyError(null);
    onChangeStagedCommands([]);
  };

  return (
    <section className="space-y-3 rounded border border-line bg-page p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-foreground">Stage Preview (`withPreview()`)</h3>
          <p className="text-xs text-muted">
            Buffer `ActionCommand[]` edits without mutating committed state.
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {sampleCommands && sampleCommands.length > 0 ? (
            <button
              type="button"
              data-testid="load-sample-preview"
              onClick={() => {
                setApplyError(null);
                onChangeStagedCommands([...sampleCommands]);
              }}
              className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover"
            >
              Load sample batch
            </button>
          ) : null}
          <button
            type="button"
            data-testid="preview-discard"
            disabled={stagedCommands.length === 0}
            onClick={discardStaged}
            className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
          >
            Discard
          </button>
          <button
            type="button"
            data-testid="preview-apply"
            disabled={stagedCommands.length === 0 || preview.previewError !== null}
            onClick={applyStaged}
            className="cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-40"
          >
            Apply ({stagedCommands.length})
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-2">
        <div className="flex-1 min-w-[140px] space-y-1">
          <span className="text-xs text-muted">Field path</span>
          <SelectMenu
            ariaLabel="Preview command field path"
            value={selectedDraftPath}
            options={fieldPaths.map((path) => ({ value: path, label: path }))}
            onChange={setDraftPath}
            mono
            className="w-full"
          />
        </div>
        <label className="flex-1 min-w-[140px] space-y-1">
          <span className="text-xs text-muted">Value (text, null, true, false)</span>
          <input
            type="text"
            aria-label="Preview command value"
            value={draftValue}
            onChange={(event) => setDraftValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                stageCommand();
              }
            }}
            placeholder="e.g. 450.00"
            className="w-full rounded border border-line bg-surface px-2 py-1 font-mono text-xs text-foreground"
          />
        </label>
        <button
          type="button"
          data-testid="preview-stage-btn"
          onClick={stageCommand}
          className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover"
        >
          Stage edit
        </button>
      </div>

      {applyError ? (
        <div className="rounded border border-danger bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
          {applyError}
        </div>
      ) : null}

      {preview.previewError ? (
        <div className="rounded border border-danger bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
          {preview.previewError}
        </div>
      ) : null}

      {stagedCommands.length > 0 ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <h4 className="text-xs font-semibold text-dim">
              Staged Queue ({stagedCommands.length})
            </h4>
            <ul className="space-y-1">
              {stagedCommands.map((cmd, idx) => (
                <li
                  key={idx}
                  className="flex items-center justify-between rounded border border-line bg-surface px-2 py-1 font-mono text-xs"
                >
                  <span>
                    {cmd.type}{' '}
                    {'path' in cmd ? (
                      <span className="font-semibold text-foreground">{cmd.path}</span>
                    ) : null}
                    {'payload' in cmd ? ` = ${formatPreviewValue(cmd.payload)}` : ''}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      onChangeStagedCommands(stagedCommands.filter((_, i) => i !== idx))
                    }
                    className="cursor-pointer rounded border border-danger bg-surface px-2 py-0.5 text-xs font-medium text-danger hover:bg-danger-soft"
                    aria-label={`Remove staged command ${idx + 1}`}
                  >
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          </div>

          <div className="overflow-x-auto rounded border border-line bg-surface">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-line bg-page text-muted">
                <tr>
                  <th className="px-2 py-1.5 font-medium">Path</th>
                  <th className="px-2 py-1.5 font-medium">Committed</th>
                  <th className="px-2 py-1.5 font-medium">Projected</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line font-mono">
                {preview.rows.map((row) => (
                  <tr key={row.path} className={row.changed ? 'bg-brand-soft' : ''}>
                    <td className="px-2 py-1 text-foreground">{row.path}</td>
                    <td className="px-2 py-1 text-muted">{row.committed}</td>
                    <td className="px-2 py-1 text-foreground font-medium">{row.projected}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="rounded border border-line bg-surface p-2 text-xs">
              <div className="font-semibold text-dim mb-1">
                Committed issues ({preview.committedIssues.length})
              </div>
              {preview.committedIssues.length === 0 ? (
                <span className="text-ok">Ready</span>
              ) : (
                <ul className="space-y-1">
                  {preview.committedIssues.map((issue, idx) => (
                    <li key={idx} className="text-danger font-mono">
                      {issue.path}: {formatIssueMessage(issue)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="rounded border border-line bg-surface p-2 text-xs">
              <div className="font-semibold text-dim mb-1">
                Projected issues ({preview.projectedIssues.length})
              </div>
              {preview.projectedIssues.length === 0 ? (
                <span className="text-ok">Ready</span>
              ) : (
                <ul className="space-y-1">
                  {preview.projectedIssues.map((issue, idx) => (
                    <li key={idx} className="text-danger font-mono">
                      {issue.path}: {formatIssueMessage(issue)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      ) : (
        <p className="text-xs text-muted">
          No staged commands. Stage an edit above or load the sample batch to preview consequences.
        </p>
      )}
    </section>
  );
}
