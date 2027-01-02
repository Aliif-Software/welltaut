import { WtEngineContext, WtFormContext } from '@welltaut/react';

import { SelectMenu } from '../../../react/invoice-demo/src/components/SelectMenu';
import {
  InputTab,
  OutputTab,
  PLAYGROUND_VERSION_LABEL,
  PLAYGROUND_VERSION_NOTE,
  SchemaFormat,
  ShareMode,
} from '../../../shared/playground/constants';
import { getPresetsByFormat } from '../../../shared/playground/presets';
import { CodeEditor } from './CodeEditor';
import { InspectorPanel } from './InspectorPanel';
import { PlaygroundFormRenderer } from './PlaygroundFormRenderer';
import { usePlaygroundWorkspace, type PlaygroundWorkspaceProps } from './usePlaygroundWorkspace';
import { ValidationPanel } from './ValidationPanel';
export type { PlaygroundWorkspaceProps } from './usePlaygroundWorkspace';
export function PlaygroundWorkspace(props: PlaygroundWorkspaceProps) {
  const {
    wt,
    schemaFormat,
    presetId,
    inputTab,
    setInputTab,
    outputTab,
    setOutputTab,
    schemaText,
    dataText,
    setDataText,
    dataDirtyFromForm,
    setDataDirtyFromForm,
    compiledState,
    compileIssues,
    schemaParseError,
    dataError,
    selectedInspectPath,
    setSelectedInspectPath,
    stagedCommands,
    setStagedCommands,
    shareMode,
    setShareMode,
    shareStatus,
    fileInputRef,
    handleSchemaChange,
    handleApplyData,
    handleSyncFromForm,
    handleSelectPreset,
    handleSwitchFormat,
    handleShareLink,
    handleDownloadJson,
    handleLoadJsonFile,
    handleRunStressTest,
    handleFocusIssue,
    engineContextValue,
    formContextValue,
    activePreset,
    fieldPaths,
    objectScopes,
    parsedDataForCheck,
  } = usePlaygroundWorkspace(props);
  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="rounded border border-line bg-surface p-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-base font-semibold text-foreground">WellTaut Playground</h1>
            <span
              title={PLAYGROUND_VERSION_NOTE}
              className="rounded border border-line bg-inset px-2 py-0.5 font-mono text-xs text-muted"
            >
              {PLAYGROUND_VERSION_LABEL}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded border border-line bg-inset p-0.5 text-xs">
              <button
                type="button"
                data-testid="format-json-schema"
                aria-pressed={schemaFormat === SchemaFormat.JsonSchema}
                onClick={() => handleSwitchFormat(SchemaFormat.JsonSchema)}
                className={`cursor-pointer rounded border px-2.5 py-1 font-medium transition-colors ${
                  schemaFormat === SchemaFormat.JsonSchema
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                JSON Schema
              </button>
              <button
                type="button"
                data-testid="format-welltaut"
                aria-pressed={schemaFormat === SchemaFormat.WellTaut}
                onClick={() => handleSwitchFormat(SchemaFormat.WellTaut)}
                className={`cursor-pointer rounded border px-2.5 py-1 font-medium transition-colors ${
                  schemaFormat === SchemaFormat.WellTaut
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                WellTaut
              </button>
            </div>

            <SelectMenu
              ariaLabel="Select preset"
              testId="preset-selector"
              value={presetId || 'Custom schema'}
              options={getPresetsByFormat(schemaFormat).map((preset) => ({
                value: preset.id,
                label: preset.name,
              }))}
              onChange={handleSelectPreset}
              className="min-w-[210px]"
            />

            <div className="flex items-center gap-1 rounded border border-line bg-inset p-0.5 text-xs">
              <button
                type="button"
                data-testid="share-mode-inputs"
                aria-pressed={shareMode === ShareMode.Inputs}
                onClick={() => setShareMode(ShareMode.Inputs)}
                className={`cursor-pointer rounded border px-2.5 py-1 font-medium transition-colors ${
                  shareMode === ShareMode.Inputs
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                Inputs
              </button>
              <button
                type="button"
                data-testid="share-mode-state"
                aria-pressed={shareMode === ShareMode.State}
                onClick={() => setShareMode(ShareMode.State)}
                className={`cursor-pointer rounded border px-2.5 py-1 font-medium transition-colors ${
                  shareMode === ShareMode.State
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                Exact State
              </button>
            </div>

            <button
              type="button"
              data-testid="share-link-btn"
              onClick={() => void handleShareLink()}
              className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-brand hover:bg-brand-soft transition-colors"
            >
              Share Link
            </button>

            <button
              type="button"
              onClick={handleDownloadJson}
              className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
            >
              Download JSON
            </button>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
            >
              Load JSON
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(event) => void handleLoadJsonFile(event)}
            />

            <button
              type="button"
              data-testid="reset-preset-btn"
              disabled={!activePreset}
              onClick={() => handleSelectPreset(presetId)}
              className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
            >
              Reset
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted">
          <p>{activePreset?.description ?? 'Custom schema'}</p>
          <p data-testid="playground-version-note">{PLAYGROUND_VERSION_NOTE}</p>
        </div>

        {shareStatus ? (
          <div
            role="status"
            data-testid="share-status-banner"
            className={`flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-xs ${
              shareStatus.kind === 'error'
                ? 'border-danger bg-danger-soft text-danger'
                : 'border-line border-l-4 border-l-brand bg-surface text-foreground font-medium'
            }`}
          >
            <span>{shareStatus.message}</span>
            {shareStatus.showDownload ? (
              <button
                type="button"
                onClick={handleDownloadJson}
                className="rounded border border-danger bg-surface px-2 py-0.5 text-xs font-medium text-danger hover:bg-danger-soft"
              >
                Download JSON fallback
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        {/* Left Pane: Inputs */}
        <section className="flex flex-col rounded border border-line bg-surface min-h-[540px]">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="input-tab-schema"
                aria-pressed={inputTab === InputTab.Schema}
                onClick={() => setInputTab(InputTab.Schema)}
                className={`cursor-pointer rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                  inputTab === InputTab.Schema
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                Schema (JSON)
              </button>
              <button
                type="button"
                data-testid="input-tab-data"
                aria-pressed={inputTab === InputTab.Data}
                onClick={() => setInputTab(InputTab.Data)}
                className={`cursor-pointer rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                  inputTab === InputTab.Data
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                Data (JSON)
                {dataDirtyFromForm ? (
                  <span
                    data-testid="data-dirty-badge"
                    className={`ml-1.5 rounded px-1.5 py-0.5 text-xs font-semibold ${
                      inputTab === InputTab.Data
                        ? 'border border-on-brand/40 bg-brand-hover text-on-brand'
                        : 'bg-brand text-on-brand'
                    }`}
                  >
                    Form changed
                  </span>
                ) : null}
              </button>
            </div>

            {inputTab === InputTab.Data ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="sync-from-form-btn"
                  onClick={handleSyncFromForm}
                  className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover"
                >
                  Sync from Form
                </button>
                <button
                  type="button"
                  data-testid="apply-data-btn"
                  onClick={handleApplyData}
                  className="cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand hover:bg-brand-hover"
                >
                  Apply Data
                </button>
              </div>
            ) : schemaParseError || compileIssues.length > 0 ? (
              <span className="text-xs font-medium text-danger">Error · last valid active</span>
            ) : (
              <span className="text-xs text-muted">Auto-compiles as you edit</span>
            )}
          </div>

          <div className="flex-1 flex flex-col p-3 gap-2">
            {inputTab === InputTab.Schema ? (
              <>
                {schemaParseError ? (
                  <div
                    role="alert"
                    data-testid="schema-error-banner"
                    className="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger"
                  >
                    <strong className="font-semibold">JSON syntax error:</strong> {schemaParseError}
                    <div className="text-xs mt-0.5">Keeping last valid compiled schema mounted.</div>
                  </div>
                ) : null}

                {compileIssues.length > 0 ? (
                  <div
                    role="alert"
                    data-testid="schema-compile-banner"
                    className="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger space-y-1"
                  >
                    <div className="font-semibold">
                      Compile failed ({compileIssues.length} issue
                      {compileIssues.length === 1 ? '' : 's'}) — last valid schema remains active.
                    </div>
                    {compileIssues.map((issue, idx) => (
                      <div key={`${issue.schemaPointer}-${idx}`} className="font-mono text-xs">
                        {issue.schemaPointer} · {issue.message}
                      </div>
                    ))}
                  </div>
                ) : null}

                {compiledState && compiledState.lintDiagnostics.length > 0 && compileIssues.length === 0 ? (
                  <div className="rounded border border-line bg-inset px-3 py-2 text-xs text-dim space-y-1">
                    <div className="font-semibold text-foreground">
                      Schema lint ({compiledState.lintDiagnostics.length})
                    </div>
                    {compiledState.lintDiagnostics.slice(0, 4).map((diag, idx) => (
                      <div key={`${diag.code}-${idx}`} className="font-mono">
                        [{diag.severity}] {diag.path}: {diag.message}
                      </div>
                    ))}
                  </div>
                ) : null}

                <div className="flex-1 min-h-[380px]">
                  <CodeEditor
                    value={schemaText}
                    onChange={handleSchemaChange}
                    ariaLabel="JSON Schema editor"
                    testId="schema-editor"
                  />
                </div>
              </>
            ) : (
              <>
                {dataError ? (
                  <div
                    role="alert"
                    data-testid="data-error-banner"
                    className="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger"
                  >
                    {dataError}
                  </div>
                ) : null}
                <p className="text-xs text-muted">
                  Edits apply only when you click <strong>Apply Data</strong> or press{' '}
                  <kbd className="rounded border border-line bg-inset px-1 font-mono">Cmd/Ctrl+Enter</kbd>. Form edits
                  never overwrite unsaved JSON here.
                </p>
                <div className="flex-1 min-h-[380px]">
                  <CodeEditor
                    value={dataText}
                    onChange={setDataText}
                    onSubmit={handleApplyData}
                    ariaLabel="Domain data JSON editor"
                    testId="data-editor"
                  />
                </div>
              </>
            )}
          </div>
        </section>

        {/* Right Pane: Live Output */}
        <section className="flex flex-col rounded border border-line bg-surface min-h-[540px]">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="output-tab-form"
                aria-pressed={outputTab === OutputTab.Form}
                onClick={() => setOutputTab(OutputTab.Form)}
                className={`cursor-pointer rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                  outputTab === OutputTab.Form
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                Live Form
              </button>
              <button
                type="button"
                data-testid="output-tab-inspect"
                aria-pressed={outputTab === OutputTab.Inspect}
                onClick={() => setOutputTab(OutputTab.Inspect)}
                className={`cursor-pointer rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                  outputTab === OutputTab.Inspect
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                State &amp; explain()
              </button>
              <button
                type="button"
                data-testid="output-tab-validation"
                aria-pressed={outputTab === OutputTab.Validation}
                onClick={() => setOutputTab(OutputTab.Validation)}
                className={`cursor-pointer rounded border px-2.5 py-1 text-xs font-medium transition-colors ${
                  outputTab === OutputTab.Validation
                    ? 'border-brand bg-brand text-on-brand font-semibold'
                    : 'border-line bg-surface text-foreground hover:border-line-hover hover:bg-surface-hover'
                }`}
              >
                Validation &amp; Preview
                {stagedCommands.length > 0 ? (
                  <span
                    className={`ml-1.5 rounded px-1.5 py-0.5 text-xs font-semibold ${
                      outputTab === OutputTab.Validation
                        ? 'border border-on-brand/40 bg-brand-hover text-on-brand'
                        : 'bg-brand text-on-brand'
                    }`}
                  >
                    {stagedCommands.length}
                  </span>
                ) : null}
              </button>
            </div>
            <span className="text-xs font-mono text-muted">UTC · 2026-01-15</span>
          </div>

          <div className="flex-1 overflow-auto p-3">
            {outputTab === OutputTab.Form ? (
              compiledState ? (
                <WtEngineContext.Provider value={engineContextValue}>
                  <WtFormContext.Provider value={formContextValue}>
                    <form className="space-y-3" onSubmit={(event) => event.preventDefault()}>
                      <PlaygroundFormRenderer
                        schema={compiledState.schemaObject}
                        onInspectPath={(path) => {
                          setSelectedInspectPath(path);
                          setOutputTab(OutputTab.Inspect);
                        }}
                        onFormEdit={() => setDataDirtyFromForm(true)}
                      />
                    </form>
                  </WtFormContext.Provider>
                </WtEngineContext.Provider>
              ) : (
                <p className="text-xs text-muted">No compiled schema available.</p>
              )
            ) : null}

            {outputTab === OutputTab.Inspect ? (
              <InspectorPanel
                engine={wt.engine}
                compiled={wt.compiled}
                fieldPaths={fieldPaths}
                selectedPath={selectedInspectPath}
                onSelectPath={setSelectedInspectPath}
              />
            ) : null}

            {outputTab === OutputTab.Validation ? (
              <ValidationPanel
                engine={wt.engine}
                validation={wt.validation}
                compiled={wt.compiled}
                schemaFormat={schemaFormat}
                compiledSchema={compiledState?.compiled ?? null}
                dataForCheck={parsedDataForCheck}
                fieldPaths={fieldPaths}
                objectScopes={objectScopes}
                stagedCommands={stagedCommands}
                onChangeStagedCommands={setStagedCommands}
                {...(activePreset?.samplePreviewCommands ? { sampleCommands: activePreset.samplePreviewCommands } : {})}
                {...(activePreset?.stressTest ? { stressTest: activePreset.stressTest } : {})}
                onRunStressTest={handleRunStressTest}
                onFocusIssue={handleFocusIssue}
                onCommitted={() => setDataDirtyFromForm(true)}
              />
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}
