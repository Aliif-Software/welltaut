import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import { FormField } from '@angular/forms/signals';

import { WtFocusTargetDirective } from '../directives/wt-focus-target.directive';
import { encodeOptionDomValue, encodeOptionDomValueWithMode, hasOptionValueCollision } from '../services/wt-form-model';
import { WtControlBase } from './wt-control-base';

/** Strongly typed control component for radio button groups (`FieldTree<string, string>`). */
@Component({
  selector: 'wt-radio-control',
  standalone: true,
  imports: [FormField, WtFocusTargetDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (controlField(); as cf) {
      <div
        class="wt-radio-group"
        role="radiogroup"
        [attr.data-wt-field]="fieldName()"
        [attr.data-wt-path]="fieldName()"
        [attr.aria-labelledby]="labelledBy()"
        [attr.aria-required]="isRequired() ? 'true' : null"
        [attr.aria-invalid]="hasError() ? 'true' : null"
        [attr.aria-describedby]="describedBy()"
      >
        @for (opt of optionEntries(); track $index + ':' + opt.encoded) {
          <label class="wt-radio-option">
            <input
              type="radio"
              [formField]="cf"
              [value]="opt.encoded"
              [wtFocusTarget]="$index === 0 ? fieldName() : null"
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

  readonly optionEntries = computed(() => {
    const options = this.field().ui?.options ?? [];
    const useTyped = hasOptionValueCollision(options);
    return this.resolvedOptions().map((opt) => ({
      ...opt,
      encoded: encodeOptionDomValueWithMode(opt.value, useTyped),
    }));
  });

  encodeOptionValue(value: string | number | boolean): string {
    return encodeOptionDomValue(value, this.field().ui?.options);
  }
}
