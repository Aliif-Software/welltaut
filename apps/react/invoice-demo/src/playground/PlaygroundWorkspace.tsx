import {
  CommandOrigin,
  CommandType,
  importStructuredData,
  lintSchema,
  toStructuredData,
  type ActionCommand,
  type AuthoringSchema,
  type SchemaLintIssue,
  type ValidationIssue,
  type WtSchema,
} from '@welltaut/core';
import {
  compileJsonSchema,
  type CompiledJsonSchema,
  type JsonSchemaIssue,
} from '@welltaut/json-schema';
import {
  useWtEngine,
  WtEngineContext,
  WtFocusController,
  WtFormContext,
  type FocusRequestResult,
  type WtEngineContextValue,
  type WtFormContextValue,
} from '@welltaut/react';
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
} from 'react';

import { focusIssueTarget } from '../../../../shared/issue-focus';
import {
  InputTab,
  OutputTab,
  PLAYGROUND_VERSION_LABEL,
  SCHEMA_COMPILE_DEBOUNCE_MS,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
  type PresetId,
} from '../../../../shared/playground/constants';
import { createDeterministicEngineConfig } from '../../../../shared/playground/determinism';
import {
  DEFAULT_PRESET,
  getPresetById,
  getPresetsByFormat,
} from '../../../../shared/playground/presets';
import {
  collectObjectScopes,
  collectSchemaFieldPaths,
  isRecord,
  nativeSchemaToViewModel,
  type JsonObjectSchema,
} from '../../../../shared/playground/schema-utils';
import {
  decodeShareHash,
  encodeSharePayload,
  parseUploadedPayload,
  type SharePayload,
} from '../../../../shared/playground/share';
import { CodeEditor } from './CodeEditor';
import { InspectorPanel } from './InspectorPanel';
import { PlaygroundFormRenderer } from './PlaygroundFormRenderer';
import { SelectMenu } from './SelectMenu';
import { ValidationPanel } from './ValidationPanel';

interface CompiledState {
  readonly schemaFormat: SchemaFormat;
  readonly rawSchema: Record<string, unknown>;
  readonly schemaObject: JsonObjectSchema;
  readonly coreSchema: WtSchema | AuthoringSchema;
  readonly compiled: CompiledJsonSchema | null;
  readonly lintDiagnostics: readonly SchemaLintIssue[];
}

function compileAnySchema(
  schema: Record<string, unknown>,
  format: SchemaFormat,
):
  | { readonly ok: true; readonly state: CompiledState }
  | { readonly ok: false; readonly issues: readonly JsonSchemaIssue[] } {
  if (format === SchemaFormat.WellTaut) {
    try {
      const nativeSchema = schema as unknown as WtSchema | AuthoringSchema;
      const viewModel = nativeSchemaToViewModel(nativeSchema);
      const lintDiagnostics = lintSchema(nativeSchema as WtSchema).issues;
      return {
        ok: true,
        state: {
          schemaFormat: format,
          rawSchema: schema,
          schemaObject: viewModel,
          coreSchema: nativeSchema,
          compiled: null,
          lintDiagnostics,
        },
      };
    } catch (error) {
      return {
        ok: false,
        issues: [
          {
            code: 'schema',
            keyword: 'compile',
            schemaPointer: '#',
            message: error instanceof Error ? error.message : 'Invalid WellTaut schema.',
          },
        ],
      };
    }
  }

  const result = compileJsonSchema(schema);
  if (!result.ok) return { ok: false, issues: result.issues };
  const lintDiagnostics = lintSchema(result.value.coreSchema).issues;
  return {
    ok: true,
    state: {
      schemaFormat: format,
      rawSchema: schema,
      schemaObject: schema as JsonObjectSchema,
      coreSchema: result.value.coreSchema,
      compiled: result.value,
      lintDiagnostics,
    },
  };
}

function compileInitialPreset(
  schema: Record<string, unknown>,
  format: SchemaFormat,
): CompiledState | null {
  const result = compileAnySchema(schema, format);
  return result.ok ? result.state : null;
}

function formatJson(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function triggerJsonDownload(filename: string, payload: SharePayload): void {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

export interface PlaygroundWorkspaceProps {
  readonly initialPresetId?: PresetId;
  readonly initialHash?: string;
}

export function PlaygroundWorkspace({ initialPresetId, initialHash }: PlaygroundWorkspaceProps) {
  const startPreset = getPresetById(initialPresetId ?? DEFAULT_PRESET.id);
  const [initialCompiled] = useState<CompiledState | null>(() =>
    compileInitialPreset(startPreset.schema, startPreset.schemaFormat),
  );
  const [deterministicConfig] = useState(() => createDeterministicEngineConfig('pg'));

  // Single engine owner for the entire playground session.
  const wt = useWtEngine(initialCompiled?.coreSchema, {
    engineOptions: deterministicConfig,
  });

  const [schemaFormat, setSchemaFormat] = useState<SchemaFormat>(startPreset.schemaFormat);
  const [presetId, setPresetId] = useState<string>(startPreset.id);
  const [inputTab, setInputTab] = useState<InputTab>(InputTab.Schema);
  const [outputTab, setOutputTab] = useState<OutputTab>(OutputTab.Form);

  const [schemaText, setSchemaText] = useState(() => formatJson(startPreset.schema));
  const [dataText, setDataText] = useState(() => formatJson(startPreset.data));
  const [dataDirtyFromForm, setDataDirtyFromForm] = useState(false);

  const [compiledState, setCompiledState] = useState<CompiledState | null>(initialCompiled);
  const [compileIssues, setCompileIssues] = useState<readonly JsonSchemaIssue[]>([]);
  const [schemaParseError, setSchemaParseError] = useState<string | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);

  const [selectedInspectPath, setSelectedInspectPath] = useState<string>(() => {
    const paths = initialCompiled ? collectSchemaFieldPaths(initialCompiled.schemaObject) : [];
    return paths[0] ?? '';
  });
  const [stagedCommands, setStagedCommands] = useState<readonly ActionCommand[]>([]);

  const [shareMode, setShareMode] = useState<ShareMode>(ShareMode.Inputs);
  const [shareStatus, setShareStatus] = useState<{
    readonly kind: 'ok' | 'error';
    readonly message: string;
    readonly showDownload?: boolean;
  } | null>(null);

  const compileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const seededInitialDataRef = useRef(false);
  const hashCheckedRef = useRef(false);

  // Import initial preset domain data once synchronously after engine creation.
  if (!seededInitialDataRef.current && wt.compiled) {
    seededInitialDataRef.current = true;
    try {
      importStructuredData(wt.engine, startPreset.data, { mode: 'replace' });
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Failed to import initial data.');
    }
  }

  const applyDecodedPayload = useCallback(
    (payload: SharePayload) => {
      const resolvedSchema = payload.schema ?? getPresetById(payload.preset).schema;
      const nextFormat = payload.schemaFormat ?? SchemaFormat.JsonSchema;
      const nextCompile = compileAnySchema(resolvedSchema, nextFormat);
      if (!nextCompile.ok) {
        setCompileIssues(nextCompile.issues);
        setShareStatus({
          kind: 'error',
          message: 'Shared schema failed compilation. Falling back to the active preset.',
        });
        return;
      }
      const nextCompiledState = nextCompile.state;
      setSchemaFormat(nextFormat);
      setPresetId(payload.preset ?? presetId);
      setSchemaText(formatJson(resolvedSchema));
      setSchemaParseError(null);
      setCompileIssues([]);
      setCompiledState(nextCompiledState);
      setStagedCommands([]);
      wt.compile(nextCompiledState.coreSchema);

      const paths = collectSchemaFieldPaths(nextCompiledState.schemaObject);
      setSelectedInspectPath(paths[0] ?? '');

      if (payload.mode === ShareMode.Inputs) {
        try {
          importStructuredData(wt.engine, payload.data, { mode: 'replace' });
          setDataText(formatJson(payload.data));
          setDataError(null);
          setDataDirtyFromForm(false);
          setShareStatus({ kind: 'ok', message: 'Loaded shared inputs payload.' });
        } catch (error) {
          setDataError(error instanceof Error ? error.message : 'Failed to import shared data.');
        }
      } else {
        try {
          wt.importState(payload.state);
          const exported = toStructuredData(wt.engine, { includeComputed: false });
          setDataText(formatJson(exported));
          setDataError(null);
          setDataDirtyFromForm(false);
          setShareStatus({ kind: 'ok', message: 'Loaded exact exported engine state snapshot.' });
        } catch (error) {
          setShareStatus({
            kind: 'error',
            message:
              error instanceof Error ? error.message : 'Failed to import shared engine state.',
          });
        }
      }
    },
    [presetId, wt],
  );

  // Decode untrusted URL hash once on mount (no useEffect).
  if (!hashCheckedRef.current) {
    hashCheckedRef.current = true;
    const rawHash =
      initialHash !== undefined
        ? initialHash
        : typeof window !== 'undefined'
          ? window.location.hash
          : '';
    if (rawHash.length > 1) {
      void decodeShareHash(rawHash).then((decoded) => {
        if (decoded.ok) {
          applyDecodedPayload(decoded.payload);
        } else if (decoded.reason !== 'empty') {
          setShareStatus({
            kind: 'error',
            message: `Invalid share link: ${decoded.message} Using default preset.`,
          });
        }
      });
    }
  }

  const runSchemaCompile = useCallback(
    (source: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(source);
      } catch (error) {
        setSchemaParseError(error instanceof Error ? error.message : 'Invalid JSON syntax.');
        return;
      }
      if (!isRecord(parsed)) {
        setSchemaParseError('Schema must be a JSON object.');
        return;
      }
      setSchemaParseError(null);

      const compilation = compileAnySchema(parsed, schemaFormat);
      if (!compilation.ok) {
        // Keep the last valid compiled state mounted.
        setCompileIssues(compilation.issues);
        return;
      }

      setCompileIssues([]);
      const nextState = compilation.state;
      try {
        wt.compile(nextState.coreSchema);
        setCompiledState(nextState);
        setStagedCommands([]);
        const paths = collectSchemaFieldPaths(nextState.schemaObject);
        if (paths.length > 0 && !paths.includes(selectedInspectPath)) {
          setSelectedInspectPath(paths[0] ?? '');
        }
      } catch (error) {
        setCompileIssues([
          {
            code: 'schema',
            keyword: 'compile',
            schemaPointer: '#',
            message: error instanceof Error ? error.message : 'Engine compilation failed.',
          },
        ]);
      }
    },
    [schemaFormat, selectedInspectPath, wt],
  );

  const handleSchemaChange = (next: string) => {
    setSchemaText(next);
    if (compileTimerRef.current) clearTimeout(compileTimerRef.current);
    compileTimerRef.current = setTimeout(() => {
      runSchemaCompile(next);
    }, SCHEMA_COMPILE_DEBOUNCE_MS);
  };

  const handleApplyData = () => {
    if (!wt.compiled) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataText);
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Invalid JSON in Data editor.');
      return;
    }
    try {
      importStructuredData(wt.engine, parsed, { mode: 'replace' });
      setDataError(null);
      setDataDirtyFromForm(false);
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Failed to apply data JSON.');
    }
  };

  const handleSyncFromForm = () => {
    if (!wt.compiled) return;
    try {
      const domain = toStructuredData(wt.engine, { includeComputed: false });
      setDataText(formatJson(domain));
      setDataError(null);
      setDataDirtyFromForm(false);
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Unable to export form data.');
    }
  };

  const handleSelectPreset = (nextPresetId: string) => {
    if (compileTimerRef.current) clearTimeout(compileTimerRef.current);
    const preset = getPresetById(nextPresetId);
    const nextCompiled = compileInitialPreset(preset.schema, preset.schemaFormat);
    if (!nextCompiled) return;

    setSchemaFormat(preset.schemaFormat);
    setPresetId(preset.id);
    setSchemaText(formatJson(preset.schema));
    setDataText(formatJson(preset.data));
    setSchemaParseError(null);
    setCompileIssues([]);
    setDataError(null);
    setDataDirtyFromForm(false);
    setShareStatus(null);
    setStagedCommands([]);
    setCompiledState(nextCompiled);

    wt.compile(nextCompiled.coreSchema);
    try {
      importStructuredData(wt.engine, preset.data, { mode: 'replace' });
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Failed to import preset data.');
    }

    const paths = collectSchemaFieldPaths(nextCompiled.schemaObject);
    setSelectedInspectPath(paths[0] ?? '');
  };

  const handleSwitchFormat = (nextFormat: SchemaFormat) => {
    if (nextFormat === schemaFormat) return;
    const formatPresets = getPresetsByFormat(nextFormat);
    const first = formatPresets[0];
    if (first) {
      handleSelectPreset(first.id);
    } else {
      setSchemaFormat(nextFormat);
    }
  };

  const buildSharePayload = (): SharePayload | null => {
    if (!compiledState) return null;
    const schema = compiledState.rawSchema;
    if (shareMode === ShareMode.State) {
      return {
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.State,
        schemaFormat: compiledState.schemaFormat,
        preset: presetId,
        schema,
        state: wt.exportState(),
      };
    }
    const domainData = toStructuredData(wt.engine, { includeComputed: false });
    return {
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat: compiledState.schemaFormat,
      preset: presetId,
      schema,
      data: domainData as Record<string, unknown>,
    };
  };

  const handleShareLink = async () => {
    const payload = buildSharePayload();
    if (!payload) {
      setShareStatus({ kind: 'error', message: 'Compile a valid schema before sharing.' });
      return;
    }
    const encoded = await encodeSharePayload(payload);
    if (!encoded.ok) {
      setShareStatus({
        kind: 'error',
        message: encoded.message,
        showDownload: encoded.reason === 'oversized',
      });
      return;
    }
    if (typeof window !== 'undefined') {
      const nextUrl = `${window.location.pathname}${window.location.search}${encoded.hash}`;
      window.history.replaceState(null, '', nextUrl);
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(window.location.href);
        } catch {
          /* clipboard may be blocked in headless or HTTP contexts */
        }
      }
    }
    setShareStatus({
      kind: 'ok',
      message: `Share link updated (${encoded.compressedBytes} bytes, ${encoded.compressed ? 'deflate-raw' : 'raw'}).`,
    });
  };

  const handleDownloadJson = () => {
    const payload = buildSharePayload();
    if (!payload) return;
    triggerJsonDownload(`welltaut-playground-${presetId}-${shareMode}.json`, payload);
    setShareStatus({ kind: 'ok', message: `Downloaded ${shareMode} JSON payload.` });
  };

  const handleLoadJsonFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const text = await file.text();
    const parsed = parseUploadedPayload(text);
    if (!parsed.ok) {
      setShareStatus({ kind: 'error', message: parsed.message });
      return;
    }
    applyDecodedPayload(parsed.payload);
  };

  // Create a distinct focus controller per engine generation so child refs survive attachment.
  const focusController = useMemo(() => {
    void wt.engine;
    return new WtFocusController();
  }, [wt.engine]);
  const subscribeFocusLifecycle = useCallback(() => {
    focusController.attach(wt.engine);
    return () => {
      focusController.detach(wt.engine);
    };
  }, [focusController, wt.engine]);
  const getFocusSnapshot = useCallback(() => null, []);
  useSyncExternalStore(subscribeFocusLifecycle, getFocusSnapshot, getFocusSnapshot);

  const requestFocus = useCallback(
    (path: string): FocusRequestResult => focusController.requestFocus(path),
    [focusController],
  );
  const cancelFocusRequest = useCallback(() => {
    focusController.cancelFocusRequest();
  }, [focusController]);
  const registerFocusTarget = useCallback(
    (path: string, element: HTMLElement | null): (() => void) =>
      focusController.registerTarget(path, element, wt.engine),
    [focusController, wt.engine],
  );
  const registerFieldMount = useCallback(
    (path: string): (() => void) => focusController.registerFieldMount(path, wt.engine),
    [focusController, wt.engine],
  );

  const handleRunStressTest = () => {
    const preset = getPresetById(presetId);
    if (!preset.stressTest) return;
    wt.dispatch({
      type: CommandType.SetValue,
      path: preset.stressTest.fieldPath,
      payload: preset.stressTest.input,
      origin: CommandOrigin.User,
    });
    setDataDirtyFromForm(true);
    setOutputTab(OutputTab.Validation);
  };

  const handleFocusIssue = (issue: ValidationIssue) => {
    const result = focusIssueTarget(issue, requestFocus);
    if (result.outcome === 'pending' || result.outcome === 'focused') {
      setOutputTab(OutputTab.Form);
    }
  };

  const engineContextValue = useMemo<WtEngineContextValue>(
    () => ({
      engine: wt.engine,
      validation: wt.validation,
      resolveUiField: wt.resolveUiField,
    }),
    [wt.engine, wt.resolveUiField, wt.validation],
  );

  const formContextValue = useMemo<WtFormContextValue>(
    () => ({
      engine: wt,
      submitted: false,
      requestFocus,
      cancelFocusRequest,
      registerFocusTarget,
      registerFieldMount,
    }),
    [wt, requestFocus, cancelFocusRequest, registerFocusTarget, registerFieldMount],
  );

  const activePreset = getPresetById(presetId);
  const fieldPaths = compiledState ? collectSchemaFieldPaths(compiledState.schemaObject) : [];
  const objectScopes = compiledState ? collectObjectScopes(compiledState.schemaObject) : [];

  let parsedDataForCheck: unknown = {};
  try {
    const parsed: unknown = JSON.parse(dataText);
    if (isRecord(parsed)) parsedDataForCheck = parsed;
  } catch {
    /* keep empty object for fallback */
  }

  return (
    <div className="space-y-4">
      {/* Toolbar */}
      <div className="rounded border border-line bg-surface p-3 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-base font-semibold text-foreground">WellTaut Playground</h1>
            <span className="rounded border border-brand bg-brand-soft px-2 py-0.5 font-mono text-xs font-medium text-foreground">
              {PLAYGROUND_VERSION_LABEL}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded border border-line bg-page p-0.5 text-xs">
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
              value={presetId}
              options={getPresetsByFormat(schemaFormat).map((preset) => ({
                value: preset.id,
                label: preset.name,
              }))}
              onChange={handleSelectPreset}
              className="min-w-[210px]"
            />

            <div className="flex items-center gap-1 rounded border border-line bg-page p-0.5 text-xs">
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
              className="cursor-pointer rounded bg-brand px-3 py-1.5 text-xs font-semibold text-on-brand hover:bg-brand-hover transition-colors"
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
              onClick={() => handleSelectPreset(presetId)}
              className="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
            >
              Reset
            </button>
          </div>
        </div>

        <p className="text-xs text-muted">{activePreset.description}</p>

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
                    <div className="text-xs mt-0.5">
                      Keeping last valid compiled schema mounted.
                    </div>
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

                {compiledState &&
                compiledState.lintDiagnostics.length > 0 &&
                compileIssues.length === 0 ? (
                  <div className="rounded border border-line bg-page px-3 py-2 text-xs text-dim space-y-1">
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
                  <kbd className="rounded border border-line bg-page px-1 font-mono">
                    Cmd/Ctrl+Enter
                  </kbd>
                  . Form edits never overwrite unsaved JSON here.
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
                {...(activePreset.samplePreviewCommands
                  ? { sampleCommands: activePreset.samplePreviewCommands }
                  : {})}
                {...(activePreset.stressTest ? { stressTest: activePreset.stressTest } : {})}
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
