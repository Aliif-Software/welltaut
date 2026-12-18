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

import { focusIssueTarget } from '../../../../../shared/issue-focus';
import {
  InputTab,
  OutputTab,
  PLAYGROUND_VERSION_LABEL,
  SCHEMA_COMPILE_DEBOUNCE_MS,
  SHARE_PAYLOAD_VERSION,
  SchemaFormat,
  ShareMode,
} from '../../../../../shared/playground/constants';
import {
  DEFAULT_PRESET,
  getPresetById,
  getPresetsByFormat,
} from '../../../../../shared/playground/presets';
import {
  collectObjectScopes,
  collectSchemaFieldPaths,
  isRecord,
  nativeSchemaToViewModel,
  type JsonObjectSchema,
} from '../../../../../shared/playground/schema-utils';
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

interface CompiledState {
  readonly schemaFormat: SchemaFormat;
  readonly rawSchema: Record<string, unknown>;
  readonly schemaObject: JsonObjectSchema;
  readonly coreSchema: WtSchema | AuthoringSchema;
  readonly compiled: CompiledJsonSchema | null;
  readonly lintDiagnostics: readonly SchemaLintIssue[];
}

interface ShareStatus {
  readonly kind: 'ok' | 'error';
  readonly message: string;
  readonly showDownload?: boolean;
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
      return {
        ok: true,
        state: {
          schemaFormat: format,
          rawSchema: schema,
          schemaObject: nativeSchemaToViewModel(nativeSchema),
          coreSchema: nativeSchema,
          compiled: null,
          lintDiagnostics: lintSchema(nativeSchema as WtSchema).issues,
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
  return {
    ok: true,
    state: {
      schemaFormat: format,
      rawSchema: schema,
      schemaObject: schema as JsonObjectSchema,
      coreSchema: result.value.coreSchema,
      compiled: result.value,
      lintDiagnostics: lintSchema(result.value.coreSchema).issues,
    },
  };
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
  template: `
    <div class="space-y-4">
      <!-- Toolbar -->
      <div class="rounded border border-line bg-surface p-3 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2">
            <h1 class="text-base font-semibold text-foreground">WellTaut Playground</h1>
            <span
              class="rounded border border-brand bg-brand-soft px-2 py-0.5 font-mono text-xs font-medium text-foreground"
            >
              {{ versionLabel }}
            </span>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <div class="flex items-center gap-1 rounded border border-line bg-page p-0.5 text-xs">
              <button
                type="button"
                data-testid="format-json-schema"
                [attr.aria-pressed]="schemaFormat() === SchemaFormat.JsonSchema"
                (click)="switchFormat(SchemaFormat.JsonSchema)"
                [class]="
                  schemaFormat() === SchemaFormat.JsonSchema
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                JSON Schema
              </button>
              <button
                type="button"
                data-testid="format-welltaut"
                [attr.aria-pressed]="schemaFormat() === SchemaFormat.WellTaut"
                (click)="switchFormat(SchemaFormat.WellTaut)"
                [class]="
                  schemaFormat() === SchemaFormat.WellTaut
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                WellTaut
              </button>
            </div>

            <app-select-menu
              ariaLabel="Select preset"
              testId="preset-selector"
              [value]="presetId()"
              [options]="presetOptions()"
              (valueChange)="selectPreset($event)"
              hostClass="min-w-[210px]"
            />

            <div class="flex items-center gap-1 rounded border border-line bg-page p-0.5 text-xs">
              <button
                type="button"
                data-testid="share-mode-inputs"
                [attr.aria-pressed]="shareMode() === ShareMode.Inputs"
                (click)="shareMode.set(ShareMode.Inputs)"
                [class]="
                  shareMode() === ShareMode.Inputs
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                Inputs
              </button>
              <button
                type="button"
                data-testid="share-mode-state"
                [attr.aria-pressed]="shareMode() === ShareMode.State"
                (click)="shareMode.set(ShareMode.State)"
                [class]="
                  shareMode() === ShareMode.State
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                Exact State
              </button>
            </div>

            <button
              type="button"
              data-testid="share-link-btn"
              (click)="shareLink()"
              class="cursor-pointer rounded bg-brand px-3 py-1.5 text-xs font-semibold text-on-brand hover:bg-brand-hover transition-colors"
            >
              Share Link
            </button>

            <button
              type="button"
              (click)="downloadJson()"
              class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
            >
              Download JSON
            </button>

            <button
              type="button"
              (click)="openFilePicker()"
              class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
            >
              Load JSON
            </button>
            <input
              #fileInput
              type="file"
              accept="application/json,.json"
              class="hidden"
              (change)="onLoadJsonFile($event)"
            />

            <button
              type="button"
              data-testid="reset-preset-btn"
              (click)="selectPreset(presetId())"
              class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors"
            >
              Reset
            </button>
          </div>
        </div>

        <p class="text-xs text-muted">{{ activePreset().description }}</p>

        @if (shareStatus(); as status) {
          <div
            role="status"
            data-testid="share-status-banner"
            [class]="
              status.kind === 'error'
                ? 'flex flex-wrap items-center justify-between gap-2 rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger'
                : 'flex flex-wrap items-center justify-between gap-2 rounded border border-line border-l-4 border-l-brand bg-surface px-3 py-2 text-xs font-medium text-foreground'
            "
          >
            <span>{{ status.message }}</span>
            @if (status.showDownload) {
              <button
                type="button"
                (click)="downloadJson()"
                class="rounded border border-danger bg-surface px-2 py-0.5 text-xs font-medium text-danger hover:bg-danger-soft"
              >
                Download JSON fallback
              </button>
            }
          </div>
        }
      </div>

      <!-- Main Split Workspace -->
      <div class="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <!-- Left Pane: Inputs -->
        <section class="flex flex-col rounded border border-line bg-surface min-h-[540px]">
          <div class="flex items-center justify-between border-b border-line px-3 py-2">
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="input-tab-schema"
                [attr.aria-pressed]="inputTab() === InputTab.Schema"
                (click)="inputTab.set(InputTab.Schema)"
                [class]="
                  inputTab() === InputTab.Schema
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                Schema (JSON)
              </button>
              <button
                type="button"
                data-testid="input-tab-data"
                [attr.aria-pressed]="inputTab() === InputTab.Data"
                (click)="inputTab.set(InputTab.Data)"
                [class]="
                  inputTab() === InputTab.Data
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                Data (JSON)
                @if (dataDirtyFromForm()) {
                  <span
                    data-testid="data-dirty-badge"
                    [class]="
                      inputTab() === InputTab.Data
                        ? 'ml-1.5 rounded border border-on-brand/40 bg-brand-hover px-1.5 py-0.5 text-xs font-semibold text-on-brand'
                        : 'ml-1.5 rounded bg-brand px-1.5 py-0.5 text-xs text-on-brand'
                    "
                  >
                    Form changed
                  </span>
                }
              </button>
            </div>

            @if (inputTab() === InputTab.Data) {
              <div class="flex items-center gap-1.5">
                <button
                  type="button"
                  data-testid="sync-from-form-btn"
                  (click)="syncFromForm()"
                  class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover"
                >
                  Sync from Form
                </button>
                <button
                  type="button"
                  data-testid="apply-data-btn"
                  (click)="applyData()"
                  class="cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand hover:bg-brand-hover"
                >
                  Apply Data
                </button>
              </div>
            } @else {
              @if (schemaParseError() || compileIssues().length > 0) {
                <span class="text-xs font-medium text-danger">Error · last valid active</span>
              } @else {
                <span class="text-xs text-muted">Auto-compiles as you edit</span>
              }
            }
          </div>

          <div class="flex-1 flex flex-col p-3 gap-2">
            @if (inputTab() === InputTab.Schema) {
              @if (schemaParseError(); as err) {
                <div
                  role="alert"
                  data-testid="schema-error-banner"
                  class="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger"
                >
                  <strong class="font-semibold">JSON syntax error:</strong> {{ err }}
                  <div class="text-xs mt-0.5">Keeping last valid compiled schema mounted.</div>
                </div>
              }
              @if (compileIssues().length > 0) {
                <div
                  role="alert"
                  data-testid="schema-compile-banner"
                  class="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger space-y-1"
                >
                  <div class="font-semibold">
                    Compile failed ({{ compileIssues().length }}
                    {{ compileIssues().length === 1 ? 'issue' : 'issues' }}) — last valid schema
                    remains active.
                  </div>
                  @for (issue of compileIssues(); track $index) {
                    <div class="font-mono text-xs">
                      {{ issue.schemaPointer }} · {{ issue.message }}
                    </div>
                  }
                </div>
              }
              @if (compiledState()?.lintDiagnostics?.length && compileIssues().length === 0) {
                <div
                  class="rounded border border-line bg-page px-3 py-2 text-xs text-dim space-y-1"
                >
                  <div class="font-semibold text-foreground">
                    Schema lint ({{ compiledState()?.lintDiagnostics?.length }})
                  </div>
                  @for (diag of compiledState()?.lintDiagnostics?.slice(0, 4) ?? []; track $index) {
                    <div class="font-mono">
                      [{{ diag.severity }}] {{ diag.path }}: {{ diag.message }}
                    </div>
                  }
                </div>
              }
              <div class="flex-1 min-h-[380px]">
                <app-code-editor
                  [value]="schemaText()"
                  (valueChange)="onSchemaTextChange($event)"
                  ariaLabel="JSON Schema editor"
                  testId="schema-editor"
                />
              </div>
            } @else {
              @if (dataError(); as err) {
                <div
                  role="alert"
                  data-testid="data-error-banner"
                  class="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger"
                >
                  {{ err }}
                </div>
              }
              <p class="text-xs text-muted">
                Edits apply only when you click <strong>Apply Data</strong> or press
                <kbd class="rounded border border-line bg-page px-1 font-mono">Cmd/Ctrl+Enter</kbd>.
                Form edits never overwrite unsaved JSON here.
              </p>
              <div class="flex-1 min-h-[380px]">
                <app-code-editor
                  [value]="dataText()"
                  (valueChange)="dataText.set($event)"
                  (submitShortcut)="applyData()"
                  ariaLabel="Domain data JSON editor"
                  testId="data-editor"
                />
              </div>
            }
          </div>
        </section>

        <!-- Right Pane: Live Output -->
        <section class="flex flex-col rounded border border-line bg-surface min-h-[540px]">
          <div class="flex items-center justify-between border-b border-line px-3 py-2">
            <div class="flex items-center gap-1.5">
              <button
                type="button"
                data-testid="output-tab-form"
                [attr.aria-pressed]="outputTab() === OutputTab.Form"
                (click)="outputTab.set(OutputTab.Form)"
                [class]="
                  outputTab() === OutputTab.Form
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                Live Form
              </button>
              <button
                type="button"
                data-testid="output-tab-inspect"
                [attr.aria-pressed]="outputTab() === OutputTab.Inspect"
                (click)="outputTab.set(OutputTab.Inspect)"
                [class]="
                  outputTab() === OutputTab.Inspect
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                State &amp; explain()
              </button>
              <button
                type="button"
                data-testid="output-tab-validation"
                [attr.aria-pressed]="outputTab() === OutputTab.Validation"
                (click)="outputTab.set(OutputTab.Validation)"
                [class]="
                  outputTab() === OutputTab.Validation
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-xs font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                Validation &amp; Preview
                @if (stagedCommands().length > 0) {
                  <span
                    [class]="
                      outputTab() === OutputTab.Validation
                        ? 'ml-1.5 rounded border border-on-brand/40 bg-brand-hover px-1.5 py-0.5 text-xs font-semibold text-on-brand'
                        : 'ml-1.5 rounded bg-brand px-1.5 py-0.5 text-xs text-on-brand'
                    "
                  >
                    {{ stagedCommands().length }}
                  </span>
                }
              </button>
            </div>
            <span class="text-xs font-mono text-muted">UTC · 2026-01-15</span>
          </div>

          <div class="flex-1 overflow-auto p-3">
            @if (outputTab() === OutputTab.Form) {
              @if (compiledState(); as state) {
                <form class="space-y-3" (submit)="$event.preventDefault()">
                  <app-playground-form-renderer
                    [schema]="state.schemaObject"
                    (inspectPath)="onInspectField($event)"
                    (formEdit)="dataDirtyFromForm.set(true)"
                  />
                </form>
              } @else {
                <p class="text-xs text-muted">No compiled schema available.</p>
              }
            } @else if (outputTab() === OutputTab.Inspect) {
              <app-inspector-panel
                [fieldPaths]="fieldPaths()"
                [selectedPath]="selectedInspectPath()"
                (selectPath)="selectedInspectPath.set($event)"
              />
            } @else {
              <app-validation-panel
                [schemaFormat]="schemaFormat()"
                [compiledSchema]="compiledState()?.compiled ?? null"
                [dataForCheck]="parsedDataForCheck()"
                [fieldPaths]="fieldPaths()"
                [objectScopes]="objectScopes()"
                [stagedCommands]="stagedCommands()"
                [sampleCommands]="activePreset().samplePreviewCommands ?? []"
                [stressTest]="activePreset().stressTest"
                (stagedCommandsChange)="stagedCommands.set($event)"
                (runStressTest)="runStressTest()"
                (focusIssue)="focusIssue($event)"
                (committed)="dataDirtyFromForm.set(true)"
              />
            }
          </div>
        </section>
      </div>
    </div>
  `,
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
    const result = focusIssueTarget(issue, (candidate) =>
      this.engineService.requestFocus(candidate),
    );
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
        this.dataError.set(
          error instanceof Error ? error.message : 'Failed to import shared data.',
        );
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
