import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { toStructuredData, type FieldExplanation } from '@welltaut/core';

import { CodeEditorComponent } from './code-editor.component';
import { PlaygroundEngineService } from './playground-engine.service';
import { SelectMenuComponent } from './select-menu.component';

@Component({
  selector: 'app-inspector-panel',
  standalone: true,
  imports: [CodeEditorComponent, SelectMenuComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      <section class="space-y-2">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-semibold text-foreground">
            State (toStructuredData() including computed)
          </h3>
          <span class="text-xs font-mono text-muted">read-only</span>
        </div>
        @if (structuredView().error; as err) {
          <div class="rounded border border-danger bg-danger-soft px-3 py-2 text-xs text-danger">
            {{ err }}
          </div>
        } @else {
          <div class="h-60 overflow-hidden">
            <app-code-editor
              [value]="structuredView().json"
              [readOnly]="true"
              ariaLabel="Evaluated structured data"
              testId="inspect-structured-json"
            />
          </div>
        }
      </section>

      <section class="space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="text-xs font-semibold text-foreground">Field explain(path) Inspector</h3>
          <span class="text-xs font-mono text-muted">
            {{ filteredPaths().length }} / {{ allPaths().length }} paths
          </span>
        </div>

        <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <input
            type="search"
            aria-label="Filter field paths"
            [value]="filterText()"
            (input)="onFilterInput($event)"
            placeholder="Filter paths (e.g. total, items[0])"
            class="w-full rounded border border-line bg-surface px-2.5 py-1.5 font-mono text-xs text-foreground placeholder:text-muted focus:border-brand"
          />
          <app-select-menu
            ariaLabel="Select field to inspect"
            testId="inspect-field-select"
            [value]="selectedPath()"
            [options]="filteredOptions()"
            (valueChange)="selectPath.emit($event)"
            [mono]="true"
            hostClass="w-full"
          />
        </div>

        @if (computedShortcuts().length > 0) {
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-xs text-muted">Computed:</span>
            @for (path of computedShortcuts(); track path) {
              <button
                type="button"
                [attr.data-testid]="'inspect-field-' + path"
                (click)="selectPath.emit(path)"
                [class]="
                  path === selectedPath()
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2 py-0.5 font-mono text-xs font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-surface px-2 py-0.5 font-mono text-xs text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                {{ path }}
              </button>
            }
          </div>
        }

        @if (explanation(); as exp) {
          <div
            data-testid="explain-panel"
            class="rounded border border-line bg-page p-3 space-y-2 text-xs"
          >
            <div class="flex items-center justify-between border-b border-line pb-1.5">
              <span class="font-mono font-semibold text-foreground">{{ exp.path }}</span>
              <span
                [class]="
                  exp.visible
                    ? 'rounded border border-brand bg-brand-soft px-1.5 py-0.5 font-mono text-xs font-semibold text-foreground'
                    : 'rounded border border-line bg-surface-hover px-1.5 py-0.5 font-mono text-xs text-foreground'
                "
              >
                visible: {{ exp.visible }}
              </span>
            </div>

            <dl class="grid grid-cols-[110px_1fr] gap-x-2 gap-y-1.5">
              <dt class="text-muted">value</dt>
              <dd class="font-mono text-foreground break-all">{{ formatValue(exp.value) }}</dd>

              <dt class="text-muted">rule</dt>
              <dd class="font-mono text-foreground break-all">
                {{ exp.rule ?? 'none (input field)' }}
              </dd>

              <dt class="text-muted">visibilityRule</dt>
              <dd class="font-mono text-foreground break-all">
                {{ exp.visibilityRule ?? 'always visible' }}
              </dd>

              <dt class="text-muted">dependencies</dt>
              <dd class="font-mono text-foreground">
                @if (exp.dependencies.length > 0) {
                  <div class="flex flex-wrap gap-1">
                    @for (dep of exp.dependencies; track dep) {
                      <button
                        type="button"
                        (click)="selectPath.emit(dep)"
                        class="cursor-pointer rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-foreground hover:border-brand hover:bg-brand-soft"
                      >
                        {{ dep }}
                      </button>
                    }
                  </div>
                } @else {
                  none
                }
              </dd>

              <dt class="text-muted">dependents</dt>
              <dd class="font-mono text-foreground">
                @if (exp.dependents.length > 0) {
                  <div class="flex flex-wrap gap-1">
                    @for (dep of exp.dependents; track dep) {
                      <button
                        type="button"
                        (click)="selectPath.emit(dep)"
                        class="cursor-pointer rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-foreground hover:border-brand hover:bg-brand-soft"
                      >
                        {{ dep }}
                      </button>
                    }
                  </div>
                } @else {
                  none
                }
              </dd>

              <dt class="text-muted">errors</dt>
              <dd class="font-mono text-foreground">
                @if (exp.error; as err) {
                  <span class="text-danger">{{ err.code }}: {{ err.message }}</span>
                } @else {
                  <span class="text-ok">none</span>
                }
              </dd>

              <dt class="text-muted">validations</dt>
              <dd class="space-y-1">
                @if (exp.validations.length === 0) {
                  <span class="font-mono text-muted">none</span>
                } @else {
                  @for (rule of exp.validations; track rule.rule + '-' + $index) {
                    <div class="rounded border border-line bg-surface px-2 py-1 font-mono text-xs">
                      <span class="text-foreground">{{ rule.rule }}</span>
                      <span class="ml-2 text-muted">{{ rule.message }}</span>
                    </div>
                  }
                }
              </dd>
            </dl>
          </div>
        } @else {
          <p class="text-xs text-muted">Select a field above to inspect its explanation.</p>
        }
      </section>
    </div>
  `,
})
export class InspectorPanelComponent {
  readonly fieldPaths = input.required<readonly string[]>();
  readonly selectedPath = input.required<string>();
  readonly selectPath = output<string>();

  private readonly engineService = inject(PlaygroundEngineService);
  readonly filterText = signal('');

  readonly structuredView = computed<{ json: string; error: string | null }>(() => {
    this.engineService.version();
    if (!this.engineService.engine.isCompiled()) return { json: '{}', error: null };
    try {
      return {
        json: JSON.stringify(toStructuredData(this.engineService.engine), null, 2),
        error: null,
      };
    } catch (error) {
      return {
        json: '{}',
        error: error instanceof Error ? error.message : 'Unable to export structured data',
      };
    }
  });

  readonly allPaths = computed<readonly string[]>(() => {
    this.engineService.version();
    const keys = this.engineService.engine.isCompiled()
      ? Object.keys(this.engineService.engine.getBlackboard().snapshot())
      : [];
    return Array.from(new Set([...this.fieldPaths(), ...keys])).sort();
  });

  readonly filteredPaths = computed<readonly string[]>(() => {
    const query = this.filterText().trim().toLowerCase();
    const paths = this.allPaths();
    return query ? paths.filter((path) => path.toLowerCase().includes(query)) : paths;
  });

  readonly filteredOptions = computed(() =>
    this.filteredPaths().map((path) => ({ value: path, label: path })),
  );

  readonly computedShortcuts = computed<readonly string[]>(() => {
    this.engineService.version();
    if (!this.engineService.engine.isCompiled()) return [];
    return this.allPaths()
      .filter((path) => {
        if (path.includes('[')) return false;
        try {
          return Boolean(this.engineService.engine.explain(path).rule);
        } catch {
          return false;
        }
      })
      .slice(0, 6);
  });

  readonly explanation = computed<FieldExplanation | null>(() => {
    this.engineService.version();
    const path = this.selectedPath();
    if (!this.engineService.engine.isCompiled() || !path) return null;
    try {
      return this.engineService.engine.explain(path);
    } catch {
      return null;
    }
  });

  onFilterInput(event: Event): void {
    this.filterText.set((event.target as HTMLInputElement).value);
  }

  formatValue(value: unknown): string {
    if (value === undefined) return 'undefined';
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
}
