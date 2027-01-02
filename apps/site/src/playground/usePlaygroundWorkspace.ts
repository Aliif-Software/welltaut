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
import {
  useCallback,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
} from 'react';

import { focusIssueTarget } from '../../../shared/issue-focus';
import {
  compileAnySchema,
  compileInitialPreset,
  type CompiledState,
  formatJson,
  triggerJsonDownload,
} from '../../../shared/playground/compile';
import {
  InputTab,
  OutputTab,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
  type PresetId,
} from '../../../shared/playground/constants';
import { createDeterministicEngineConfig } from '../../../shared/playground/determinism';
import { createLoadGuard, loadSharedPayload } from '../../../shared/playground/load-payload';
import { DEFAULT_PRESET, getPresetById, getPresetsByFormat } from '../../../shared/playground/presets';
import { collectObjectScopes, collectSchemaFieldPaths, isRecord } from '../../../shared/playground/schema-utils';
import {
  decodeShareHash,
  encodeSharePayload,
  readUploadedPayload,
  type SharePayload,
} from '../../../shared/playground/share';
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

  const [loads] = useState(createLoadGuard);
  // Reset on actual unmount. StrictMode replays layout and passive effects.
  useInsertionEffect(() => loads.reset, [loads]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const seededInitialDataRef = useRef(false);
  const hashCheckedRef = useRef(false);

  useLayoutEffect(() => {
    if (seededInitialDataRef.current || !wt.compiled) return;
    seededInitialDataRef.current = true;
    try {
      importStructuredData(wt.engine, startPreset.data, { mode: 'replace' });
    } catch (error) {
      setDataError(error instanceof Error ? error.message : 'Failed to import initial data.');
    }
  }, [wt.compiled, wt.engine, startPreset]);

  const applyDecodedPayload = useCallback(
    (payload: SharePayload) => {
      try {
        const next = loadSharedPayload(payload, wt.engine, wt.compile);
        loads.reset();
        setSchemaFormat(next.compiled.schemaFormat);
        setPresetId(getPresetsByFormat(next.compiled.schemaFormat).find((p) => p.id === payload.preset)?.id ?? '');
        setSchemaText(next.schemaText);
        setSchemaParseError(null);
        setCompileIssues([]);
        setCompiledState(next.compiled);
        setStagedCommands([]);
        setSelectedInspectPath(next.selectedPath);
        setDataText(next.dataText);
        setDataError(null);
        setDataDirtyFromForm(false);
        setShareStatus({ kind: 'ok', message: next.message });
      } catch (error) {
        setShareStatus({
          kind: 'error',
          message: error instanceof Error ? error.message : 'Failed to load shared payload.',
        });
      }
    },
    [wt, loads],
  );

  useLayoutEffect(() => {
    if (hashCheckedRef.current || !seededInitialDataRef.current) return;
    hashCheckedRef.current = true;
    const rawHash = initialHash !== undefined ? initialHash : typeof window !== 'undefined' ? window.location.hash : '';
    if (rawHash.length > 1) {
      const finishRead = loads.begin(wt.validation);
      void decodeShareHash(rawHash).then((decoded) => {
        if (!finishRead()) return;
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
  }, [initialHash, loads, wt.validation, applyDecodedPayload]);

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
        if (!paths.includes(selectedInspectPath)) {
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
    loads.scheduleCompile(() => runSchemaCompile(next));
  };

  const shareSeqRef = useRef(0);

  const handleApplyData = () => {
    if (!wt.compiled) return;
    loads.cancelCompile();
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
    shareSeqRef.current += 1;
    loads.reset();
    const preset = getPresetById(nextPresetId);
    const nextCompiled = compileInitialPreset(preset.schema, preset.schemaFormat);
    if (!nextCompiled) return;
    try {
      wt.compile(nextCompiled.coreSchema);
    } catch (error) {
      setSchemaParseError(error instanceof Error ? error.message : 'Failed to compile preset.');
      return;
    }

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
        ...(presetId ? { preset: presetId } : {}),
        schema,
        state: wt.exportState(),
      };
    }
    const domainData = toStructuredData(wt.engine, { includeComputed: false });
    return {
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat: compiledState.schemaFormat,
      ...(presetId ? { preset: presetId } : {}),
      schema,
      data: domainData as Record<string, unknown>,
    };
  };

  const handleShareLink = async () => {
    const seq = ++shareSeqRef.current;
    const payload = buildSharePayload();
    if (!payload) {
      setShareStatus({ kind: 'error', message: 'Compile a valid schema before sharing.' });
      return;
    }
    const encoded = await encodeSharePayload(payload);
    if (seq !== shareSeqRef.current) return;
    if (!encoded.ok) {
      setShareStatus({
        kind: 'error',
        message: encoded.message,
        showDownload: encoded.reason === 'oversized',
      });
      return;
    }
    let copied = false;
    if (typeof window !== 'undefined') {
      const nextUrl = `${window.location.pathname}${window.location.search}${encoded.hash}`;
      window.history.replaceState(null, '', nextUrl);
      if (navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(window.location.href);
          copied = true;
        } catch {
          /* clipboard may be blocked in headless or HTTP contexts */
        }
        if (seq !== shareSeqRef.current) return;
      }
    }
    setShareStatus({
      kind: 'ok',
      message: copied ? 'Share link copied.' : 'Share link updated in the address bar.',
    });
  };

  const handleDownloadJson = () => {
    try {
      const payload = buildSharePayload();
      if (!payload) return;
      triggerJsonDownload(`welltaut-playground-${presetId || 'custom'}-${shareMode}.json`, payload);
      setShareStatus({ kind: 'ok', message: `Downloaded ${shareMode} JSON payload.` });
    } catch (error) {
      setShareStatus({ kind: 'error', message: error instanceof Error ? error.message : 'Unable to download JSON.' });
    }
  };

  const handleLoadJsonFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    shareSeqRef.current += 1;
    setShareStatus(null);
    const finishRead = loads.begin(wt.validation);
    const parsed = await readUploadedPayload(file);
    if (!finishRead()) return;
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
    if (!presetId) return;
    const preset = getPresetById(presetId);
    if (!preset.stressTest || !Object.hasOwn(wt.engine.getSchema(), preset.stressTest.fieldPath)) return;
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

  const activePreset = presetId ? getPresetById(presetId) : undefined;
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
    setDataText: (text: string) => {
      loads.cancelRead();
      setDataText(text);
    },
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
