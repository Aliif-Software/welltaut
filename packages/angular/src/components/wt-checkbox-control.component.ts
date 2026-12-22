import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import { FormField } from '@angular/forms/signals';

import { WtFocusTargetDirective } from '../directives/wt-focus-target.directive';
import { WtControlBase } from './wt-control-base';

/** Strongly typed control component for boolean checkbox fields (`FieldTree<boolean, string>`). */
@Component({
  selector: 'wt-checkbox-control',
  standalone: true,
  imports: [FormField, WtFocusTargetDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (controlField(); as cf) {
      <label class="wt-checkbox-label">
        <input
          type="checkbox"
          [id]="inputId()"
          [formField]="cf"
          [attr.data-wt-field]="fieldName()"
          [attr.data-wt-path]="fieldName()"
          [wtFocusTarget]="fieldName()"
          class="wt-checkbox-input"
          [attr.aria-invalid]="hasError() ? 'true' : null"
          [attr.aria-required]="isRequired() ? 'true' : null"
          [attr.aria-describedby]="describedBy()"
        />
        <span>
          {{ resolvedLabel() }}
          @if (isRequired()) {
            <span class="wt-required-mark" aria-hidden="true">*</span>
          }
        </span>
      </label>
    }
  `,
})
export class WtCheckboxControlComponent extends WtControlBase {
  readonly controlField = computed(() => {
    this.observeEngine();
    return this.formService.getBooleanField(this.fieldName());
  });
}
