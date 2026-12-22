import { Directive, computed, inject, input } from '@angular/core';

import { formatDisplayValue } from '../format-display-value';
import { NgWtField } from '../schema-transform';
import { WtEngineService } from '../services/wt-engine.service';
import { WtFormService, WtSignalField, WtSignalForm } from '../services/wt-form.service';
import { WT_TEXT_RESOLVER } from '../services/wt-text-resolver';
import { tryInjectOptional } from '../try-inject';

const INPUT_CLASS = 'wt-input';

/** Shared inputs, services, and helpers for all built-in control renderers. */
@Directive()
export abstract class WtControlBase {
  readonly fieldName = input.required<string>();
  readonly field = input.required<NgWtField>();
  readonly form = input<WtSignalForm | null>(null);
  readonly fieldTree = input<WtSignalField | null>(null);
  readonly controlName = input('');
  readonly inputId = input('');
  readonly labelledBy = input<string | null>(null);
  readonly describedBy = input<string | null>(null);
  readonly hasError = input(false);
  readonly isRequired = input(false);
  readonly readonly = input(false);

  readonly inputClass = INPUT_CLASS;

  protected readonly formService = inject(WtFormService);
  protected readonly engineService = inject(WtEngineService);
  protected readonly textResolver = tryInjectOptional(WT_TEXT_RESOLVER);

  readonly resolvedLabel = computed(
    () => this.textResolver?.label?.(this.fieldName(), this.field()) ?? this.field().ui?.label ?? this.fieldName(),
  );

  /** Subscribe a computed accessor to engine state changes. */
  protected observeEngine(): void {
    this.engineService.version();
  }

  protected resolveOptionLabel(value: string | number | boolean, fallbackLabel: string): string {
    return this.textResolver?.option?.(value, fallbackLabel, this.fieldName()) ?? fallbackLabel;
  }

  toStringValue(value: unknown): string {
    return formatDisplayValue(value);
  }
}
