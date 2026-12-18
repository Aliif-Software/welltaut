import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, LOCALE_ID, computed } from '@angular/core';
import { roundFixed } from '@welltaut/core';

import { tryInjectOptional } from '../try-inject';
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
      [attr.data-wt-path]="fieldName()"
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
          {{ decimalDisplay() ?? computedValue() ?? '' }}
        }
      </span>
    </div>
  `,
})
export class WtComputedControlComponent extends WtControlBase {
  readonly computedValue = this.engineService.selectValue(() => this.fieldName());
  private readonly moneyFormat = new Intl.NumberFormat(tryInjectOptional(LOCALE_ID) ?? 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  readonly decimalDisplay = computed(() => {
    const value = this.computedValue();
    this.observeEngine();
    if (
      typeof value !== 'string' ||
      !this.engineService.getEngine()?.isDecimalResult(this.fieldName())
    )
      return null;
    return Number.isFinite(Number(value))
      ? String(Reflect.apply(this.moneyFormat.format, undefined, [value]))
      : roundFixed(value, 2);
  });

  readonly isNumericComputed = computed(() => typeof this.computedValue() === 'number');
  readonly numericComputedValue = computed<number | null>(() => {
    const value = this.computedValue();
    return typeof value === 'number' ? value : null;
  });
}
