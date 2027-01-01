import { NgComponentOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, type Signal, Type, computed, inject, input } from '@angular/core';
import type { EngineValue } from '@welltaut/core';

import { WtFieldType, WtValidationRule } from '../constants';
import { NgWtField } from '../schema-transform';
import { WtEngineService } from '../services/wt-engine.service';
import { WtFieldRegistryService } from '../services/wt-field-registry.service';
import { isTextInput } from '../services/wt-form-model';
import { WtFormService, WtSignalField, WtSignalForm } from '../services/wt-form.service';
import { WT_TEXT_RESOLVER } from '../services/wt-text-resolver';
import { tryInjectOptional } from '../try-inject';
import { WtComputedControlComponent } from './wt-computed-control.component';
import { WtFieldShellComponent } from './wt-field-shell.component';
import { WtNumberControlComponent } from './wt-number-control.component';
import { WtTextControlComponent } from './wt-text-control.component';
import { WtTextareaControlComponent } from './wt-textarea-control.component';

/**
 * Renders a single WellTaut field by wrapping the resolved control renderer from `WtFieldRegistryService` inside
 * `<wt-field-shell>`.
 *
 * The authoring field is optional: when omitted it is resolved from the schema by `fieldName`. Visibility and
 * validation rules are read from the engine and Signal Form.
 */
@Component({
  selector: 'wt-field',
  standalone: true,
  imports: [NgComponentOutlet, WtFieldShellComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (resolvedField(); as field) {
      @if (isVisible() && (isComputedField() || fieldTree())) {
        <wt-field-shell
          [fieldName]="fieldName()"
          [field]="field"
          [inputId]="inputId()"
          [errorId]="errorId()"
          [hintId]="hintId()"
          [hideLabel]="hideLabel()"
          [isRequired]="isRequired()"
          [isComputed]="isComputedField()"
          [hasError]="hasError()"
          [errorMessage]="resolvedErrorMessage()"
          [level]="level()"
        >
          <ng-container *ngComponentOutlet="activeRenderer(); inputs: customRendererInputs()" />
        </wt-field-shell>
      }
    }
  `,
})
export class WtFieldComponent {
  readonly fieldName = input.required<string>();
  readonly field = input<NgWtField | undefined>(undefined);
  readonly form = input<WtSignalForm | undefined>(undefined);
  readonly hideLabel = input(false);
  readonly level = input(0);

  readonly FieldType = WtFieldType;

  private readonly formService = inject(WtFormService);
  private readonly engineService = inject(WtEngineService);
  private readonly fieldRegistry = inject(WtFieldRegistryService, { optional: true });
  private readonly textResolver = tryInjectOptional(WT_TEXT_RESOLVER);

  /** Explicit input wins; otherwise resolve the field from the compiled authoring schema. */
  readonly resolvedField = computed(() => {
    this.formService.schemaVersion();
    return this.field() ?? this.formService.resolveField(this.fieldName());
  });

  readonly isComputedField = computed<boolean>(() => {
    this.formService.schemaVersion();
    this.engineService.version();
    const field = this.resolvedField();
    if (field?.type === WtFieldType.Computed) return true;
    const schema = this.engineService.getCachedSchema();
    const name = this.fieldName();
    return Boolean(Object.hasOwn(schema, name) ? schema[name]?.rule : field?.rule);
  });

  readonly controlName = computed(() => this.formService.getControlName(this.fieldName()));
  readonly activeForm = computed(() => this.form() ?? this.formService.getForm());
  readonly fieldTree = computed<WtSignalField | null>(() => {
    this.formService.schemaVersion();
    this.engineService.version();
    return this.formService.getField(this.fieldName());
  });

  readonly isVisible = computed<boolean>(() => {
    this.engineService.version();
    const formField = this.fieldTree();
    if (formField && formField().hidden()) {
      return false;
    }
    return this.formService.isFieldVisibleSafe(this.fieldName());
  });

  readonly isReadonly = computed(() => this.formService.isReadonly());

  readonly activeRenderer = computed<Type<unknown>>(() => {
    const field = this.resolvedField();
    if (this.isComputedField()) {
      const custom = field?.ui?.component ? this.fieldRegistry?.get(field.ui.component) : undefined;
      return custom ?? this.fieldRegistry?.get(WtFieldType.Computed) ?? WtComputedControlComponent;
    }
    const type = field?.ui?.component ?? field?.type;
    const resolved = this.fieldRegistry?.get(type);
    if (
      (isTextInput(type) || isTextInput(field?.type)) &&
      (resolved === undefined || resolved === WtTextControlComponent || resolved === WtTextareaControlComponent)
    ) {
      this.engineService.version();
      if (this.engineService.getEngine()?.isDecimalInput(this.fieldName())) {
        return WtNumberControlComponent;
      }
    }
    if (resolved) return resolved;
    return type === WtFieldType.Computed ? WtComputedControlComponent : WtTextControlComponent;
  });

  readonly inputId = computed(
    () =>
      `${this.formService.getFieldIdPrefix()}-wt-field-${this.fieldName()
        .replace(/_/g, '_u')
        .replace(/\./g, '_d')
        .replace(/\[/g, '_l')
        .replace(/\]/g, '_r')}`,
  );
  readonly errorId = computed(() => `${this.inputId()}-error`);
  readonly hintId = computed(() => `${this.inputId()}-hint`);

  readonly resolvedLabel = computed(() => {
    const field = this.resolvedField();
    if (!field) return undefined;
    return this.textResolver?.label?.(this.fieldName(), field) ?? field.ui?.label;
  });

  readonly resolvedHint = computed(() => {
    const field = this.resolvedField();
    if (!field) return undefined;
    return this.textResolver?.hint?.(this.fieldName(), field) ?? field.ui?.hint;
  });

  readonly resolvedErrorMessage = computed(() => {
    const errors = this.formService.getErrors(this.fieldName());
    let raw = 'Invalid value';
    if (errors.length > 0) {
      const first = errors[0];
      if (first?.message) raw = first.message;
      else if (first?.kind === WtValidationRule.Required) raw = 'Required';
      else if (first?.kind === WtValidationRule.Email) raw = 'Invalid email';
    }
    const field = this.resolvedField();
    if (field && this.textResolver?.error) {
      return this.textResolver.error(raw, this.fieldName(), field) ?? raw;
    }
    return raw;
  });

  readonly labelledBy = computed(() => {
    const field = this.resolvedField();
    if (!field || !this.resolvedLabel() || this.hideLabel()) return null;
    if (field.type === WtFieldType.Checkbox) return null;
    const usesSpanHeader = field.type === WtFieldType.Radio || this.isComputedField();
    return usesSpanHeader ? `${this.inputId()}-label` : null;
  });

  readonly describedBy = computed(() => {
    if (this.hasError()) return this.errorId();
    if (this.resolvedHint() && !this.hideLabel()) return this.hintId();
    return null;
  });

  readonly customRendererInputs = computed(() => ({
    fieldName: this.fieldName(),
    field: this.resolvedField(),
    form: this.activeForm(),
    fieldTree: this.fieldTree(),
    controlName: this.controlName(),
    inputId: this.inputId(),
    labelledBy: this.labelledBy(),
    describedBy: this.describedBy(),
    hasError: this.hasError(),
    isRequired: this.isRequired(),
    readonly: this.isReadonly(),
  }));

  readonly inputType = computed(() => {
    const type = this.resolvedField()?.type;
    if (type === WtFieldType.Email || type === WtFieldType.Date) return type;
    return WtFieldType.Text;
  });

  readonly computedValue: Signal<EngineValue | undefined> = this.engineService.selectValue(() => this.fieldName());
  readonly isNumericComputed = computed(() => {
    const value = this.computedValue();
    if (typeof value !== 'string') return typeof value === 'number';
    // The same text can change its Decimal tag on recompilation.
    this.engineService.version();
    return this.engineService.getEngine()?.isDecimalResult(this.fieldName()) === true;
  });
  readonly numericComputedValue = computed<number | null>(() => {
    const value = this.computedValue();
    return typeof value === 'number' ? value : null;
  });

  hasError(): boolean {
    return this.formService.hasError(this.fieldName());
  }

  getErrorMessage(): string {
    return this.resolvedErrorMessage();
  }

  isRequired(): boolean {
    const tree = this.fieldTree();
    if (tree) return tree().required();
    const schema = this.engineService.getCachedSchema();
    const path = this.fieldName();
    const field = Object.hasOwn(schema, path) ? schema[path] : this.resolvedField();
    const checkbox = this.resolvedField()?.type === WtFieldType.Checkbox;
    return (
      field?.validations?.some((v) => {
        const rule = v.rule.trim();
        return rule === WtValidationRule.RequiredTrue || (!checkbox && rule === WtValidationRule.Required);
      }) ?? false
    );
  }
}
