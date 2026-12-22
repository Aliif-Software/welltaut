import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import { FormField } from '@angular/forms/signals';

import { WtFieldType } from '../constants';
import { WtFocusTargetDirective } from '../directives/wt-focus-target.directive';
import { WtControlBase } from './wt-control-base';

/** Strongly typed control component for text, email, and date fields (`FieldTree<string, string>`). */
@Component({
  selector: 'wt-text-control',
  standalone: true,
  imports: [FormField, WtFocusTargetDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (controlField(); as cf) {
      <input
        [id]="inputId()"
        [type]="inputType()"
        [formField]="cf"
        [attr.data-wt-field]="fieldName()"
        [attr.data-wt-path]="fieldName()"
        [wtFocusTarget]="fieldName()"
        [class]="inputClass"
        [class.wt-input-error]="hasError()"
        [placeholder]="field().ui?.placeholder || ''"
        [attr.aria-invalid]="hasError() ? 'true' : null"
        [attr.aria-describedby]="describedBy()"
        [attr.aria-required]="isRequired() ? 'true' : null"
      />
    }
  `,
})
export class WtTextControlComponent extends WtControlBase {
  readonly controlField = computed(() => {
    this.observeEngine();
    return this.formService.getStringField(this.fieldName());
  });

  readonly inputType = computed(() => {
    const type = this.field().type;
    if (type === WtFieldType.Email) return 'email';
    if (type === WtFieldType.Date) return 'date';
    return 'text';
  });
}
