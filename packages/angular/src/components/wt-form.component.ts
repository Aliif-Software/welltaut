import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  OnChanges,
  OnDestroy,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormRoot } from '@angular/forms/signals';
import { type ValidationSummary, ValidationRuleName, type WtValidation } from '@welltaut/core';

import { WtDraftErrorKind } from '../constants';
import { NgWtField, NgWtSchema } from '../schema-transform';
import { WtEngineService } from '../services/wt-engine.service';
import {
  WtFormModel,
  WtFormService,
  WtFormStatus,
  WtSignalForm,
} from '../services/wt-form.service';
import { WtNodeComponent } from './wt-node.component';

export interface WtRootNodeEntry {
  key: string;
  field: NgWtField;
}

/**
 * Host component for WellTaut-powered Angular Signal Forms (`@angular/forms/signals`).
 *
 * Automatically renders the full schema tree via `<wt-node>` when no custom content is projected
 * into `<wt-form [schema]="schema" />`, or renders custom projected layouts when children are
 * provided.
 */
@Component({
  selector: 'wt-form',
  standalone: true,
  imports: [FormRoot, WtNodeComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (form(); as activeForm) {
      <form
        #formElement
        [formRoot]="activeForm"
        (submit)="onSubmit($event)"
        novalidate
        class="wt-form"
        [attr.aria-busy]="disabled() ? 'true' : null"
      >
        <fieldset [disabled]="disabled()" class="wt-form-fieldset">
          <ng-content>
            <div class="wt-form-fields">
              @for (entry of rootEntries(); track entry.key) {
                <wt-node [path]="entry.key" [field]="entry.field" [level]="0" />
              }
            </div>
          </ng-content>
        </fieldset>
      </form>
    }
  `,
})
export class WtFormComponent implements OnInit, OnChanges, OnDestroy {
  readonly schema = input.required<NgWtSchema>();
  readonly disabled = input(false);
  readonly readonly = input(false);

  readonly formReady = output<WtSignalForm>();
  readonly valueChange = output<WtFormModel>();
  readonly statusChange = output<WtFormStatus>();
  readonly submitted = output<WtFormModel>();
  readonly invalidSubmit = output<ValidationSummary>();

  private readonly engineService = inject(WtEngineService);
  private readonly formService = inject(WtFormService);
  private readonly activeForm = signal<WtSignalForm | null>(null);
  private readonly formElement = viewChild<ElementRef<HTMLFormElement>>('formElement');
  private lastCompiledSchema: NgWtSchema | null = null;
  private lastEmittedValue: WtFormModel | undefined;
  private lastEmittedStatus: WtFormStatus | undefined;
  private unsubModelSync: (() => void) | null = null;
  private observedValidation: WtValidation | null = null;
  private observedSchemaRevision: number | undefined;
  private unsubStatus: (() => void) | null = null;
  private submitting = false;
  private destroyed = false;

  /** Compiled Signal Form managed via component lifecycle hooks (`ngOnInit` / `ngOnChanges`). */
  readonly form = this.activeForm.asReadonly();

  readonly rootEntries = computed<WtRootNodeEntry[]>(() => {
    this.activeForm();
    this.formService.schemaVersion();
    const inputSchema = this.schema();
    const uiSchema = this.formService.getUiSchema() ?? inputSchema;
    if (!uiSchema?.fields) return [];
    return Object.entries(uiSchema.fields).map(([key, field]) => ({ key, field }));
  });

  constructor() {
    this.formService.bindHostInputs({
      readonly: this.readonly,
      disabled: this.disabled,
    });
  }

  ngOnInit(): void {
    this.syncSchema();
    this.ensureSubscriptions();
  }

  ngOnChanges(): void {
    this.syncSchema();
    this.ensureSubscriptions();
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.unsubModelSync?.();
    this.unsubModelSync = null;
    this.unsubStatus?.();
    this.unsubStatus = null;
    this.observedValidation = null;
  }

  private ensureSubscriptions(): void {
    if (!this.unsubModelSync) {
      this.unsubModelSync = this.formService.onModelSync(() => {
        this.observeValidationStatus();
        this.emitFormChanges();
      });
    }
    this.observeValidationStatus();
  }

  private observeValidationStatus(): void {
    const validation = this.engineService.getValidation();
    this.observedSchemaRevision = this.engineService.getEngine()?.getSchemaRevision();
    if (validation === this.observedValidation) return;
    this.unsubStatus?.();
    this.observedValidation = validation;
    this.unsubStatus =
      validation?.subscribeToValidationStatus(() => {
        // A pending check can start without changing validation results. Ignore
        // teardown of an old engine and let in-progress model sync emit at the end.
        if (validation !== this.engineService.getValidation() || this.formService.isSyncingModel())
          return;
        const engine = this.engineService.getEngine();
        // A recompile can settle pending validation before the service publishes its new model.
        if (engine?.getSchemaRevision() !== this.observedSchemaRevision) return;
        if (engine?.isEmitting()) {
          // Core validates before publishing the committed values. Model sync emits
          // synchronously for value edits. A silent commit can still clear a draft.
          const version = this.engineService.version();
          queueMicrotask(() => {
            if (
              validation === this.observedValidation &&
              version === this.engineService.version()
            ) {
              this.emitFormChanges();
            }
          });
          return;
        }
        this.emitFormChanges();
      }) ?? null;
  }

  private syncSchema(): void {
    const s = this.schema();
    if (!s) return;
    if (this.lastCompiledSchema === s) {
      this.emitFormChanges();
      return;
    }
    const compiled = this.formService.createForm(s);
    this.lastCompiledSchema = s;
    this.activeForm.set(compiled);
    this.lastEmittedValue = this.formService.value();
    this.lastEmittedStatus = this.formService.status();
    this.formReady.emit(compiled);
  }

  private emitFormChanges(): void {
    if (!this.activeForm()) return;
    const nextValue = this.formService.value();
    if (nextValue !== this.lastEmittedValue) {
      this.lastEmittedValue = nextValue;
      this.valueChange.emit(nextValue);
    }
    const nextStatus = this.formService.status();
    if (nextStatus !== this.lastEmittedStatus) {
      this.lastEmittedStatus = nextStatus;
      this.statusChange.emit(nextStatus);
    }
  }

  /** Expose engine service for parent hosts. */
  get engine(): WtEngineService {
    return this.engineService;
  }

  get formServiceRef(): WtFormService {
    return this.formService;
  }

  async onSubmit(event?: Event): Promise<void> {
    event?.preventDefault();
    const fieldTree = this.activeForm();
    if (!fieldTree) return;
    if (
      this.destroyed ||
      this.readonly() ||
      this.disabled() ||
      this.formService.isReadonly() ||
      this.formService.isDisabled() ||
      this.submitting
    ) {
      return;
    }
    const form =
      (event?.currentTarget as HTMLFormElement | null | undefined) ??
      this.formElement()?.nativeElement;
    this.submitting = true;
    const engineBefore = this.engineService.getEngine();
    const revisionBefore = engineBefore?.getSchemaRevision();
    try {
      fieldTree().markAsTouched();
      await this.engineService.withValidationSummary((summary) => {
        if (
          this.destroyed ||
          this.readonly() ||
          this.disabled() ||
          this.formService.isReadonly() ||
          this.formService.isDisabled() ||
          this.engineService.getEngine() !== engineBefore ||
          engineBefore?.getSchemaRevision() !== revisionBefore
        ) {
          return;
        }
        const invalidDraftPaths = new Set(
          summary.results
            .filter(({ errors }) => errors.some(({ rule }) => rule === ValidationRuleName.Draft))
            .map(({ path }) => path),
        );
        for (const path of invalidDraftPaths) this.formService.getField(path)?.().markAsTouched();
        if (invalidDraftPaths.size > 0 && form) {
          const control = Array.from(
            form.querySelectorAll<HTMLInputElement>('input[data-wt-field]'),
          ).find(
            (input) => invalidDraftPaths.has(input.dataset['wtField'] ?? '') && !input.disabled,
          );
          control?.focus();
        }
        const nativeParseErrors = fieldTree()
          .errorSummary()
          .filter(
            (err) =>
              err.kind !== 'wt' &&
              err.kind !== 'wtRange' &&
              err.kind !== 'wtAsync' &&
              err.kind !== 'wtEval' &&
              err.kind !== WtDraftErrorKind,
          );
        if (summary.ready && nativeParseErrors.length === 0) {
          this.submitted.emit(fieldTree().value());
          return;
        }
        if (summary.ready && nativeParseErrors.length > 0) {
          const errorsByPath: Record<string, readonly string[]> = {};
          for (const err of nativeParseErrors) {
            const message = err.message || 'Invalid input';
            errorsByPath['_form'] = Object.freeze([...(errorsByPath['_form'] ?? []), message]);
          }
          this.invalidSubmit.emit(
            Object.freeze({
              ...summary,
              valid: false,
              ready: false,
              errorsByPath: Object.freeze(errorsByPath),
            }),
          );
          return;
        }
        this.invalidSubmit.emit(summary);
      });
    } finally {
      this.submitting = false;
    }
  }
}
