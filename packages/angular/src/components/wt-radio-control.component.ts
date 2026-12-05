import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import { FormField } from '@angular/forms/signals';

import { WtControlBase } from './wt-control-base';

/** Strongly typed control component for radio button groups (`FieldTree<string, string>`). */
@Component({
  selector: 'wt-radio-control',
  standalone: true,
  imports: [FormField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (controlField(); as cf) {
      <div
        class="wt-radio-group"
        role="radiogroup"
        [attr.data-wt-field]="fieldName()"
        [attr.aria-invalid]="hasError()"
        [attr.aria-describedby]="describedBy()"
      >
        @for (opt of resolvedOptions(); track opt.value) {
          <label class="wt-radio-option">
            <input
              type="radio"
              [formField]="cf"
              [value]="toStringValue(opt.value)"
              class="wt-radio-input"
            />
            <span>{{ opt.label }}</span>
          </label>
        }
      </div>
    }
  `,
})
export class WtRadioControlComponent extends WtControlBase {
  readonly controlField = computed(() => {
    this.observeEngine();
    return this.formService.getStringField(this.fieldName());
  });

  readonly resolvedOptions = computed(() =>
    (this.field().ui?.options ?? []).map((opt) => ({
      value: opt.value,
      label: this.resolveOptionLabel(opt.value, opt.label),
    })),
  );
}
