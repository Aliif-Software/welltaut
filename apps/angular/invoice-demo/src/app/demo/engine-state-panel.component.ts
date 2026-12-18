import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import type { FieldExplanation, WtEngine } from '@welltaut/core';

import { INVOICE_EXPLAIN_PATHS } from '../../../../../shared/invoice-scenarios';

export interface EngineStateRow {
  key: string;
  value: unknown;
}

@Component({
  selector: 'wt-engine-state-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <details class="group bg-surface border border-line rounded-lg p-4" open>
      <summary
        class="flex items-center justify-between cursor-pointer text-xs font-semibold text-foreground select-none"
      >
        <span>Engine Inspector</span>
        <span class="text-xs text-muted group-open:rotate-180 transition-transform">▼</span>
      </summary>

      @if (engine()) {
        <div class="mt-3 space-y-2 border-b border-line pb-3">
          <div class="text-xs font-medium text-muted">Formula explain(path)</div>
          <div class="flex flex-wrap gap-1.5">
            @for (path of explainPaths; track path) {
              <button
                type="button"
                (click)="selectedPath.set(path)"
                [class]="
                  path === selectedPath()
                    ? 'cursor-pointer rounded border border-brand bg-brand px-2 py-0.5 font-mono text-xs font-semibold text-on-brand transition-colors'
                    : 'cursor-pointer rounded border border-line bg-page px-2 py-0.5 font-mono text-xs text-foreground hover:border-line-hover hover:bg-surface-hover transition-colors'
                "
              >
                {{ path }}
              </button>
            }
          </div>
          @if (explanation(); as exp) {
            <dl class="rounded border border-line bg-page p-2.5 text-xs space-y-1">
              <div class="flex items-baseline justify-between gap-2">
                <dt class="text-muted">value</dt>
                <dd class="font-mono font-semibold text-foreground">
                  {{ exp.value ?? 'null' }}
                </dd>
              </div>
              <div>
                <dt class="text-muted">rule</dt>
                <dd class="font-mono text-foreground break-all">{{ exp.rule ?? 'input' }}</dd>
              </div>
              <div>
                <dt class="text-muted">deps</dt>
                <dd class="font-mono text-dim">
                  {{ exp.dependencies.length > 0 ? exp.dependencies.join(', ') : 'none' }}
                </dd>
              </div>
            </dl>
          }
        </div>
      }

      <div
        class="mt-3 bg-page border border-line rounded-lg overflow-hidden max-h-56 overflow-y-auto"
      >
        <table class="w-full text-xs font-mono">
          <thead class="bg-surface border-b border-line">
            <tr>
              <th class="pl-3 pr-6 py-1.5 text-left text-muted font-medium">Key</th>
              <th class="px-3 py-1.5 text-left text-muted font-medium">Value</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line">
            @for (row of rows(); track row.key) {
              <tr class="hover:bg-surface transition-colors">
                <td class="pl-3 pr-6 py-1.5 text-muted whitespace-nowrap">{{ row.key }}</td>
                <td class="px-3 py-1.5 text-dim">{{ row.value }}</td>
              </tr>
            }
          </tbody>
        </table>
      </div>
    </details>
  `,
})
export class EngineStatePanelComponent {
  readonly explainPaths = INVOICE_EXPLAIN_PATHS;
  readonly rows = input.required<EngineStateRow[]>();
  readonly engine = input<WtEngine | null>(null);
  readonly version = input(0);

  readonly selectedPath = signal<string>(INVOICE_EXPLAIN_PATHS[0]);

  readonly explanation = computed<FieldExplanation | null>(() => {
    this.version();
    const eng = this.engine();
    if (!eng || !eng.isCompiled()) return null;
    try {
      return eng.explain(this.selectedPath());
    } catch {
      return null;
    }
  });
}
