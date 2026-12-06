import {
  Component,
  ChangeDetectionStrategy,
  computed,
  forwardRef,
  inject,
  input,
  signal,
} from '@angular/core';
import type { EngineValue } from '@welltaut/core';

import { WtFieldType } from '../constants';
import { NgWtField, NgWtSchema } from '../schema-transform';
import { WtEngineService } from '../services/wt-engine.service';
import { WtFormService, WtSignalForm } from '../services/wt-form.service';
import { WtFieldComponent } from './wt-field.component';
import { WtNodeComponent } from './wt-node.component';

interface CollectionItem {
  engineIndex: number;
  key: string;
}

@Component({
  selector: 'wt-collection',
  standalone: true,
  imports: [WtFieldComponent, forwardRef(() => WtNodeComponent)],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (resolvedField()) {
      <div>
        <div class="wt-collection-header">
          <ng-content select="[slot='title']"></ng-content>
          <div class="wt-collection-actions">
            <button type="button" data-wt-action="add-item" (click)="addItem()" class="wt-btn-add">
              + Add
            </button>
            @if (items().length > 0) {
              <button
                type="button"
                data-wt-action="clear-items"
                (click)="clearAll()"
                class="wt-btn-clear"
              >
                Clear all
              </button>
            }
          </div>
        </div>

        @if (items().length > 0) {
          <div class="wt-collection-table-wrap">
            <table class="wt-collection-table">
              <thead class="wt-collection-thead">
                <tr class="wt-collection-head-row">
                  <th class="wt-collection-th-narrow"></th>
                  @for (key of itemFieldKeys(); track key) {
                    <th class="wt-collection-th">
                      {{ getItemField(key)?.ui?.label || key }}
                    </th>
                  }
                  <th class="wt-collection-th-narrow"></th>
                </tr>
              </thead>
              <tbody>
                @for (item of paginatedItems(); track item.key) {
                  <tr class="wt-collection-row">
                    <td class="wt-collection-index">
                      {{ currentPage() * pageSize + $index + 1 }}
                    </td>
                    @for (key of itemFieldKeys(); track key) {
                      <td class="wt-collection-cell">
                        @if (isNestedItemField(key)) {
                          <wt-node
                            [path]="getRowFieldPath(item.key, key)"
                            [field]="getItemField(key)"
                            [hideLabel]="true"
                          />
                        } @else {
                          <wt-field
                            [fieldName]="getRowFieldPath(item.key, key)"
                            [hideLabel]="true"
                          />
                        }
                      </td>
                    }
                    <td class="wt-collection-remove-cell">
                      <button
                        type="button"
                        data-wt-action="remove-item"
                        (click)="removeByKey(item.key)"
                        class="wt-collection-remove"
                        title="Remove"
                      >
                        <svg
                          xmlns="http://www.w3.org/2000/svg"
                          width="14"
                          height="14"
                          fill="none"
                          viewBox="0 0 24 24"
                          stroke="currentColor"
                          stroke-width="2"
                        >
                          <path
                            stroke-linecap="round"
                            stroke-linejoin="round"
                            d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                          />
                        </svg>
                      </button>
                    </td>
                  </tr>
                }
              </tbody>
              <tfoot>
                <tr class="wt-collection-tfoot-row">
                  <td [attr.colspan]="itemFieldKeys().length + 2" class="wt-collection-tfoot-cell">
                    <div class="wt-collection-pagination">
                      <span class="wt-collection-page-info">
                        {{ startIndex() + 1 }}–{{ endIndex() }} of {{ items().length }} row{{
                          items().length === 1 ? '' : 's'
                        }}
                      </span>
                      @if (totalPages() > 1) {
                        <div class="wt-collection-pager">
                          <button
                            type="button"
                            data-wt-action="prev-page"
                            (click)="prevPage()"
                            [disabled]="currentPage() === 0"
                            class="wt-page-btn"
                          >
                            Prev
                          </button>
                          <span class="wt-collection-page-label"
                            >{{ currentPage() + 1 }} / {{ totalPages() }}</span
                          >
                          <button
                            type="button"
                            data-wt-action="next-page"
                            (click)="nextPage()"
                            [disabled]="currentPage() >= totalPages() - 1"
                            class="wt-page-btn"
                          >
                            Next
                          </button>
                        </div>
                      }
                    </div>
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        } @else {
          <div class="wt-collection-empty">
            <p class="wt-collection-empty-text">No items added yet</p>
            <button
              type="button"
              data-wt-action="add-first-item"
              (click)="addItem()"
              class="wt-btn-add-first"
            >
              Add your first item
            </button>
          </div>
        }
      </div>
    }
  `,
})
export class WtCollectionComponent {
  readonly field = input<NgWtField | undefined>(undefined);
  readonly collectionPath = input.required<string>();
  readonly form = input<WtSignalForm | undefined>(undefined);

  private readonly engineService = inject(WtEngineService);
  private readonly formService = inject(WtFormService);

  readonly pageSize = 5;
  private readonly requestedPage = signal(0);

  /** Explicit input wins; otherwise resolve the collection from the authoring schema. */
  readonly resolvedField = computed(() => {
    this.formService.schemaVersion();
    return this.field() ?? this.formService.resolveField(this.collectionPath());
  });

  readonly items = computed<CollectionItem[]>(() => {
    const path = this.collectionPath();
    this.engineService.version();
    const rows = this.engineService.getEngine()?.getCollectionRows(path);
    if (rows) {
      return rows.map((row) => ({ engineIndex: row.index, key: row.key }));
    }
    return this.engineService
      .collectionIndices(path)
      .slice()
      .sort((a, b) => a - b)
      .map((engineIndex) => ({
        engineIndex,
        key: this.engineService.rowKeyAt(path, engineIndex) ?? `${path}#${engineIndex}`,
      }));
  });

  readonly totalPages = computed(() => Math.ceil(this.items().length / this.pageSize));

  /** Clamped current page derived reactively so undo/redo or importState never leaves an empty page. */
  readonly currentPage = computed(() => {
    const maxPage = Math.max(0, this.totalPages() - 1);
    return Math.max(0, Math.min(this.requestedPage(), maxPage));
  });

  readonly startIndex = computed(() => this.currentPage() * this.pageSize);
  readonly endIndex = computed(() =>
    Math.min(this.startIndex() + this.pageSize, this.items().length),
  );

  readonly paginatedItems = computed<CollectionItem[]>(() => {
    const all = this.items();
    const start = this.startIndex();
    const end = this.endIndex();
    return all.slice(start, end);
  });

  readonly itemFieldKeys = computed<string[]>(() => {
    const schema = this.resolveItemSchema();
    if (schema) {
      return Object.keys(schema.fields ?? {});
    }
    return [];
  });

  private resolveItemSchema(): NgWtSchema | undefined {
    const direct = this.resolvedField()?.collection?.itemSchema;
    if (direct && typeof direct === 'object') return direct;
    const resolved = this.formService.resolveField(this.collectionPath())?.collection?.itemSchema;
    return resolved && typeof resolved === 'object' ? resolved : undefined;
  }

  isNestedItemField(key: string): boolean {
    const field = this.getItemField(key);
    return Boolean(
      field &&
      (field.type === WtFieldType.Object ||
        field.fields ||
        field.type === WtFieldType.Collection ||
        field.collection),
    );
  }

  addItem(): void {
    const schema = this.resolveItemSchema();
    const defaults: Record<string, EngineValue> = {};
    if (schema) {
      this.collectDefaultItemValues(schema.fields, '', defaults);
    }
    this.engineService.appendItem(this.collectionPath(), defaults);
  }

  private collectDefaultItemValues(
    fields: Record<string, NgWtField>,
    prefix: string,
    defaults: Record<string, EngineValue>,
  ): void {
    for (const [key, field] of Object.entries(fields)) {
      const fullKey = prefix ? `${prefix}.${key}` : key;
      if (field.rule || field.type === WtFieldType.Collection || field.collection) continue;
      if (field.fields) {
        this.collectDefaultItemValues(field.fields, fullKey, defaults);
        continue;
      }
      if (field.type === WtFieldType.Object) continue;
      const defaultValue = this.defaultItemValue(field);
      if (defaultValue !== undefined) {
        defaults[fullKey] = defaultValue;
      }
    }
  }

  private defaultItemValue(field: NgWtField): EngineValue | undefined {
    if (field.type === WtFieldType.Collection || field.collection) return undefined;
    if (field.value !== undefined) return field.value as EngineValue;
    if (field.type === WtFieldType.Number) return null;
    if (field.type === WtFieldType.Checkbox) return false;
    return '';
  }

  removeItem(index: number): void {
    this.engineService.removeItem(this.collectionPath(), index);
    this.clampCurrentPage();
  }

  removeByKey(rowKey: string): void {
    this.engineService.removeByKey(this.collectionPath(), rowKey);
    this.clampCurrentPage();
  }

  clearAll(): void {
    this.engineService.clearCollection(this.collectionPath());
    this.clampCurrentPage();
  }

  private clampCurrentPage(): void {
    const maxPage = Math.max(0, this.totalPages() - 1);
    if (this.requestedPage() > maxPage) {
      this.requestedPage.set(maxPage);
    }
  }

  prevPage(): void {
    this.requestedPage.set(Math.max(0, this.currentPage() - 1));
  }

  nextPage(): void {
    this.requestedPage.set(Math.min(Math.max(0, this.totalPages() - 1), this.currentPage() + 1));
  }

  getItemField(key: string): NgWtField | undefined {
    const schema = this.resolveItemSchema();
    if (schema) {
      return schema.fields[key];
    }
    return undefined;
  }

  getItemFieldPath(index: number, key: string): string {
    return `${this.collectionPath()}[${index}].${key}`;
  }

  /** Field path for a stable row key. Returns '' once the row key has been deleted. */
  getRowFieldPath(rowKey: string, key: string): string {
    return this.engineService.fieldPathForRowKey(this.collectionPath(), rowKey, key);
  }
}
