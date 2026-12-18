import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { CommandOrigin, CommandType, type EngineValue } from '@welltaut/core';

import {
  getNodeHint,
  getNodeLabel,
  getNodePlaceholder,
  getPrimaryType,
  isComputedNode,
  isDecimalNode,
  type JsonObjectSchema,
} from '../../../../../shared/playground/schema-utils';
import { PlaygroundEngineService } from './playground-engine.service';
import { PlaygroundFocusTargetDirective } from './playground-focus-target.directive';
import { SelectMenuComponent, type SelectMenuOption } from './select-menu.component';

interface SchemaEntry {
  readonly key: string;
  readonly path: string;
  readonly node: JsonObjectSchema;
  readonly kind: 'object' | 'collection' | 'scalar';
  readonly required: boolean;
  readonly label: string;
  readonly hint: string | undefined;
  readonly placeholder: string | undefined;
  readonly isComputed: boolean;
  readonly isDecimal: boolean;
  readonly primaryType: string;
  readonly enumOptions: readonly (string | number | boolean)[];
}

function buildDefaultRow(itemSchema: JsonObjectSchema): Record<string, EngineValue> {
  const overrides: Record<string, EngineValue> = {};
  const props = itemSchema.properties;
  if (!props) return overrides;
  for (const [key, child] of Object.entries(props)) {
    if (isComputedNode(child)) continue;
    if (isDecimalNode(child)) {
      overrides[key] = '0';
      continue;
    }
    const primary = getPrimaryType(child.type);
    if (primary === 'boolean') overrides[key] = false;
    else if (primary === 'integer') overrides[key] = 1;
    else if (primary === 'number') overrides[key] = 0;
    else if (Array.isArray(child.type) && child.type.includes('null')) overrides[key] = null;
    else overrides[key] = '';
  }
  return overrides;
}

@Component({
  selector: 'app-playground-form-renderer',
  standalone: true,
  imports: [PlaygroundFocusTargetDirective, SelectMenuComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="space-y-3">
      @for (entry of entries(); track entry.path) {
        @if (entry.kind === 'object') {
          <fieldset class="rounded border border-line bg-page p-3 space-y-2">
            <legend class="px-1.5 text-xs font-semibold text-foreground">
              {{ entry.label }}
              <span class="ml-2 font-mono text-xs font-normal text-muted">{{ entry.path }}</span>
            </legend>
            <app-playground-form-renderer
              [schema]="entry.node"
              [prefix]="entry.path"
              (inspectPath)="inspectPath.emit($event)"
              (formEdit)="formEdit.emit()"
            />
          </fieldset>
        } @else if (entry.kind === 'collection') {
          <div class="space-y-2 rounded border border-line bg-page p-3">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h3 class="text-xs font-semibold text-foreground">{{ entry.label }}</h3>
                <p class="text-xs font-mono text-muted">
                  {{ entry.path }} · {{ getRows(entry.path).length }}
                  {{ getRows(entry.path).length === 1 ? 'row' : 'rows' }}
                </p>
              </div>
              <button
                type="button"
                [attr.data-testid]="'add-row-' + entry.path"
                (click)="appendRow(entry.path, entry.node)"
                class="rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-hover transition-colors"
              >
                Add row
              </button>
            </div>

            @if (getRows(entry.path).length === 0) {
              <p
                class="rounded border border-dashed border-line bg-surface px-3 py-4 text-center text-xs text-muted"
              >
                No items. Click Add row to insert one.
              </p>
            } @else {
              <div class="space-y-3">
                @for (row of getRows(entry.path); track row.key; let pos = $index) {
                  <div
                    [attr.data-testid]="'row-' + entry.path + '-' + row.key"
                    class="rounded border border-line bg-surface p-4 space-y-3"
                  >
                    <div class="flex items-center justify-between gap-2 border-b border-line pb-2">
                      <span class="text-xs font-mono text-muted">
                        #{{ pos + 1 }} · key:{{ row.key }} · idx:{{ row.index }}
                      </span>
                      <div class="flex items-center gap-1">
                        <button
                          type="button"
                          [disabled]="pos === 0"
                          [attr.aria-label]="'Move row ' + (pos + 1) + ' up'"
                          (click)="moveRow(entry.path, row.key, pos - 1)"
                          class="cursor-pointer rounded border border-line bg-surface px-2 py-0.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Up
                        </button>
                        <button
                          type="button"
                          [disabled]="pos === getRows(entry.path).length - 1"
                          [attr.aria-label]="'Move row ' + (pos + 1) + ' down'"
                          (click)="moveRow(entry.path, row.key, pos + 1)"
                          class="cursor-pointer rounded border border-line bg-surface px-2 py-0.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          Down
                        </button>
                        <button
                          type="button"
                          [attr.aria-label]="'Remove row ' + (pos + 1)"
                          (click)="removeRow(entry.path, row.key)"
                          class="cursor-pointer rounded border border-danger bg-surface px-2 py-0.5 text-xs font-medium text-danger hover:bg-danger-soft"
                        >
                          Remove
                        </button>
                      </div>
                    </div>

                    <div class="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                      @for (
                        itemEntry of getItemEntries(entry.node, entry.path, row.key);
                        track itemEntry.path
                      ) {
                        @if (isVisible(itemEntry.path)) {
                          <div class="min-w-0 space-y-1">
                            <div class="flex items-center justify-between gap-2">
                              <label
                                [attr.for]="'pg-' + itemEntry.path"
                                class="text-xs font-medium text-foreground"
                              >
                                {{ itemEntry.label }}
                                @if (itemEntry.required && !itemEntry.isComputed) {
                                  <span class="text-danger">*</span>
                                }
                              </label>
                              <button
                                type="button"
                                (click)="inspectPath.emit(itemEntry.path)"
                                class="cursor-pointer rounded border border-line bg-page px-1.5 py-0.5 text-xs font-mono text-foreground hover:border-brand hover:bg-brand-soft transition-colors"
                              >
                                {{
                                  itemEntry.isComputed
                                    ? 'rule'
                                    : itemEntry.isDecimal
                                      ? 'decimal'
                                      : 'field'
                                }}
                              </button>
                            </div>
                            @if (itemEntry.isComputed) {
                              <output
                                [attr.id]="'pg-' + itemEntry.path"
                                class="block min-h-8 w-full rounded border border-dashed border-line bg-transparent px-2.5 py-1.5 font-mono text-xs text-foreground cursor-default"
                                >{{ getDisplayValue(itemEntry.path) }}</output
                              >
                            } @else if (itemEntry.primaryType === 'boolean') {
                              <input
                                type="checkbox"
                                [attr.id]="'pg-' + itemEntry.path"
                                [attr.data-wt-path]="itemEntry.path"
                                [appPlaygroundFocusTarget]="itemEntry.path"
                                [checked]="isChecked(itemEntry.path)"
                                (change)="onBooleanChange(itemEntry.path, $event)"
                                class="h-4 w-4 rounded border-line accent-brand"
                              />
                            } @else {
                              <input
                                type="text"
                                [attr.id]="'pg-' + itemEntry.path"
                                [attr.data-wt-path]="itemEntry.path"
                                [appPlaygroundFocusTarget]="itemEntry.path"
                                [value]="getDisplayValue(itemEntry.path)"
                                [attr.placeholder]="itemEntry.placeholder ?? null"
                                (input)="onValueInput(itemEntry.path, itemEntry, $event)"
                                class="w-full rounded border border-line bg-surface px-2.5 py-1.5 text-xs text-foreground focus:border-brand"
                              />
                            }
                            @if (getFieldError(itemEntry.path); as err) {
                              <p class="break-words text-xs text-danger">{{ err }}</p>
                            }
                          </div>
                        }
                      }
                    </div>
                  </div>
                }
              </div>
            }
          </div>
        } @else if (isVisible(entry.path)) {
          <div class="min-w-0 space-y-1">
            <div class="flex items-center justify-between gap-2">
              <label [attr.for]="'pg-' + entry.path" class="text-xs font-medium text-foreground">
                {{ entry.label }}
                @if (entry.required && !entry.isComputed) {
                  <span class="text-danger">*</span>
                }
              </label>
              <button
                type="button"
                (click)="inspectPath.emit(entry.path)"
                class="cursor-pointer rounded border border-line bg-page px-1.5 py-0.5 text-xs font-mono text-foreground hover:border-brand hover:bg-brand-soft transition-colors"
                [title]="'Inspect explain(' + entry.path + ')'"
              >
                {{ entry.isComputed ? 'rule' : entry.isDecimal ? 'decimal' : 'field' }} ·
                {{ entry.path }}
              </button>
            </div>

            @if (entry.isComputed) {
              <output
                [attr.id]="'pg-' + entry.path"
                class="block min-h-8 w-full rounded border border-dashed border-line bg-transparent px-2.5 py-1.5 font-mono text-xs text-foreground cursor-default"
                >{{ getDisplayValue(entry.path) }}</output
              >
            } @else if (entry.primaryType === 'boolean') {
              <div class="flex items-center gap-2">
                <input
                  type="checkbox"
                  [attr.id]="'pg-' + entry.path"
                  [attr.data-wt-path]="entry.path"
                  [appPlaygroundFocusTarget]="entry.path"
                  [checked]="isChecked(entry.path)"
                  (change)="onBooleanChange(entry.path, $event)"
                  class="h-4 w-4 rounded border-line accent-brand"
                />
                @if (entry.hint) {
                  <span class="text-xs text-muted">{{ entry.hint }}</span>
                }
              </div>
            } @else if (entry.enumOptions.length > 0) {
              <app-select-menu
                [ariaLabel]="entry.label"
                [focusPath]="entry.path"
                [value]="getDisplayValue(entry.path)"
                [options]="getSelectOptions(entry)"
                (valueChange)="onSelectChange(entry.path, entry, $event)"
                hostClass="w-full"
              />
            } @else {
              <input
                type="text"
                [attr.id]="'pg-' + entry.path"
                [attr.data-wt-path]="entry.path"
                [appPlaygroundFocusTarget]="entry.path"
                [value]="getDisplayValue(entry.path)"
                [attr.placeholder]="entry.placeholder ?? null"
                (input)="onValueInput(entry.path, entry, $event)"
                class="w-full rounded border border-line bg-surface px-2.5 py-1.5 text-xs text-foreground focus:border-brand"
              />
            }

            @if (entry.hint && entry.primaryType !== 'boolean') {
              <p class="text-xs text-muted">{{ entry.hint }}</p>
            }
            @if (getFieldError(entry.path); as err) {
              <p class="break-words text-xs text-danger">{{ err }}</p>
            }
          </div>
        }
      }
    </div>
  `,
})
export class PlaygroundFormRendererComponent {
  readonly schema = input.required<JsonObjectSchema>();
  readonly prefix = input('');

  readonly inspectPath = output<string>();
  readonly formEdit = output<void>();

  private readonly engineService = inject(PlaygroundEngineService);

  readonly entries = computed<readonly SchemaEntry[]>(() => {
    const props = this.schema().properties;
    if (!props) return [];
    const requiredSet = new Set(this.schema().required ?? []);
    const pfx = this.prefix();
    return Object.entries(props).map(([key, node]) => {
      const path = pfx ? `${pfx}.${key}` : key;
      const primaryType = getPrimaryType(node.type);
      const kind: SchemaEntry['kind'] =
        primaryType === 'object' && node.properties
          ? 'object'
          : primaryType === 'array' && node.items && getPrimaryType(node.items.type) === 'object'
            ? 'collection'
            : 'scalar';
      return {
        key,
        path,
        node,
        kind,
        required: requiredSet.has(key),
        label: getNodeLabel(key, node),
        hint: getNodeHint(node),
        placeholder: getNodePlaceholder(node),
        isComputed: isComputedNode(node),
        isDecimal: isDecimalNode(node),
        primaryType,
        enumOptions: (node.enum ?? []).filter((v): v is string | number | boolean => v !== null),
      };
    });
  });

  isVisible(path: string): boolean {
    this.engineService.version();
    if (!this.engineService.engine.isCompiled()) return false;
    return this.engineService.engine.isFieldVisible(path);
  }

  getRows(collectionPath: string): readonly { key: string; index: number }[] {
    this.engineService.version();
    if (!this.engineService.engine.isCompiled()) return [];
    return this.engineService.engine.getPresentationRows(collectionPath);
  }

  getItemEntries(
    collectionSchema: JsonObjectSchema,
    collectionPath: string,
    rowKey: string,
  ): readonly SchemaEntry[] {
    const itemSchema = collectionSchema.items;
    if (!itemSchema?.properties) return [];
    const requiredSet = new Set(itemSchema.required ?? []);
    const result: SchemaEntry[] = [];
    for (const [fieldKey, fieldNode] of Object.entries(itemSchema.properties)) {
      const path = this.engineService.engine.resolveCollectionPath(
        collectionPath,
        rowKey,
        fieldKey,
      );
      if (!path) continue;
      result.push({
        key: fieldKey,
        path,
        node: fieldNode,
        kind: 'scalar',
        required: requiredSet.has(fieldKey),
        label: getNodeLabel(fieldKey, fieldNode),
        hint: getNodeHint(fieldNode),
        placeholder: getNodePlaceholder(fieldNode),
        isComputed: isComputedNode(fieldNode),
        isDecimal: isDecimalNode(fieldNode),
        primaryType: getPrimaryType(fieldNode.type),
        enumOptions: (fieldNode.enum ?? []).filter(
          (v): v is string | number | boolean => v !== null,
        ),
      });
    }
    return result;
  }

  getDisplayValue(path: string): string {
    this.engineService.version();
    const node = this.engineService.engine.getBlackboard().get(path);
    if (!node || node.kind !== 'value' || node.value === null || node.value === undefined) {
      return '';
    }
    return String(node.value);
  }

  isChecked(path: string): boolean {
    this.engineService.version();
    const node = this.engineService.engine.getBlackboard().get(path);
    return node?.kind === 'value' && Boolean(node.value);
  }

  getFieldError(path: string): string | null {
    this.engineService.version();
    if (!this.engineService.engine.isCompiled()) return null;
    const status = this.engineService.validation.getValidationStatus([path]);
    const issue = status.issues[0];
    if (!issue) return null;
    if (issue.kind === 'pending') return 'Validation pending';
    if (issue.kind === 'evaluation') return `${issue.error.code}: ${issue.error.message}`;
    return issue.messages.map((m) => m.message).join('; ') || null;
  }

  onBooleanChange(path: string, event: Event): void {
    const target = event.target as HTMLInputElement;
    this.engineService.dispatch({
      type: CommandType.SetValue,
      path,
      payload: target.checked,
      origin: CommandOrigin.User,
    });
    this.formEdit.emit();
  }

  getSelectOptions(entry: SchemaEntry): readonly SelectMenuOption[] {
    return entry.enumOptions.map((opt) => ({ value: String(opt), label: String(opt) }));
  }

  onSelectChange(path: string, entry: SchemaEntry, raw: string): void {
    let payload: EngineValue = raw;
    if (entry.isDecimal) {
      payload = raw.trim() === '' ? null : raw.trim();
    } else if (entry.primaryType === 'integer' || entry.primaryType === 'number') {
      if (raw.trim() === '') {
        payload = null;
      } else {
        const parsed = Number(raw);
        payload = Number.isFinite(parsed) ? parsed : raw;
      }
    } else if (entry.primaryType === 'boolean') {
      payload = raw === 'true';
    }
    this.engineService.dispatch({
      type: CommandType.SetValue,
      path,
      payload,
      origin: CommandOrigin.User,
    });
    this.formEdit.emit();
  }

  onValueInput(path: string, entry: SchemaEntry, event: Event): void {
    const target = event.target as HTMLInputElement | HTMLSelectElement;
    const raw = target.value;
    let payload: EngineValue = raw;
    if (entry.isDecimal) {
      payload = raw.trim() === '' ? null : raw.trim();
    } else if (entry.primaryType === 'integer' || entry.primaryType === 'number') {
      if (raw.trim() === '') {
        payload = null;
      } else {
        const parsed = Number(raw);
        payload = Number.isFinite(parsed) ? parsed : raw;
      }
    }
    this.engineService.dispatch({
      type: CommandType.SetValue,
      path,
      payload,
      origin: CommandOrigin.User,
    });
    this.formEdit.emit();
  }

  appendRow(collectionPath: string, collectionSchema: JsonObjectSchema): void {
    const overrides = collectionSchema.items ? buildDefaultRow(collectionSchema.items) : {};
    this.engineService.engine.appendItem(collectionPath, overrides);
    this.formEdit.emit();
  }

  moveRow(collectionPath: string, rowKey: string, toPosition: number): void {
    this.engineService.engine.moveItemByKey(collectionPath, rowKey, toPosition);
    this.formEdit.emit();
  }

  removeRow(collectionPath: string, rowKey: string): void {
    this.engineService.engine.removeItemByKey(collectionPath, rowKey);
    this.formEdit.emit();
  }
}
