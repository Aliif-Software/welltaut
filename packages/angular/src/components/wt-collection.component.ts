import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  Directive,
  TemplateRef,
  computed,
  contentChild,
  inject,
  input,
} from '@angular/core';
import type { EngineValue } from '@welltaut/core';

import {
  WtEngineService,
  type WtCollectionOrder,
  type WtCollectionRow,
} from '../services/wt-engine.service';
import { WtFormService } from '../services/wt-form.service';

export type { WtCollectionOrder, WtCollectionRow } from '../services/wt-engine.service';

/**
 * Typed context exposed to `<ng-template wtCollectionTemplate>` inside `<wt-collection>`.
 *
 * Rows follow `order` (`'presentation'` by default, or `'numeric'` for sparse slot order).
 * `moveByKey(rowKey, targetPosition)` always expects a zero-based rank in the current presentation
 * order, never a concrete sparse index.
 */
export interface WtCollectionTemplateContext {
  readonly $implicit: readonly WtCollectionRow[];
  readonly rows: readonly WtCollectionRow[];
  readonly count: number;
  readonly order: WtCollectionOrder;
  readonly disabled: boolean;
  readonly resolveFieldPath: (rowKey: string, fieldName: string) => string;
  readonly append: (initial?: Record<string, EngineValue>) => void;
  readonly removeByKey: (rowKey: string) => void;
  readonly moveByKey: (rowKey: string, targetPosition: number) => void;
  readonly clear: () => void;
}

/**
 * Marks the consumer-provided row template for a headless `<wt-collection>` host and narrows the
 * template context under strict Angular template type checking.
 */
@Directive({
  selector: 'ng-template[wtCollectionTemplate]',
  standalone: true,
})
export class WtCollectionTemplateDirective {
  static ngTemplateContextGuard(
    _directive: WtCollectionTemplateDirective,
    _context: unknown,
  ): _context is WtCollectionTemplateContext {
    return true;
  }
}

/**
 * Headless collection orchestrator for `@welltaut/angular`.
 *
 * Exposes core transactional row descriptors, sparse-index-safe path resolution, and atomic
 * `append`, `removeByKey`, `moveByKey`, and `clear` helpers to a consumer-provided `<ng-template
 * wtCollectionTemplate>` without imposing table markup or pagination styles.
 */
@Component({
  selector: 'wt-collection',
  standalone: true,
  imports: [NgTemplateOutlet],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (templateRef(); as tpl) {
      <ng-container *ngTemplateOutlet="tpl; context: context()" />
    }
  `,
})
export class WtCollectionComponent {
  /** Canonical collection root path, for example `"items"` or `"groups[0].items"`. */
  readonly collectionPath = input.required<string>();
  /** Row order projected into `rows`. Defaults to `'presentation'` so moves reorder visibly. */
  readonly order = input<WtCollectionOrder>('presentation');

  readonly templateRef = contentChild<
    WtCollectionTemplateDirective,
    TemplateRef<WtCollectionTemplateContext>
  >(WtCollectionTemplateDirective, {
    read: TemplateRef,
    descendants: false,
  });

  private readonly engineService = inject(WtEngineService);
  private readonly formService = inject(WtFormService);

  readonly mutationDisabled = computed<boolean>(
    () => this.formService.isDisabled() || this.formService.isReadonly(),
  );

  readonly rows = computed<readonly WtCollectionRow[]>(() =>
    this.engineService.collectionRows(this.collectionPath(), this.order())(),
  );

  readonly count = computed<number>(() => this.rows().length);

  /** Build canonical item field path from a live row key, or `''` if the key was removed. */
  readonly resolveFieldPath = (rowKey: string, fieldName: string): string =>
    this.engineService.fieldPathForRowKey(this.collectionPath(), rowKey, fieldName);

  /** Append a new row with optional initial field values (no-op when readonly or disabled). */
  readonly append = (initial?: Record<string, EngineValue>): void => {
    if (this.mutationDisabled()) return;
    this.engineService.appendItem(this.collectionPath(), initial);
  };

  /** Remove the row identified by `rowKey` (no-op when missing, readonly, or disabled). */
  readonly removeByKey = (rowKey: string): void => {
    if (this.mutationDisabled()) return;
    this.engineService.removeByKey(this.collectionPath(), rowKey);
  };

  /**
   * Move `rowKey` to a zero-based `targetPosition` in the current presentation order while
   * preserving its key and concrete sparse index. Delegates range and invalid-key validation
   * directly to Core `moveItemByKey`.
   */
  readonly moveByKey = (rowKey: string, targetPosition: number): void => {
    if (this.mutationDisabled()) return;
    this.engineService.moveItemByKey(this.collectionPath(), rowKey, targetPosition);
  };

  /** Remove all live rows in one atomic transaction (no-op when readonly or disabled). */
  readonly clear = (): void => {
    if (this.mutationDisabled()) return;
    this.engineService.clearCollection(this.collectionPath());
  };

  readonly context = computed<WtCollectionTemplateContext>(() => {
    const rows = this.rows();
    return Object.freeze({
      $implicit: rows,
      rows,
      count: rows.length,
      order: this.order(),
      disabled: this.mutationDisabled(),
      resolveFieldPath: this.resolveFieldPath,
      append: this.append,
      removeByKey: this.removeByKey,
      moveByKey: this.moveByKey,
      clear: this.clear,
    });
  });
}
