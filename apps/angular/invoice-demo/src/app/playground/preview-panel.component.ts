import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import {
  CommandOrigin,
  CommandType,
  type ActionCommand,
  type EngineValue,
  type ValidationIssue,
} from '@welltaut/core';

import { PlaygroundEngineService } from './playground-engine.service';
import { SelectMenuComponent } from './select-menu.component';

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

@Component({
  selector: 'app-preview-panel',
  standalone: true,
  imports: [SelectMenuComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="space-y-3 rounded border border-line bg-page p-3">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 class="text-xs font-semibold text-foreground">Stage Preview (withPreview())</h3>
          <p class="text-[11px] text-muted">
            Buffer ActionCommand[] edits without mutating committed state.
          </p>
        </div>
        <div class="flex items-center gap-1.5">
          @if (sampleCommands().length > 0) {
            <button
              type="button"
              data-testid="load-sample-preview"
              (click)="loadSample()"
              class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-foreground hover:border-line-hover hover:bg-surface-hover"
            >
              Load sample batch
            </button>
          }
          <button
            type="button"
            data-testid="preview-discard"
            [disabled]="stagedCommands().length === 0"
            (click)="discard()"
            class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-[11px] font-medium text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
          >
            Discard
          </button>
          <button
            type="button"
            data-testid="preview-apply"
            [disabled]="stagedCommands().length === 0 || preview().previewError !== null"
            (click)="apply()"
            class="cursor-pointer rounded border border-brand bg-brand px-2.5 py-1 text-[11px] font-semibold text-on-brand hover:bg-brand-hover disabled:cursor-not-allowed disabled:opacity-40"
          >
            Apply ({{ stagedCommands().length }})
          </button>
        </div>
      </div>

      <div class="flex flex-wrap items-end gap-2">
        <div class="flex-1 min-w-[140px] space-y-1">
          <span class="text-[11px] text-muted">Field path</span>
          <app-select-menu
            ariaLabel="Preview command field path"
            [value]="effectiveDraftPath()"
            [options]="fieldPathOptions()"
            (valueChange)="setDraftPath($event)"
            [mono]="true"
            hostClass="w-full"
          />
        </div>
        <label class="flex-1 min-w-[140px] space-y-1">
          <span class="text-[11px] text-muted">Value (text, null, true, false)</span>
          <input
            type="text"
            aria-label="Preview command value"
            [value]="draftValue()"
            (input)="onDraftValueInput($event)"
            (keydown.enter)="$event.preventDefault(); stage()"
            placeholder="e.g. 450"
            class="w-full rounded border border-line bg-surface px-2 py-1 font-mono text-xs text-foreground"
          />
        </label>
        <button
          type="button"
          data-testid="preview-stage-btn"
          (click)="stage()"
          class="cursor-pointer rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover"
        >
          Stage edit
        </button>
      </div>

      @if (applyError(); as err) {
        <div class="rounded border border-danger bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
          {{ err }}
        </div>
      }
      @if (preview().previewError; as err) {
        <div class="rounded border border-danger bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
          {{ err }}
        </div>
      }

      @if (stagedCommands().length > 0) {
        <div class="space-y-2">
          <ul class="space-y-1">
            @for (cmd of stagedCommands(); track $index) {
              <li
                class="flex items-center justify-between rounded border border-line bg-surface px-2 py-1 font-mono text-[11px]"
              >
                <span>{{ formatCommand(cmd) }}</span>
                <button
                  type="button"
                  (click)="removeAt($index)"
                  class="cursor-pointer rounded border border-danger bg-surface px-2 py-0.5 text-[11px] font-medium text-danger hover:bg-danger-soft"
                  [attr.aria-label]="'Remove staged command ' + ($index + 1)"
                >
                  Remove
                </button>
              </li>
            }
          </ul>

          <div class="overflow-x-auto rounded border border-line bg-surface">
            <table class="w-full text-left text-[11px]">
              <thead class="border-b border-line bg-page text-muted">
                <tr>
                  <th class="px-2 py-1.5 font-medium">Path</th>
                  <th class="px-2 py-1.5 font-medium">Committed</th>
                  <th class="px-2 py-1.5 font-medium">Projected</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-line font-mono">
                @for (row of preview().rows; track row.path) {
                  <tr [class]="row.changed ? 'bg-brand-soft' : ''">
                    <td class="px-2 py-1 text-foreground">{{ row.path }}</td>
                    <td class="px-2 py-1 text-muted">{{ row.committed }}</td>
                    <td class="px-2 py-1 text-foreground font-medium">{{ row.projected }}</td>
                  </tr>
                }
              </tbody>
            </table>
          </div>

          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div class="rounded border border-line bg-surface p-2 text-[11px]">
              <div class="font-semibold text-dim mb-1">
                Committed issues ({{ preview().committedIssues.length }})
              </div>
              @if (preview().committedIssues.length === 0) {
                <span class="text-ok">Ready</span>
              } @else {
                <ul class="space-y-1">
                  @for (issue of preview().committedIssues; track $index) {
                    <li class="text-danger font-mono">
                      {{ issue.path }}: {{ formatIssue(issue) }}
                    </li>
                  }
                </ul>
              }
            </div>
            <div class="rounded border border-line bg-surface p-2 text-[11px]">
              <div class="font-semibold text-dim mb-1">
                Projected issues ({{ preview().projectedIssues.length }})
              </div>
              @if (preview().projectedIssues.length === 0) {
                <span class="text-ok">Ready</span>
              } @else {
                <ul class="space-y-1">
                  @for (issue of preview().projectedIssues; track $index) {
                    <li class="text-danger font-mono">
                      {{ issue.path }}: {{ formatIssue(issue) }}
                    </li>
                  }
                </ul>
              }
            </div>
          </div>
        </div>
      } @else {
        <p class="text-[11px] text-muted">
          No staged commands. Stage an edit above or load the sample batch to preview consequences.
        </p>
      }
    </section>
  `,
})
export class PreviewPanelComponent {
  readonly fieldPaths = input.required<readonly string[]>();
  readonly stagedCommands = input.required<readonly ActionCommand[]>();
  readonly sampleCommands = input<readonly ActionCommand[]>([]);

  readonly stagedCommandsChange = output<readonly ActionCommand[]>();
  readonly committed = output<void>();

  private readonly engineService = inject(PlaygroundEngineService);
  private readonly draftPath = signal('');
  readonly draftValue = signal('');
  readonly applyError = signal<string | null>(null);

  readonly effectiveDraftPath = computed(() => {
    const paths = this.fieldPaths();
    const current = this.draftPath();
    return current && paths.includes(current) ? current : (paths[0] ?? '');
  });

  readonly fieldPathOptions = computed(() =>
    this.fieldPaths().map((path) => ({ value: path, label: path })),
  );

  readonly preview = computed<PreviewSummary>(() => {
    this.engineService.version();
    const commands = this.stagedCommands();
    const engine = this.engineService.engine;
    const validation = this.engineService.validation;

    if (!engine.isCompiled() || commands.length === 0) {
      const issues = engine.isCompiled() ? validation.getValidationStatus({}).issues : [];
      return { rows: [], committedIssues: issues, projectedIssues: issues, previewError: null };
    }

    const committedIssues = validation.getValidationStatus({}).issues;
    try {
      return validation.withPreview([...commands], (view, changes) => {
        const touched = new Set<string>();
        for (const path of Object.keys(changes.changes)) touched.add(path);
        for (const path of changes.deletedPaths) touched.add(path);
        for (const command of commands) {
          if ('path' in command) touched.add(command.path);
        }

        const rows: ProjectedRow[] = [...touched].sort().map((path) => {
          const cNode = engine.getBlackboard().get(path);
          const committedVal =
            cNode?.kind === 'value'
              ? formatPreviewValue(cNode.value)
              : cNode?.kind === 'error'
                ? `ERROR(${cNode.error.code})`
                : 'undefined';

          const pNode = view.getValue(path);
          const projectedVal =
            pNode?.kind === 'value'
              ? formatPreviewValue(pNode.value)
              : pNode?.kind === 'error'
                ? `ERROR(${pNode.error.code})`
                : 'undefined';

          return {
            path,
            committed: committedVal,
            projected: projectedVal,
            changed: committedVal !== projectedVal,
          };
        });

        return {
          rows,
          committedIssues,
          projectedIssues: view.getValidationStatus({}).issues,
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
  });

  setDraftPath(path: string): void {
    this.draftPath.set(path);
  }

  onPathChange(event: Event): void {
    this.draftPath.set((event.target as HTMLSelectElement).value);
  }

  onDraftValueInput(event: Event): void {
    this.draftValue.set((event.target as HTMLInputElement).value);
  }

  stage(): void {
    const path = this.effectiveDraftPath();
    if (!path) return;
    this.applyError.set(null);
    const command: ActionCommand = {
      type: CommandType.SetValue,
      path,
      payload: parseCommandValue(this.draftValue()),
      origin: CommandOrigin.User,
    };
    this.stagedCommandsChange.emit([...this.stagedCommands(), command]);
    this.draftValue.set('');
  }

  loadSample(): void {
    this.applyError.set(null);
    this.stagedCommandsChange.emit([...this.sampleCommands()]);
  }

  removeAt(index: number): void {
    this.stagedCommandsChange.emit(this.stagedCommands().filter((_, i) => i !== index));
  }

  discard(): void {
    this.applyError.set(null);
    this.stagedCommandsChange.emit([]);
  }

  apply(): void {
    const commands = this.stagedCommands();
    if (commands.length === 0) return;
    try {
      this.applyError.set(null);
      this.engineService.engine.batch((dispatch) => {
        for (const command of commands) {
          dispatch(command);
        }
      });
      this.stagedCommandsChange.emit([]);
      this.committed.emit();
    } catch (error) {
      this.applyError.set(
        error instanceof Error ? error.message : 'Failed to apply staged commands.',
      );
    }
  }

  formatCommand(cmd: ActionCommand): string {
    const pathPart = 'path' in cmd ? ` ${cmd.path}` : '';
    const payloadPart = 'payload' in cmd ? ` = ${formatPreviewValue(cmd.payload)}` : '';
    return `${cmd.type}${pathPart}${payloadPart}`;
  }

  formatIssue(issue: ValidationIssue): string {
    if (issue.kind === 'pending') return 'Validation pending';
    if (issue.kind === 'evaluation') return `${issue.error.code}: ${issue.error.message}`;
    return issue.messages.map((entry) => entry.message).join('; ') || issue.kind;
  }
}
