import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnDestroy,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import {
  CommandOrigin,
  CommandType,
  importStructuredData,
  toStructuredData,
  type ActionCommand,
  type ValidationIssue,
} from '@welltaut/core';
import { type JsonSchemaIssue } from '@welltaut/json-schema';

import { focusIssueTarget } from '../../../../../shared/issue-focus';
import {
  compileAnySchema,
  type CompiledState,
  formatJson,
  triggerJsonDownload,
} from '../../../../../shared/playground/compile';
import {
  InputTab,
  OutputTab,
  PLAYGROUND_VERSION_LABEL,
  SCHEMA_COMPILE_DEBOUNCE_MS,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from '../../../../../shared/playground/constants';
import { DEFAULT_PRESET, getPresetById, getPresetsByFormat } from '../../../../../shared/playground/presets';
import { collectObjectScopes, collectSchemaFieldPaths, isRecord } from '../../../../../shared/playground/schema-utils';
import {
  decodeShareHash,
  encodeSharePayload,
  parseUploadedPayload,
  type SharePayload,
} from '../../../../../shared/playground/share';
import { CodeEditorComponent } from './code-editor.component';
import { InspectorPanelComponent } from './inspector-panel.component';
import { PlaygroundEngineService } from './playground-engine.service';
import { PlaygroundFormRendererComponent } from './playground-form-renderer.component';
import { SelectMenuComponent } from './select-menu.component';
import { ValidationPanelComponent } from './validation-panel.component';
interface ShareStatus {
  readonly kind: 'ok' | 'error';
  readonly message: string;
  readonly showDownload?: boolean;
}

@Component({
  selector: 'app-playground',
  standalone: true,
  imports: [
    CodeEditorComponent,
    PlaygroundFormRendererComponent,
    InspectorPanelComponent,
    SelectMenuComponent,
    ValidationPanelComponent,
  ],
  providers: [PlaygroundEngineService],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './playground.component.html',
})
export class PlaygroundComponent implements OnDestroy {
  readonly versionLabel = PLAYGROUND_VERSION_LABEL;
  readonly InputTab = InputTab;
  readonly OutputTab = OutputTab;
  readonly SchemaFormat = SchemaFormat;
  readonly ShareMode = ShareMode;

  private readonly engineService = inject(PlaygroundEngineService);
  private readonly fileInputRef = viewChild<ElementRef<HTMLInputElement>>('fileInput');
  private compileTimer: ReturnType<typeof setTimeout> | null = null;

  readonly schemaFormat = signal<SchemaFormat>(DEFAULT_PRESET.schemaFormat);
  readonly presetId = signal<string>(DEFAULT_PRESET.id);
  readonly availablePresets = computed(() => getPresetsByFormat(this.schemaFormat()));
  readonly presetOptions = computed(() =>
    this.availablePresets().map((preset) => ({ value: preset.id, label: preset.name })),
  );
  readonly inputTab = signal<InputTab>(InputTab.Schema);
  readonly outputTab = signal<OutputTab>(OutputTab.Form);
  readonly shareMode = signal<ShareMode>(ShareMode.Inputs);

  readonly schemaText = signal(formatJson(DEFAULT_PRESET.schema));
  readonly dataText = signal(formatJson(DEFAULT_PRESET.data));
  readonly dataDirtyFromForm = signal(false);

  readonly compiledState = signal<CompiledState | null>(null);
  readonly compileIssues = signal<readonly JsonSchemaIssue[]>([]);
  readonly schemaParseError = signal<string | null>(null);
  readonly dataError = signal<string | null>(null);
  readonly shareStatus = signal<ShareStatus | null>(null);
  readonly selectedInspectPath = signal('');
  readonly stagedCommands = signal<readonly ActionCommand[]>([]);

  readonly activePreset = computed(() => getPresetById(this.presetId()));
  readonly fieldPaths = computed(() => {
    const state = this.compiledState();
    return state ? collectSchemaFieldPaths(state.schemaObject) : [];
  });
  readonly objectScopes = computed(() => {
    const state = this.compiledState();
    return state ? collectObjectScopes(state.schemaObject) : [];
  });
  readonly parsedDataForCheck = computed<unknown>(() => {
    try {
      const parsed: unknown = JSON.parse(this.dataText());
      return isRecord(parsed) ? parsed : {};
    } catch {
      return {};
    }
  });

  constructor() {
    this.selectPreset(DEFAULT_PRESET.id);
    if (typeof window !== 'undefined' && window.location.hash.length > 1) {
      void decodeShareHash(window.location.hash).then((decoded) => {
        if (decoded.ok) {
          this.applyDecodedPayload(decoded.payload);
        } else if (decoded.reason !== 'empty') {
          this.shareStatus.set({
            kind: 'error',
            message: `Invalid share link: ${decoded.message} Using default preset.`,
          });
        }
      });
    }
  }

  ngOnDestroy(): void {
    if (this.compileTimer) clearTimeout(this.compileTimer);
  }

  switchFormat(nextFormat: SchemaFormat): void {
    if (nextFormat === this.schemaFormat()) return;
    const first = getPresetsByFormat(nextFormat)[0];
    if (first) {
      this.selectPreset(first.id);
    } else {
      this.schemaFormat.set(nextFormat);
    }
  }

  onPresetChange(event: Event): void {
    this.selectPreset((event.target as HTMLSelectElement).value);
  }

  selectPreset(nextPresetId: string): void {
    if (this.compileTimer) clearTimeout(this.compileTimer);
    const preset = getPresetById(nextPresetId);
    const result = compileAnySchema(preset.schema, preset.schemaFormat);
    if (!result.ok) return;
    const compiled = result.state;

    this.schemaFormat.set(preset.schemaFormat);
    this.presetId.set(preset.id);
    this.schemaText.set(formatJson(preset.schema));
    this.dataText.set(formatJson(preset.data));
    this.schemaParseError.set(null);
    this.compileIssues.set([]);
    this.dataError.set(null);
    this.dataDirtyFromForm.set(false);
    this.shareStatus.set(null);
    this.stagedCommands.set([]);
    this.compiledState.set(compiled);

    this.engineService.compile(compiled.coreSchema);
    try {
      importStructuredData(this.engineService.engine, preset.data, { mode: 'replace' });
    } catch (error) {
      this.dataError.set(error instanceof Error ? error.message : 'Failed to import preset data.');
    }

    const paths = collectSchemaFieldPaths(compiled.schemaObject);
    this.selectedInspectPath.set(paths[0] ?? '');
  }

  onSchemaTextChange(next: string): void {
    this.schemaText.set(next);
    if (this.compileTimer) clearTimeout(this.compileTimer);
    this.compileTimer = setTimeout(() => {
      this.runSchemaCompile(next);
    }, SCHEMA_COMPILE_DEBOUNCE_MS);
  }

  private runSchemaCompile(source: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(source);
    } catch (error) {
      this.schemaParseError.set(error instanceof Error ? error.message : 'Invalid JSON syntax.');
      return;
    }
    if (!isRecord(parsed)) {
      this.schemaParseError.set('Schema must be a JSON object.');
      return;
    }
    this.schemaParseError.set(null);

    const compilation = compileAnySchema(parsed, this.schemaFormat());
    if (!compilation.ok) {
      this.compileIssues.set(compilation.issues);
      return;
    }

    this.compileIssues.set([]);
    const nextState = compilation.state;
    try {
      this.engineService.compile(nextState.coreSchema);
      this.compiledState.set(nextState);
      this.stagedCommands.set([]);
      const paths = collectSchemaFieldPaths(nextState.schemaObject);
      if (paths.length > 0 && !paths.includes(this.selectedInspectPath())) {
        this.selectedInspectPath.set(paths[0] ?? '');
      }
    } catch (error) {
      this.compileIssues.set([
        {
          code: 'schema',
          keyword: 'compile',
          schemaPointer: '#',
          message: error instanceof Error ? error.message : 'Engine compilation failed.',
        },
      ]);
    }
  }

  applyData(): void {
    if (!this.engineService.engine.isCompiled()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.dataText());
    } catch (error) {
      this.dataError.set(error instanceof Error ? error.message : 'Invalid JSON in Data editor.');
      return;
    }
    try {
      importStructuredData(this.engineService.engine, parsed, { mode: 'replace' });
      this.dataError.set(null);
      this.dataDirtyFromForm.set(false);
    } catch (error) {
      this.dataError.set(error instanceof Error ? error.message : 'Failed to apply data JSON.');
    }
  }

  syncFromForm(): void {
    if (!this.engineService.engine.isCompiled()) return;
    try {
      const domain = toStructuredData(this.engineService.engine, { includeComputed: false });
      this.dataText.set(formatJson(domain));
      this.dataError.set(null);
      this.dataDirtyFromForm.set(false);
    } catch (error) {
      this.dataError.set(error instanceof Error ? error.message : 'Unable to export form data.');
    }
  }

  onInspectField(path: string): void {
    this.selectedInspectPath.set(path);
    this.outputTab.set(OutputTab.Inspect);
  }

  focusIssue(issue: ValidationIssue): void {
    const result = focusIssueTarget(issue, (candidate) => this.engineService.requestFocus(candidate));
    if (result.outcome === 'pending' || result.outcome === 'focused') {
      this.outputTab.set(OutputTab.Form);
    }
  }

  runStressTest(): void {
    const stress = this.activePreset().stressTest;
    if (!stress) return;
    this.engineService.dispatch({
      type: CommandType.SetValue,
      path: stress.fieldPath,
      payload: stress.input,
      origin: CommandOrigin.User,
    });
    this.dataDirtyFromForm.set(true);
    this.outputTab.set(OutputTab.Validation);
  }

  private buildSharePayload(): SharePayload | null {
    const state = this.compiledState();
    if (!state) return null;
    const schema = state.rawSchema;
    if (this.shareMode() === ShareMode.State) {
      return {
        v: SHARE_PAYLOAD_VERSION,
        mode: ShareMode.State,
        schemaFormat: state.schemaFormat,
        preset: this.presetId(),
        schema,
        state: this.engineService.engine.exportState(),
      };
    }
    const domain = toStructuredData(this.engineService.engine, { includeComputed: false });
    return {
      v: SHARE_PAYLOAD_VERSION,
      mode: ShareMode.Inputs,
      schemaFormat: state.schemaFormat,
      preset: this.presetId(),
      schema,
      data: domain as Record<string, unknown>,
    };
  }

  async shareLink(): Promise<void> {
    const payload = this.buildSharePayload();
    if (!payload) {
      this.shareStatus.set({ kind: 'error', message: 'Compile a valid schema before sharing.' });
      return;
    }
    const encoded = await encodeSharePayload(payload);
    if (!encoded.ok) {
      this.shareStatus.set({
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
          /* clipboard may be blocked */
        }
      }
    }
    this.shareStatus.set({
      kind: 'ok',
      message: `Share link updated (${encoded.compressedBytes} bytes, ${encoded.compressed ? 'deflate-raw' : 'raw'}).`,
    });
  }

  downloadJson(): void {
    const payload = this.buildSharePayload();
    if (!payload) return;
    triggerJsonDownload(`welltaut-playground-${this.presetId()}-${this.shareMode()}.json`, payload);
    this.shareStatus.set({ kind: 'ok', message: `Downloaded ${this.shareMode()} JSON payload.` });
  }

  openFilePicker(): void {
    this.fileInputRef()?.nativeElement.click();
  }

  async onLoadJsonFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const parsed = parseUploadedPayload(await file.text());
    if (!parsed.ok) {
      this.shareStatus.set({ kind: 'error', message: parsed.message });
      return;
    }
    this.applyDecodedPayload(parsed.payload);
  }

  private applyDecodedPayload(payload: SharePayload): void {
    const resolvedSchema = payload.schema ?? getPresetById(payload.preset).schema;
    const nextFormat = payload.schemaFormat ?? SchemaFormat.JsonSchema;
    const result = compileAnySchema(resolvedSchema, nextFormat);
    if (!result.ok) {
      this.shareStatus.set({
        kind: 'error',
        message: 'Shared schema failed compilation. Keeping the active preset.',
      });
      return;
    }
    const compiled = result.state;
    this.schemaFormat.set(nextFormat);
    this.presetId.set(payload.preset ?? this.presetId());
    this.schemaText.set(formatJson(resolvedSchema));
    this.schemaParseError.set(null);
    this.compileIssues.set([]);
    this.compiledState.set(compiled);
    this.stagedCommands.set([]);
    this.engineService.compile(compiled.coreSchema);

    const paths = collectSchemaFieldPaths(compiled.schemaObject);
    this.selectedInspectPath.set(paths[0] ?? '');

    if (payload.mode === ShareMode.Inputs) {
      try {
        importStructuredData(this.engineService.engine, payload.data, { mode: 'replace' });
        this.dataText.set(formatJson(payload.data));
        this.dataError.set(null);
        this.dataDirtyFromForm.set(false);
        this.shareStatus.set({ kind: 'ok', message: 'Loaded shared inputs payload.' });
      } catch (error) {
        this.dataError.set(error instanceof Error ? error.message : 'Failed to import shared data.');
      }
    } else {
      try {
        this.engineService.engine.importState(payload.state);
        const exported = toStructuredData(this.engineService.engine, { includeComputed: false });
        this.dataText.set(formatJson(exported));
        this.dataError.set(null);
        this.dataDirtyFromForm.set(false);
        this.shareStatus.set({
          kind: 'ok',
          message: 'Loaded exact exported engine state snapshot.',
        });
      } catch (error) {
        this.shareStatus.set({
          kind: 'error',
          message: error instanceof Error ? error.message : 'Failed to import shared engine state.',
        });
      }
    }
  }
}
