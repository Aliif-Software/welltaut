import {
  ChangeDetectionStrategy,
  Component,
  computed,
  forwardRef,
  inject,
  input,
} from '@angular/core';

import { WtFieldType } from '../constants';
import { NgWtField } from '../schema-transform';
import { WtEngineService } from '../services/wt-engine.service';
import { WtFormService } from '../services/wt-form.service';
import { WT_TEXT_RESOLVER } from '../services/wt-text-resolver';
import { tryInjectOptional } from '../try-inject';
import { WtCollectionComponent } from './wt-collection.component';
import { WtFieldComponent } from './wt-field.component';

export interface WtChildNodeEntry {
  key: string;
  path: string;
  field: NgWtField;
}

/**
 * Recursive schema node renderer (`<wt-node>`).
 *
 * Automatically inspects a schema node's `type`, `level`, and `visibility` rule to render:
 *
 * - Nested `object` groups with level-appropriate headers and responsive grids
 * - Dynamic `collection` tables via `<wt-collection>`
 * - Leaf controls and computed displays via `<wt-field>`
 */
@Component({
  selector: 'wt-node',
  standalone: true,
  imports: [WtFieldComponent, WtCollectionComponent, forwardRef(() => WtNodeComponent)],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (resolvedField()) {
      @if (isVisible()) {
        @if (isObjectGroup()) {
          <section [class]="groupContainerClass()" [attr.data-level]="level()">
            @if (hideLabel() === false && resolvedLabel(); as label) {
              @if (level() === 0) {
                <h2 class="wt-node-title">{{ label }}</h2>
              } @else {
                <h3 class="wt-node-subtitle">
                  {{ label }}
                </h3>
              }
            }
            <div class="wt-node-grid">
              @for (child of childEntries(); track child.path) {
                <wt-node [path]="child.path" [field]="child.field" [level]="level() + 1" />
              }
            </div>
          </section>
        } @else if (isCollection()) {
          <section [attr.data-level]="level()">
            <wt-collection [collectionPath]="path()">
              <h2 slot="title" class="wt-collection-title">
                {{ resolvedLabel() }}
              </h2>
            </wt-collection>
          </section>
        } @else {
          <wt-field [fieldName]="path()" [hideLabel]="hideLabel()" [level]="level()" />
        }
      }
    }
  `,
})
export class WtNodeComponent {
  readonly path = input.required<string>();
  readonly field = input<NgWtField | undefined>(undefined);
  readonly level = input(0);
  readonly hideLabel = input(false);

  private readonly formService = inject(WtFormService);
  private readonly engineService = inject(WtEngineService);
  private readonly textResolver = tryInjectOptional(WT_TEXT_RESOLVER);

  readonly resolvedField = computed<NgWtField | undefined>(() => {
    this.formService.schemaVersion();
    return this.field() ?? this.formService.resolveField(this.path());
  });

  readonly resolvedLabel = computed(() => {
    const field = this.resolvedField();
    if (field === undefined) return undefined;
    const label = this.textResolver?.label?.(this.path(), field) ?? field.ui?.label;
    return label ?? (this.isCollection() ? this.path() : undefined);
  });

  readonly isVisible = computed<boolean>(() => {
    this.engineService.version();
    return this.formService.isFieldVisibleSafe(this.path());
  });

  readonly isObjectGroup = computed<boolean>(() => {
    const f = this.resolvedField();
    return Boolean(f && (f.type === WtFieldType.Object || f.fields));
  });

  readonly isCollection = computed<boolean>(() => {
    const f = this.resolvedField();
    return Boolean(f && (f.type === WtFieldType.Collection || f.collection));
  });

  readonly childEntries = computed<WtChildNodeEntry[]>(() => {
    const f = this.resolvedField();
    if (!f?.fields) return [];
    const prefix = this.path();
    return Object.entries(f.fields).map(([key, childField]) => ({
      key,
      path: prefix ? `${prefix}.${key}` : key,
      field: childField,
    }));
  });

  readonly groupContainerClass = computed(() =>
    this.level() === 0 ? 'wt-node-root' : 'wt-node-nested',
  );
}
