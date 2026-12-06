import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  type OnChanges,
  type SimpleChanges,
  computed,
  inject,
  linkedSignal,
} from '@angular/core';
import { FormField } from '@angular/forms/signals';
import { InvalidNumericDraftMessage, parseNumericDraft, type WtEngine } from '@welltaut/core';

import { WtControlBase } from './wt-control-base';

@Component({
  selector: 'wt-number-control',
  standalone: true,
  imports: [FormField],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (useDraft()) {
      <input
        type="text"
        [attr.inputmode]="integer() ? 'numeric' : 'decimal'"
        autocomplete="off"
        spellcheck="false"
        [attr.data-wt-numeric-draft]="fieldName()"
        [id]="inputId()"
        [attr.data-wt-field]="fieldName()"
        [class]="inputClass"
        [class.wt-input-error]="hasError() || draftError()"
        [placeholder]="field().ui?.placeholder || ''"
        [attr.aria-invalid]="hasError() ? 'true' : null"
        [attr.aria-describedby]="describedBy()"
        [attr.aria-required]="isRequired()"
        [disabled]="formService.isDisabled()"
        [readOnly]="readonly() || formService.isReadonly()"
        [value]="draft()"
        (input)="onDraft($event)"
        (blur)="onBlur()"
      />
    } @else if (controlField(); as cf) {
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

  readonly controlField = computed(() => {
    this.observeEngine();
    return this.formService.getNumberField(this.fieldName());
  });

  readonly exact = computed(() => {
    this.observeEngine();
    return this.engineService.getEngine()?.isDecimalInput(this.fieldName()) ?? false;
  });

  readonly integer = computed(() => this.field().ui?.integer === true);
  readonly useDraft = computed(() => this.exact() || this.integer());
  readonly draft = linkedSignal<
    {
      engine: WtEngine | null;
      revision: number;
      path: string;
      value: unknown;
    },
    string
  >({
    source: () => {
      this.observeEngine();
      const path = this.fieldName();
      return {
        engine: this.engineService.getEngine(),
        revision: this.engineService.getDraftResetRevision(path),
        path,
        value: this.formService.getFieldValue(path),
      };
    },
    computation: (source, previous) => {
      if (
        source.path === previous?.source.path &&
        source.engine === previous.source.engine &&
        source.revision === previous.source.revision
      ) {
        if (Object.is(source.value, previous.source.value)) return previous.value;
        const parsed = this.parse(previous.value);
        if (parsed.kind === 'value' && parsed.value === source.value) return previous.value;
      }
      return this.toStringValue(source.value);
    },
  });
  readonly draftError = computed(() => {
    const parsed = this.parse(this.draft());
    return parsed.kind === 'incomplete' || parsed.kind === 'invalid'
      ? InvalidNumericDraftMessage
      : null;
  });

  private parse(raw: string) {
    const engine = this.engineService.getEngine();
    return parseNumericDraft(raw, {
      ...(engine && this.exact() ? { decimal: engine.getDecimalOptions() } : {}),
      exact: this.exact(),
      integer: this.integer(),
      normalize: (text) =>
        this.textResolver?.numericInput?.(text, this.fieldName(), this.field()) ?? text,
    });
  }

  onDraft(event: Event): void {
    const input = event.target as HTMLInputElement;
    this.draft.set(input.value);
    const parsed = this.parse(input.value);
    this.formService.getField(this.fieldName())?.().markAsDirty();
    if (parsed.kind === 'value' || parsed.kind === 'empty') {
      this.formService.setFieldValue(this.fieldName(), parsed.value);
    }
    this.reportDraftError(this.draftError() ?? undefined);
  }

  onBlur(): void {
    this.formService.getField(this.fieldName())?.().markAsTouched();
    if (!this.draftError())
      this.draft.set(this.toStringValue(this.formService.getFieldValue(this.fieldName())));
  }
}
