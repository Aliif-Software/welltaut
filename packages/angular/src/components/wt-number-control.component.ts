import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import { FormField } from '@angular/forms/signals';

import { WtControlBase } from './wt-control-base';

/** Strongly typed control component for numeric fields (`FieldTree<number | null, string>`). */
@Component({
  selector: 'wt-number-control',
  standalone: true,
  imports: [FormField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (controlField(); as cf) {
      <input
        type="number"
        [id]="inputId()"
        [formField]="cf"
        [attr.data-wt-field]="fieldName()"
        [class]="inputClass"
        [class.wt-input-error]="hasError()"
        [placeholder]="field().ui?.placeholder || ''"
        [attr.aria-invalid]="hasError()"
        [attr.aria-describedby]="describedBy()"
        [attr.aria-required]="isRequired()"
      />
    }
  `,
})
export class WtNumberControlComponent extends WtControlBase {
  readonly controlField = computed(() => {
    this.observeEngine();
    return this.formService.getNumberField(this.fieldName());
  });
}
