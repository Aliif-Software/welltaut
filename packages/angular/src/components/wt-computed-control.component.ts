import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed } from '@angular/core';

import { WtControlBase } from './wt-control-base';

/** Strongly typed display component for rule-computed fields. */
@Component({
  selector: 'wt-computed-control',
  standalone: true,
  imports: [DecimalPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="wt-computed-box"
      [attr.data-wt-field]="fieldName()"
      role="status"
      [attr.aria-labelledby]="labelledBy()"
      [attr.aria-label]="labelledBy() ? null : resolvedLabel() + ' computed value'"
      [attr.aria-describedby]="describedBy()"
      [attr.aria-invalid]="hasError() ? 'true' : null"
    >
      <span class="wt-computed-badge">Auto</span>
      <span class="wt-computed-value">
        @if (isNumericComputed()) {
          {{ numericComputedValue() | number: '1.2-2' }}
        } @else {
          {{ computedValue() ?? '' }}
        }
      </span>
    </div>
  `,
})
export class WtComputedControlComponent extends WtControlBase {
  readonly computedValue = this.engineService.selectValue(() => this.fieldName());

  readonly isNumericComputed = computed(() => typeof this.computedValue() === 'number');
  readonly numericComputedValue = computed<number | null>(() => {
    const value = this.computedValue();
    return typeof value === 'number' ? value : null;
  });
}
