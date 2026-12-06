import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type OnChanges,
  type SimpleChanges,
  computed,
  inject,
} from '@angular/core';
import { FormField } from '@angular/forms/signals';
import { InvalidNumericDraftMessage } from '@welltaut/core';

import { WtControlBase } from './wt-control-base';

/** Strongly typed control component for numeric fields (`FieldTree<number | null, string>`). */
@Component({
  selector: 'wt-number-control',
  standalone: true,
  imports: [FormField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (controlField(); as cf) {
      @for (key of [nativeInputKey()]; track key) {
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
    }
  `,
})
export class WtNumberControlComponent extends WtControlBase implements OnChanges {
  readonly controlField = computed(() => {
    this.observeEngine();
    return this.formService.getNumberField(this.fieldName());
  });
  constructor() {
    super();
    inject(DestroyRef).onDestroy(() => {
      if (this.draftPath !== undefined) this.engineService.setDraftError(this.draftPath, undefined);
    });
  }

  private draftPath: string | undefined;

  ngOnChanges(changes: SimpleChanges): void {
    if (
      changes['fieldName'] &&
      this.draftPath !== undefined &&
      this.draftPath !== this.fieldName()
    ) {
      this.engineService.setDraftError(this.draftPath, undefined);
      this.draftPath = undefined;
    }
  }

  private reportDraftError(message: string | undefined): void {
    const path = this.fieldName();
    if (this.draftPath !== undefined && this.draftPath !== path) {
      this.engineService.setDraftError(this.draftPath, undefined);
    }
    this.draftPath = message === undefined ? undefined : path;
    this.engineService.setDraftError(path, message);
  }

  readonly nativeInputKey = computed(
    () => {
      this.observeEngine();
      const path = this.fieldName();
      return [
        this.engineService.getEngine(),
        path,
        this.engineService.getDraftResetRevision(path),
      ] as const;
    },
    { equal: (previous, next) => previous.every((entry, index) => entry === next[index]) },
  );

  onNativeDraft(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.reportDraftError(input.validity.badInput ? InvalidNumericDraftMessage : undefined);
  }
}
