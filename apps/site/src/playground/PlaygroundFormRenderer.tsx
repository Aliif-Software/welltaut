import { WtProtocolError, type EngineValue } from '@welltaut/core';
import { WtCollection, WtField, useWtEngineContext, type WtFieldType } from '@welltaut/react';

import {
  getNodeHint,
  getNodeLabel,
  getNodePlaceholder,
  getPrimaryType,
  isComputedNode,
  isDecimalNode,
  type JsonObjectSchema,
} from '../../../shared/playground/schema-utils';

export interface PlaygroundFormRendererProps {
  readonly schema: JsonObjectSchema;
  readonly prefix?: string;
  readonly onInspectPath?: (path: string) => void;
  readonly onFormEdit?: () => void;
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

function resolveFieldType(node: JsonObjectSchema): WtFieldType {
  if (isComputedNode(node)) return 'computed';
  if (node.enum && node.enum.length > 0) return 'select';
  const primary = getPrimaryType(node.type);
  if (primary === 'boolean') return 'checkbox';
  if (primary === 'number' || primary === 'integer' || isDecimalNode(node)) return 'number';
  return 'text';
}

interface ScalarNodeProps {
  readonly name: string;
  readonly path: string;
  readonly node: JsonObjectSchema;
  readonly required: boolean;
  readonly onInspectPath?: (path: string) => void;
}

function ScalarNode({ name, path, node, required, onInspectPath }: ScalarNodeProps) {
  const fieldType = resolveFieldType(node);
  const label = getNodeLabel(name, node);
  const hint = getNodeHint(node);
  const placeholder = getNodePlaceholder(node);
  const isComputed = isComputedNode(node);
  const isDecimal = isDecimalNode(node);

  const options =
    node.enum && node.enum.length > 0
      ? node.enum
          .filter((entry): entry is string | number | boolean => entry !== null)
          .map((entry) => ({ label: String(entry), value: entry }))
      : undefined;

  return (
    <div className="min-w-0 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="sr-only">{label}</span>
        {onInspectPath ? (
          <button
            type="button"
            onClick={() => onInspectPath(path)}
            className="ml-auto cursor-pointer rounded border border-line bg-inset px-1.5 py-0.5 text-xs font-mono text-foreground hover:border-brand hover:bg-brand-soft transition-colors"
            title={`Inspect explain("${path}")`}
          >
            {isComputed ? 'rule' : isDecimal ? 'decimal' : 'field'} · {path}
          </button>
        ) : null}
      </div>
      <WtField
        path={path}
        label={label}
        {...(hint ? { hint } : {})}
        {...(placeholder ? { placeholder } : {})}
        {...(options ? { options } : {})}
        type={fieldType}
        required={required && !isComputed}
        showErrorsOnTouchOnly={false}
      />
    </div>
  );
}

interface CollectionNodeProps {
  readonly name: string;
  readonly path: string;
  readonly node: JsonObjectSchema;
  readonly onInspectPath?: (path: string) => void;
  readonly onFormEdit?: () => void;
}

function CollectionNode({ name, path, node, onInspectPath, onFormEdit }: CollectionNodeProps) {
  const engineCtx = useWtEngineContext();
  const itemSchema = node.items;
  if (!itemSchema || !itemSchema.properties) return null;

  const requiredSet = new Set(itemSchema.required ?? []);
  const itemEntries = Object.entries(itemSchema.properties);
  const label = getNodeLabel(name, node);

  return (
    <WtCollection path={path}>
      {({ rows: _numericRows, resolveFieldPath, append, removeByKey }) => {
        let rows: readonly { readonly key: string; readonly index: number }[] = _numericRows;
        if (engineCtx?.engine.isCompiled()) {
          try {
            rows = engineCtx.engine.getPresentationRows(path);
          } catch (error) {
            if (error instanceof WtProtocolError) {
              return null;
            }
            throw error;
          }
        }
        return (
          <div className="space-y-2 rounded border border-line bg-inset p-3">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h2 className="text-xs font-semibold text-foreground">{label}</h2>
                <p className="text-xs font-mono text-muted">
                  {path} · {rows.length} {rows.length === 1 ? 'row' : 'rows'}
                </p>
              </div>
              <button
                type="button"
                data-testid={`add-row-${path}`}
                onClick={() => {
                  append(buildDefaultRow(itemSchema));
                  onFormEdit?.();
                }}
                className="rounded border border-line bg-surface px-2.5 py-1 text-xs font-medium text-foreground hover:bg-surface-hover transition-colors"
              >
                Add row
              </button>
            </div>

            {rows.length === 0 ? (
              <p className="rounded border border-dashed border-line bg-surface px-3 py-4 text-center text-xs text-muted">
                No items. Click Add row to insert one.
              </p>
            ) : (
              <div className="space-y-3">
                {rows.map((row, position) => {
                  const canMoveUp = position > 0;
                  const canMoveDown = position < rows.length - 1;
                  return (
                    <div
                      key={row.key}
                      data-testid={`row-${path}-${row.key}`}
                      className="rounded border border-line bg-surface p-4 space-y-3"
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-line pb-2">
                        <span className="text-xs font-mono text-muted">
                          #{position + 1} · key:{row.key} · idx:{row.index}
                        </span>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={!canMoveUp}
                            aria-label={`Move row ${position + 1} up`}
                            onClick={() => {
                              if (!canMoveUp) return;
                              engineCtx?.engine.moveItemByKey(path, row.key, position - 1);
                              onFormEdit?.();
                            }}
                            className="cursor-pointer rounded border border-line bg-surface px-2 py-0.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Up
                          </button>
                          <button
                            type="button"
                            disabled={!canMoveDown}
                            aria-label={`Move row ${position + 1} down`}
                            onClick={() => {
                              if (!canMoveDown) return;
                              engineCtx?.engine.moveItemByKey(path, row.key, position + 1);
                              onFormEdit?.();
                            }}
                            className="cursor-pointer rounded border border-line bg-surface px-2 py-0.5 text-xs font-medium text-foreground hover:border-line-hover hover:bg-surface-hover disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            Down
                          </button>
                          <button
                            type="button"
                            aria-label={`Remove row ${position + 1}`}
                            onClick={() => {
                              removeByKey(row.key);
                              onFormEdit?.();
                            }}
                            className="cursor-pointer rounded border border-danger bg-surface px-2 py-0.5 text-xs font-medium text-danger hover:bg-danger-soft"
                          >
                            Remove
                          </button>
                        </div>
                      </div>
                      <div className="grid grid-cols-1 items-start gap-4 sm:grid-cols-2">
                        {itemEntries.map(([fieldKey, fieldSchema]) => {
                          const resolved = resolveFieldPath(row.key, fieldKey);
                          if (!resolved) return null;
                          return (
                            <ScalarNode
                              key={fieldKey}
                              name={fieldKey}
                              path={resolved}
                              node={fieldSchema}
                              required={requiredSet.has(fieldKey)}
                              {...(onInspectPath ? { onInspectPath } : {})}
                            />
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        );
      }}
    </WtCollection>
  );
}

/** Thin recursive presentation adapter from compiled JSON Schema to WtField / WtCollection. */
export function PlaygroundFormRenderer({
  schema,
  prefix = '',
  onInspectPath,
  onFormEdit,
}: PlaygroundFormRendererProps) {
  const properties = schema.properties;
  if (!properties) {
    return <p className="text-xs text-muted">No properties declared in the compiled JSON Schema.</p>;
  }
  const requiredSet = new Set(schema.required ?? []);

  return (
    <div className="space-y-3" onChange={() => onFormEdit?.()}>
      {Object.entries(properties).map(([key, child]) => {
        const path = prefix ? `${prefix}.${key}` : key;
        const primary = getPrimaryType(child.type);

        if (primary === 'object' && child.properties) {
          return (
            <fieldset key={path} className="rounded border border-line bg-inset p-3 space-y-2">
              <legend className="px-1.5 text-xs font-semibold text-foreground">
                {getNodeLabel(key, child)}
                <span className="ml-2 font-mono text-xs font-normal text-muted">{path}</span>
              </legend>
              <PlaygroundFormRenderer
                schema={child}
                prefix={path}
                {...(onInspectPath ? { onInspectPath } : {})}
                {...(onFormEdit ? { onFormEdit } : {})}
              />
            </fieldset>
          );
        }

        if (primary === 'array' && child.items && getPrimaryType(child.items.type) === 'object') {
          return (
            <CollectionNode
              key={path}
              name={key}
              path={path}
              node={child}
              {...(onInspectPath ? { onInspectPath } : {})}
              {...(onFormEdit ? { onFormEdit } : {})}
            />
          );
        }

        return (
          <ScalarNode
            key={path}
            name={key}
            path={path}
            node={child}
            required={requiredSet.has(key)}
            {...(onInspectPath ? { onInspectPath } : {})}
          />
        );
      })}
    </div>
  );
}
