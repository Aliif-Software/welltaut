import { ChangeDetectionStrategy, Component, computed } from '@angular/core';
import { createNumericTransfer } from '@welltaut/internal-focus';

import { WtFocusTargetDirective } from '../directives/wt-focus-target.directive';
import { createWtNumericEditor } from '../numeric-editor';
import { WtControlBase } from './wt-control-base';

@Component({
  selector: 'wt-number-control',
  standalone: true,
  imports: [WtFocusTargetDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <input
      type="text"
      [attr.inputmode]="integer() ? 'numeric' : 'decimal'"
      autocomplete="off"
      spellcheck="false"
      [attr.data-wt-numeric-draft]="fieldName()"
      [id]="inputId()"
      [attr.data-wt-field]="fieldName()"
      [attr.data-wt-path]="fieldName()"
      [wtFocusTarget]="fieldName()"
      [class]="inputClass"
      [class.wt-input-error]="hasError()"
      [placeholder]="field().ui?.placeholder || ''"
      [attr.aria-invalid]="hasError() ? 'true' : null"
      [attr.aria-describedby]="describedBy()"
      [attr.aria-required]="isRequired() ? 'true' : null"
      [disabled]="formService.isDisabled()"
      [readOnly]="readonly() || formService.isReadonly()"
      [value]="editor.text()"
      (paste)="onTransfer($event)"
      (drop)="onTransfer($event)"
      (input)="onDraft($event)"
      (blur)="onBlur()"
    />
  `,
})
export class WtNumberControlComponent extends WtControlBase {
  private readonly transfer = createNumericTransfer();
  readonly integer = computed(() => this.field().ui?.integer === true);
  readonly editor: ReturnType<typeof createWtNumericEditor> = createWtNumericEditor(
    this.engineService,
    () => this.fieldName(),
    {
      integer: this.integer,
      normalize: (raw) => this.textResolver?.numericInput?.(raw, this.fieldName(), this.field()) ?? raw,
    },
  );

  onTransfer(event: ClipboardEvent | DragEvent): void {
    this.transfer.capture(event, event.target as HTMLInputElement);
  }

  onDraft(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.formService.getField(this.fieldName())?.().markAsDirty();
    const { raw, inserted } = this.transfer.read(input.value, event as InputEvent);
    if (raw !== input.value) input.value = raw;
    this.editor.input(raw, inserted);
  }

  onBlur(): void {
    this.transfer.clear();
    this.formService.getField(this.fieldName())?.().markAsTouched();
    this.editor.blur();
  }
}
