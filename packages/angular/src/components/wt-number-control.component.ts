import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject } from '@angular/core';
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
        (input)="onNativeDraft($event)"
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
  constructor() {
    super();
    inject(DestroyRef).onDestroy(() =>
      this.engineService.setDraftError(this.fieldName(), undefined),
    );
  }

  onNativeDraft(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.engineService.setDraftError(
      this.fieldName(),
      input.validity.badInput ? 'Enter a valid number' : undefined,
    );
  }
}
