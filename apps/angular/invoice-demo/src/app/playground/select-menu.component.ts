import { ChangeDetectionStrategy, Component, computed, input, output, signal } from '@angular/core';

import { PlaygroundFocusTargetDirective } from './playground-focus-target.directive';

export interface SelectMenuOption {
  readonly value: string;
  readonly label: string;
}

@Component({
  selector: 'app-select-menu',
  standalone: true,
  imports: [PlaygroundFocusTargetDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      [class]="'relative inline-block ' + hostClass()"
      (keydown)="onKeyDown($event)"
      (focusout)="onFocusOut($event)"
    >
      <button
        type="button"
        [attr.data-testid]="testId() ?? null"
        [attr.data-wt-path]="focusPath() ?? null"
        [appPlaygroundFocusTarget]="focusPath() ?? null"
        [attr.aria-label]="ariaLabel()"
        aria-haspopup="listbox"
        [attr.aria-expanded]="open()"
        (click)="toggle()"
        [class]="
          'flex w-full cursor-pointer items-center justify-between gap-2 rounded border border-line bg-surface px-2.5 py-1.5 text-left text-xs font-medium text-foreground transition-colors hover:border-line-hover hover:bg-surface-hover focus:border-brand' +
          (mono() ? ' font-mono' : '')
        "
      >
        <span class="truncate">{{ selectedLabel() }}</span>
        <span aria-hidden="true" class="text-xs text-muted">{{ open() ? '▲' : '▼' }}</span>
      </button>

      @if (open()) {
        <ul
          role="listbox"
          [attr.aria-label]="ariaLabel()"
          [class]="
            'absolute left-0 right-0 z-50 mt-1 max-h-60 min-w-[200px] overflow-auto rounded border border-line bg-surface py-1 shadow-lg' +
            (mono() ? ' font-mono' : '')
          "
        >
          @for (opt of options(); track opt.value) {
            <li role="option" [attr.aria-selected]="opt.value === value()">
              <button
                type="button"
                (click)="select(opt.value)"
                [class]="
                  opt.value === value()
                    ? 'block w-full cursor-pointer bg-brand px-3 py-1.5 text-left text-xs font-semibold text-on-brand transition-colors'
                    : 'block w-full cursor-pointer bg-surface px-3 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-surface-hover'
                "
              >
                {{ opt.label }}
              </button>
            </li>
          }
        </ul>
      }
    </div>
  `,
})
export class SelectMenuComponent {
  readonly value = input.required<string>();
  readonly options = input.required<readonly SelectMenuOption[]>();
  readonly ariaLabel = input.required<string>();
  readonly testId = input<string | undefined>(undefined);
  readonly focusPath = input<string | undefined>(undefined);
  readonly hostClass = input('');
  readonly mono = input(false);

  readonly valueChange = output<string>();
  readonly open = signal(false);

  readonly selectedLabel = computed(() => {
    const current = this.value();
    const list = this.options();
    return list.find((opt) => opt.value === current)?.label ?? list[0]?.label ?? current;
  });

  toggle(): void {
    this.open.update((prev) => !prev);
  }

  select(nextValue: string): void {
    this.valueChange.emit(nextValue);
    this.open.set(false);
  }

  onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Escape' && this.open()) {
      event.preventDefault();
      this.open.set(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!this.open()) {
        this.open.set(true);
        return;
      }
      const list = this.options();
      const idx = list.findIndex((opt) => opt.value === this.value());
      if (idx === -1 || list.length === 0) return;
      const nextIdx =
        event.key === 'ArrowDown' ? (idx + 1) % list.length : (idx - 1 + list.length) % list.length;
      const next = list[nextIdx];
      if (next) this.valueChange.emit(next.value);
    }
  }

  onFocusOut(event: FocusEvent): void {
    const container = event.currentTarget as HTMLElement;
    const next = event.relatedTarget;
    if (next instanceof Node && container.contains(next)) return;
    this.open.set(false);
  }
}
