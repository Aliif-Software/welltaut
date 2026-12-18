import {
  ChangeDetectionStrategy,
  Component,
  OnChanges,
  OnDestroy,
  OnInit,
  computed,
  input,
} from '@angular/core';

import { WtFieldType } from '../constants';
import { NgWtField } from '../schema-transform';
import { WtFormService } from '../services/wt-form.service';
import { WT_TEXT_RESOLVER } from '../services/wt-text-resolver';
import { tryInjectOptional } from '../try-inject';

/**
 * Shared layout shell for WellTaut form fields.
 *
 * Centralizes label rendering, required indicators, level-based typography, hints, and validation
 * error alerts so control renderers only focus on the form input itself.
 */
@Component({
  selector: 'wt-field-shell',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="wt-field" [attr.data-level]="level()" [attr.data-wt-path]="fieldName()">
      @if (showHeaderLabel()) {
        @if (hasLabelableControl()) {
          <label [class]="labelClass()" [attr.for]="inputId()">
            {{ resolvedLabel() }}
            @if (isRequired()) {
              <span class="wt-required-mark" aria-hidden="true">*</span>
            }
          </label>
        } @else {
          <span [id]="inputId() + '-label'" [class]="labelClass()">
            {{ resolvedLabel() }}
            @if (isRequired()) {
              <span class="wt-required-mark" aria-hidden="true">*</span>
            }
          </span>
        }
      }

      <ng-content />

      <div class="wt-field-feedback">
        @if (hasError()) {
          <p [id]="errorId()" class="wt-field-error" role="alert">
            {{ errorMessage() }}
          </p>
        } @else if (showHint()) {
          <p [id]="hintId()" class="wt-field-hint">{{ resolvedHint() }}</p>
        }
      </div>
    </div>
  `,
})
export class WtFieldShellComponent implements OnInit, OnChanges, OnDestroy {
  readonly fieldName = input.required<string>();
  readonly field = input.required<NgWtField>();
  readonly inputId = input.required<string>();
  readonly errorId = input.required<string>();
  readonly hintId = input.required<string>();
  readonly hideLabel = input(false);
  readonly isRequired = input(false);
  readonly isComputed = input(false);
  readonly hasError = input(false);
  readonly errorMessage = input('Invalid value');
  readonly level = input(0);

  private readonly textResolver = tryInjectOptional(WT_TEXT_RESOLVER);
  private readonly formService = tryInjectOptional(WtFormService);
  private unregisterMount: (() => void) | null = null;
  private initialized = false;

  ngOnInit(): void {
    this.initialized = true;
    this.syncMountRegistration();
  }

  ngOnChanges(): void {
    if (this.initialized) this.syncMountRegistration();
  }

  ngOnDestroy(): void {
    this.unregisterMount?.();
    this.unregisterMount = null;
  }

  private syncMountRegistration(): void {
    this.unregisterMount?.();
    this.unregisterMount = null;
    if (!this.formService) return;
    this.unregisterMount = this.formService.registerFieldMount(this.fieldName());
  }

  readonly resolvedLabel = computed(
    () => this.textResolver?.label?.(this.fieldName(), this.field()) ?? this.field().ui?.label,
  );

  readonly resolvedHint = computed(
    () => this.textResolver?.hint?.(this.fieldName(), this.field()) ?? this.field().ui?.hint,
  );

  readonly showHeaderLabel = computed(
    () =>
      Boolean(this.resolvedLabel()) &&
      !this.hideLabel() &&
      this.field().type !== WtFieldType.Checkbox,
  );

  readonly hasLabelableControl = computed(() => {
    const f = this.field();
    return (
      f.type !== WtFieldType.Radio &&
      f.type !== WtFieldType.Computed &&
      !f.rule &&
      !this.isComputed()
    );
  });

  readonly showHint = computed(() => Boolean(this.resolvedHint()) && !this.hideLabel());

  readonly labelClass = computed(() =>
    this.level() > 0 ? 'wt-field-label-nested' : 'wt-field-label',
  );
}
