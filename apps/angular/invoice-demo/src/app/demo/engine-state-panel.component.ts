import { ChangeDetectionStrategy, Component, input } from '@angular/core';

export interface EngineStateRow {
  key: string;
  value: unknown;
}

@Component({
  selector: 'wt-engine-state-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <details class="group" open>
      <summary
        class="flex items-center justify-between cursor-pointer text-xs font-medium text-muted hover:text-dim transition-colors select-none"
      >
        <span>Engine State</span>
        <span class="group-open:rotate-180 transition-transform">▼</span>
      </summary>
      <div
        class="mt-3 bg-surface border border-line rounded-lg overflow-hidden max-h-56 overflow-y-auto"
      >
        <table class="w-full text-xs font-mono">
          <thead class="bg-page border-b border-line">
            <tr>
              <th class="pl-3 pr-6 py-1.5 text-left text-muted font-medium">Key</th>
              <th class="px-3 py-1.5 text-left text-muted font-medium">Value</th>
            </tr>
          </thead>
          <tbody class="divide-y divide-line">
            @for (row of rows(); track row.key) {
              <tr class="hover:bg-page transition-colors">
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
  readonly rows = input.required<EngineStateRow[]>();
}
