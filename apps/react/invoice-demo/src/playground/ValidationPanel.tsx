import {
  toStructuredData,
  type ActionCommand,
  type ValidationIssue,
  type ValidationQuery,
  type WtEngine,
  type WtValidation,
} from '@welltaut/core';
import type { CompiledJsonSchema, JsonSchemaIssue } from '@welltaut/json-schema';
import { useState } from 'react';

import { formatValidationIssueMessage } from '../../../../shared/issue-focus';
import { SchemaFormat } from '../../../../shared/playground/constants';
import { PreviewPanel } from './PreviewPanel';
import { SelectMenu } from './SelectMenu';

export interface ValidationPanelProps {
  readonly engine: WtEngine;
  readonly validation: WtValidation;
  readonly compiled: boolean;
  readonly schemaFormat: SchemaFormat;
  readonly compiledSchema: CompiledJsonSchema | null;
  readonly dataForCheck: unknown;
  readonly fieldPaths: readonly string[];
  readonly objectScopes: readonly string[];
  readonly stagedCommands: readonly ActionCommand[];
  readonly onChangeStagedCommands: (next: readonly ActionCommand[]) => void;
  readonly sampleCommands?: readonly ActionCommand[];
  readonly stressTest?: {
    readonly label: string;
    readonly fieldPath: string;
    readonly pattern: string;
    readonly input: string;
  };
  readonly onRunStressTest?: () => void;
  readonly onFocusIssue?: (issue: ValidationIssue) => void;
  readonly onCommitted?: () => void;
}

export function ValidationPanel({
  engine,
  validation,
  compiled,
  schemaFormat,
  compiledSchema,
  dataForCheck,
  fieldPaths,
  objectScopes,
  stagedCommands,
  onChangeStagedCommands,
  sampleCommands,
  stressTest,
  onRunStressTest,
  onFocusIssue,
  onCommitted,
}: ValidationPanelProps) {
  const [selectedScope, setSelectedScope] = useState('all');

  let jsonCheckIssues: readonly JsonSchemaIssue[] = [];
  let jsonCheckError: string | null = null;
  if (compiledSchema) {
    try {
      const candidate = compiled
        ? toStructuredData(engine, { includeComputed: false })
        : dataForCheck;
      jsonCheckIssues = compiledSchema.check(candidate);
    } catch (error) {
      jsonCheckError =
        error instanceof Error ? error.message : 'Unable to evaluate JSON Schema check().';
    }
  }

  let validationIssues: ReturnType<WtValidation['getValidationStatus']>['issues'] = [];
  let validationReady = false;
  if (compiled) {
    const query: ValidationQuery =
      selectedScope === 'all'
        ? {}
        : {
            scopes: [{ kind: 'object', path: selectedScope }],
          };
    try {
      const status = validation.getValidationStatus(query);
      validationIssues = status.issues;
      validationReady = status.ready;
    } catch {
      const fallback = validation.getValidationStatus({});
      validationIssues = fallback.issues;
      validationReady = fallback.ready;
    }
  }

  return (
    <div className="space-y-4">
      {stressTest && onRunStressTest ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-page px-3 py-2">
          <div className="text-xs">
            <span className="font-semibold text-foreground">Bounded NFA Stress Test</span>
            <span className="ml-2 font-mono text-xs text-muted">{stressTest.pattern}</span>
          </div>
          <button
            type="button"
            data-testid="run-match-stress"
            onClick={onRunStressTest}
            className="cursor-pointer rounded border border-brand bg-brand-soft px-2.5 py-1 text-xs font-medium text-foreground hover:bg-brand hover:text-on-brand transition-colors"
          >
            {stressTest.label}
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <section
          data-testid="json-schema-check-panel"
          className="rounded border border-line bg-surface p-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-foreground">1. JSON Schema `check()`</h3>
              <p className="text-xs text-muted">Draft 2020-12 contract on raw domain JSON</p>
            </div>
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-xs ${
                schemaFormat === SchemaFormat.WellTaut
                  ? 'bg-surface-hover text-muted'
                  : jsonCheckError || jsonCheckIssues.length > 0
                    ? 'bg-danger-soft text-danger'
                    : 'border border-brand bg-brand-soft text-foreground font-semibold'
              }`}
            >
              {schemaFormat === SchemaFormat.WellTaut
                ? 'N/A'
                : jsonCheckError
                  ? 'error'
                  : jsonCheckIssues.length === 0
                    ? '0 issues'
                    : `${jsonCheckIssues.length} issue${jsonCheckIssues.length === 1 ? '' : 's'}`}
            </span>
          </div>

          {schemaFormat === SchemaFormat.WellTaut ? (
            <p className="text-xs text-muted">
              Not applicable in WellTaut Native Schema mode. Runtime rules are checked by Engine{' '}
              <code>WtValidation</code>.
            </p>
          ) : jsonCheckError ? (
            <p className="text-xs text-danger">{jsonCheckError}</p>
          ) : jsonCheckIssues.length === 0 ? (
            <p className="text-xs text-ok">Domain JSON satisfies all JSON Schema assertions.</p>
          ) : (
            <ul className="space-y-1.5">
              {jsonCheckIssues.map((issue, idx) => (
                <li
                  key={`${issue.code}-${issue.schemaPointer}-${idx}`}
                  className="rounded border border-danger bg-danger-soft px-2.5 py-1.5 text-xs"
                >
                  <div className="font-mono font-semibold text-danger">
                    {issue.instancePointer ?? '/'} · {issue.code} ({issue.keyword})
                  </div>
                  <div className="text-foreground">{issue.message}</div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section
          data-testid="wt-validation-panel"
          className="rounded border border-line bg-surface p-3 space-y-2"
        >
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-foreground">2. Engine `WtValidation`</h3>
              <p className="text-xs text-muted">
                Visibility-aware rules, `MATCH()`, and scoped checks
              </p>
            </div>
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-xs ${
                validationReady && validationIssues.length === 0
                  ? 'border border-brand bg-brand-soft text-foreground font-semibold'
                  : 'bg-danger-soft text-danger'
              }`}
            >
              {validationIssues.length === 0
                ? 'ready'
                : `${validationIssues.length} issue${validationIssues.length === 1 ? '' : 's'}`}
            </span>
          </div>

          {objectScopes.length > 0 ? (
            <div className="flex items-center gap-2 text-xs text-muted">
              <span>Scope:</span>
              <SelectMenu
                ariaLabel="Validation scope"
                value={selectedScope}
                options={[
                  { value: 'all', label: 'all (whole form)' },
                  ...objectScopes.map((scope) => ({ value: scope, label: scope })),
                ]}
                onChange={setSelectedScope}
                mono
                className="min-w-[160px]"
              />
            </div>
          ) : null}

          {validationIssues.length === 0 ? (
            <p className="text-xs text-ok">All runtime validation rules pass.</p>
          ) : (
            <ul className="space-y-1.5">
              {validationIssues.map((issue, idx) => {
                const detail = formatValidationIssueMessage(issue);
                const causes = issue.kind === 'evaluation' ? (issue.causePaths ?? []) : [];
                return (
                  <li
                    key={`${issue.path}-${issue.kind}-${idx}`}
                    className="rounded border border-line bg-page text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => onFocusIssue?.(issue)}
                      className="cursor-pointer w-full px-2.5 py-1.5 text-left hover:bg-surface-hover rounded transition-colors"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 font-mono">
                        <span className="font-semibold text-foreground">{issue.path}</span>
                        <span className="text-muted">{issue.kind}</span>
                      </div>
                      {causes.length > 0 ? (
                        <div className="mt-0.5 font-mono text-danger">
                          cause: {causes.join(', ')}
                        </div>
                      ) : null}
                      <div className="text-danger">{detail}</div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>

      <PreviewPanel
        engine={engine}
        validation={validation}
        compiled={compiled}
        fieldPaths={fieldPaths}
        stagedCommands={stagedCommands}
        onChangeStagedCommands={onChangeStagedCommands}
        {...(sampleCommands ? { sampleCommands } : {})}
        {...(onCommitted ? { onCommitted } : {})}
      />
    </div>
  );
}
