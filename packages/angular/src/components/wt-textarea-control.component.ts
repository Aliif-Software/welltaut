import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import { FormField } from '@angular/forms/signals';

import { WtFocusTargetDirective } from '../directives/wt-focus-target.directive';
import { WtControlBase } from './wt-control-base';

/** Strongly typed control component for textarea fields (`FieldTree<string, string>`). */
@Component({
  selector: 'wt-textarea-control',
  standalone: true,
  imports: [FormField, WtFocusTargetDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (controlField(); as cf) {
      <textarea
        [id]="inputId()"
        [formField]="cf"
        [attr.data-wt-field]="fieldName()"
        [attr.data-wt-path]="fieldName()"
        [wtFocusTarget]="fieldName()"
        class="wt-input wt-textarea"
        [class.wt-input-error]="hasError()"
        [placeholder]="field().ui?.placeholder || ''"
        [attr.aria-invalid]="hasError() ? 'true' : null"
        [attr.aria-required]="isRequired() ? 'true' : null"
        [attr.aria-describedby]="describedBy()"
        rows="3"
      ></textarea>
    }
  `,
})
export class WtTextareaControlComponent extends WtControlBase {
  readonly controlField = computed(() => {
    this.observeEngine();
    return this.formService.getStringField(this.fieldName());
  });
}
