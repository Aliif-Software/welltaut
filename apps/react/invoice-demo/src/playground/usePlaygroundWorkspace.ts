import {
  CommandOrigin,
  CommandType,
  importStructuredData,
  toStructuredData,
  type ActionCommand,
  type ValidationIssue,
} from '@welltaut/core';
import { type JsonSchemaIssue } from '@welltaut/json-schema';
import {
  useWtEngine,
  WtFocusController,
  type FocusRequestResult,
  type WtEngineContextValue,
  type WtFormContextValue,
} from '@welltaut/react';
import { useCallback, useMemo, useRef, useState, useSyncExternalStore, type ChangeEvent } from 'react';

import { focusIssueTarget } from '../../../../shared/issue-focus';
import {
  compileAnySchema,
  compileInitialPreset,
  type CompiledState,
  formatJson,
  triggerJsonDownload,
} from '../../../../shared/playground/compile';
import {
  InputTab,
  OutputTab,
  SCHEMA_COMPILE_DEBOUNCE_MS,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
  type PresetId,
} from '../../../../shared/playground/constants';
import { createDeterministicEngineConfig } from '../../../../shared/playground/determinism';
import { DEFAULT_PRESET, getPresetById, getPresetsByFormat } from '../../../../shared/playground/presets';
import { collectObjectScopes, collectSchemaFieldPaths, isRecord } from '../../../../shared/playground/schema-utils';
import {
  decodeShareHash,
  encodeSharePayload,
  parseUploadedPayload,
  type SharePayload,
} from '../../../../shared/playground/share';
export interface PlaygroundWorkspaceProps {
  readonly initialPresetId?: PresetId;
  readonly initialHash?: string;
}

export function usePlaygroundWorkspace({ initialPresetId, initialHash }: PlaygroundWorkspaceProps) {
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
            message: error instanceof Error ? error.message : 'Failed to import shared engine state.',
          });
        }
      }
    },
    [presetId, wt],
  );

  // Decode untrusted URL hash once on mount (no useEffect).
  if (!hashCheckedRef.current) {
    hashCheckedRef.current = true;
    const rawHash = initialHash !== undefined ? initialHash : typeof window !== 'undefined' ? window.location.hash : '';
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

  return {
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
  };
}
