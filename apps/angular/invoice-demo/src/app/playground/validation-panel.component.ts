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
  toStructuredData,
  type ActionCommand,
  type ValidationIssue,
  type ValidationQuery,
} from '@welltaut/core';
import type { CompiledJsonSchema, JsonSchemaIssue } from '@welltaut/json-schema';

import { formatValidationIssueMessage } from '../../../../../shared/issue-focus';
import { SchemaFormat } from '../../../../../shared/playground/constants';
import { PlaygroundEngineService } from './playground-engine.service';
import { PreviewPanelComponent } from './preview-panel.component';
import { SelectMenuComponent } from './select-menu.component';

@Component({
  selector: 'app-validation-panel',
  standalone: true,
  imports: [PreviewPanelComponent, SelectMenuComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-4">
      @if (stressTest(); as st) {
        <div
          class="flex flex-wrap items-center justify-between gap-2 rounded border border-line bg-page px-3 py-2"
        >
          <div class="text-xs">
            <span class="font-semibold text-foreground">Bounded NFA Stress Test</span>
            <span class="ml-2 font-mono text-xs text-muted">{{ st.pattern }}</span>
          </div>
          <button
            type="button"
            data-testid="run-match-stress"
            (click)="runStressTest.emit()"
            class="cursor-pointer rounded border border-brand bg-brand-soft px-2.5 py-1 text-xs font-medium text-foreground hover:bg-brand hover:text-on-brand transition-colors"
          >
            {{ st.label }}
          </button>
        </div>
      }

      <div class="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <section
          data-testid="json-schema-check-panel"
          class="rounded border border-line bg-surface p-3 space-y-2"
        >
          <div class="flex items-center justify-between gap-2">
            <div>
              <h3 class="text-xs font-semibold text-foreground">1. JSON Schema check()</h3>
              <p class="text-xs text-muted">Draft 2020-12 contract on raw domain JSON</p>
            </div>
            <span
              [class]="
                schemaFormat() === SchemaFormat.WellTaut
                  ? 'rounded bg-surface-hover px-1.5 py-0.5 font-mono text-xs text-muted'
                  : jsonCheck().error || jsonCheck().issues.length > 0
                    ? 'rounded bg-danger-soft px-1.5 py-0.5 font-mono text-xs text-danger'
                    : 'rounded border border-brand bg-brand-soft px-1.5 py-0.5 font-mono text-xs font-semibold text-foreground'
              "
            >
              @if (schemaFormat() === SchemaFormat.WellTaut) {
                N/A
              } @else if (jsonCheck().error) {
                error
              } @else if (jsonCheck().issues.length === 0) {
                0 issues
              } @else {
                {{ jsonCheck().issues.length }}
                {{ jsonCheck().issues.length === 1 ? 'issue' : 'issues' }}
              }
            </span>
          </div>

          @if (schemaFormat() === SchemaFormat.WellTaut) {
            <p class="text-xs text-muted">
              Not applicable in WellTaut Native Schema mode. Runtime rules are checked by Engine
              <code>WtValidation</code>.
            </p>
          } @else if (jsonCheck().error; as err) {
            <p class="text-xs text-danger">{{ err }}</p>
          } @else if (jsonCheck().issues.length === 0) {
            <p class="text-xs text-ok">Domain JSON satisfies all JSON Schema assertions.</p>
          } @else {
            <ul class="space-y-1.5">
              @for (issue of jsonCheck().issues; track $index) {
                <li class="rounded border border-danger bg-danger-soft px-2.5 py-1.5 text-xs">
                  <div class="font-mono font-semibold text-danger">
                    {{ issue.instancePointer ?? '/' }} · {{ issue.code }} ({{ issue.keyword }})
                  </div>
                  <div class="text-foreground">{{ issue.message }}</div>
                </li>
              }
            </ul>
          }
        </section>

        <section
          data-testid="wt-validation-panel"
          class="rounded border border-line bg-surface p-3 space-y-2"
        >
          <div class="flex items-center justify-between gap-2">
            <div>
              <h3 class="text-xs font-semibold text-foreground">2. Engine WtValidation</h3>
              <p class="text-xs text-muted">Visibility-aware rules, MATCH(), and scoped checks</p>
            </div>
            <span
              [class]="
                engineValidation().ready && engineValidation().issues.length === 0
                  ? 'rounded border border-brand bg-brand-soft px-1.5 py-0.5 font-mono text-xs font-semibold text-foreground'
                  : 'rounded bg-danger-soft px-1.5 py-0.5 font-mono text-xs text-danger'
              "
            >
              @if (engineValidation().issues.length === 0) {
                ready
              } @else {
                {{ engineValidation().issues.length }}
                {{ engineValidation().issues.length === 1 ? 'issue' : 'issues' }}
              }
            </span>
          </div>

          @if (objectScopes().length > 0) {
            <div class="flex items-center gap-2 text-xs text-muted">
              <span>Scope:</span>
              <app-select-menu
                ariaLabel="Validation scope"
                [value]="selectedScope()"
                [options]="scopeOptions()"
                (valueChange)="selectedScope.set($event)"
                [mono]="true"
                hostClass="min-w-[160px]"
              />
            </div>
          }

          @if (engineValidation().issues.length === 0) {
            <p class="text-xs text-ok">All runtime validation rules pass.</p>
          } @else {
            <ul className="space-y-1.5">
              @for (issue of engineValidation().issues; track $index) {
                <li class="rounded border border-line bg-page text-xs">
                  <button
                    type="button"
                    (click)="focusIssue.emit(issue)"
                    class="cursor-pointer w-full rounded px-2.5 py-1.5 text-left transition-colors hover:bg-surface-hover"
                  >
                    <div class="flex flex-wrap items-center justify-between gap-2 font-mono">
                      <span class="font-semibold text-foreground">{{ issue.path }}</span>
                      <span class="text-muted">{{ issue.kind }}</span>
                    </div>
                    @if (getCausePaths(issue).length > 0) {
                      <div class="mt-0.5 font-mono text-danger">
                        cause: {{ getCausePaths(issue).join(', ') }}
                      </div>
                    }
                    <div class="text-danger">{{ formatIssue(issue) }}</div>
                  </button>
                </li>
              }
            </ul>
          }
        </section>
      </div>

      <app-preview-panel
        [fieldPaths]="fieldPaths()"
        [stagedCommands]="stagedCommands()"
        [sampleCommands]="sampleCommands()"
        (stagedCommandsChange)="stagedCommandsChange.emit($event)"
        (committed)="committed.emit()"
      />
    </div>
  `,
})
export class ValidationPanelComponent {
  readonly SchemaFormat = SchemaFormat;
  readonly schemaFormat = input<SchemaFormat>(SchemaFormat.JsonSchema);
  readonly compiledSchema = input<CompiledJsonSchema | null>(null);
  readonly dataForCheck = input<unknown>({});
  readonly fieldPaths = input.required<readonly string[]>();
  readonly objectScopes = input.required<readonly string[]>();
  readonly stagedCommands = input.required<readonly ActionCommand[]>();
  readonly sampleCommands = input<readonly ActionCommand[]>([]);
  readonly stressTest = input<
    | {
        readonly label: string;
        readonly fieldPath: string;
        readonly pattern: string;
        readonly input: string;
      }
    | undefined
  >(undefined);

  readonly stagedCommandsChange = output<readonly ActionCommand[]>();
  readonly runStressTest = output<void>();
  readonly focusIssue = output<ValidationIssue>();
  readonly committed = output<void>();

  private readonly engineService = inject(PlaygroundEngineService);
  readonly selectedScope = signal('all');
  readonly scopeOptions = computed(() => [
    { value: 'all', label: 'all (whole form)' },
    ...this.objectScopes().map((scope) => ({ value: scope, label: scope })),
  ]);

  readonly jsonCheck = computed<{ issues: readonly JsonSchemaIssue[]; error: string | null }>(
    () => {
      this.engineService.version();
      const compiled = this.compiledSchema();
      if (!compiled) return { issues: [], error: null };
      try {
        const candidate = this.engineService.engine.isCompiled()
          ? toStructuredData(this.engineService.engine, { includeComputed: false })
          : this.dataForCheck();
        return { issues: compiled.check(candidate), error: null };
      } catch (error) {
        return {
          issues: [],
          error: error instanceof Error ? error.message : 'Unable to evaluate JSON Schema check().',
        };
      }
    },
  );

  readonly engineValidation = computed<{
    issues: readonly ValidationIssue[];
    ready: boolean;
  }>(() => {
    this.engineService.version();
    if (!this.engineService.engine.isCompiled()) return { issues: [], ready: false };
    const scope = this.selectedScope();
    const query: ValidationQuery =
      scope === 'all' ? {} : { scopes: [{ kind: 'object', path: scope }] };
    try {
      const status = this.engineService.validation.getValidationStatus(query);
      return { issues: status.issues, ready: status.ready };
    } catch {
      const fallback = this.engineService.validation.getValidationStatus({});
      return { issues: fallback.issues, ready: fallback.ready };
    }
  });

  onScopeChange(event: Event): void {
    this.selectedScope.set((event.target as HTMLSelectElement).value);
  }

  getCausePaths(issue: ValidationIssue): readonly string[] {
    return issue.kind === 'evaluation' && issue.causePaths ? issue.causePaths : [];
  }

  formatIssue(issue: ValidationIssue): string {
    return formatValidationIssueMessage(issue);
  }
}
