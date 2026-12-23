import {
  isAuthoringSchema,
  PrecisionMode,
  type AuthoringField,
  type AuthoringSchema,
  type WtField,
  type WtSchema,
} from '@welltaut/core';

export interface JsonObjectSchema {
  readonly type?: string | readonly string[];
  readonly title?: string;
  readonly description?: string;
  readonly readOnly?: boolean;
  readonly enum?: readonly (string | number | boolean | null)[];
  readonly format?: string;
  readonly properties?: Readonly<Record<string, JsonObjectSchema>>;
  readonly items?: JsonObjectSchema;
  readonly required?: readonly string[];
  readonly 'x-welltaut'?: {
    readonly rule?: string;
    readonly precision?: { readonly mode?: string };
    readonly visibility?: { readonly rule?: string; readonly onHide?: string };
    readonly ui?: {
      readonly label?: string;
      readonly hint?: string;
      readonly placeholder?: string;
    };
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function getPrimaryType(type: string | readonly string[] | undefined): string {
  if (typeof type === 'string') return type;
  if (Array.isArray(type)) {
    const nonNull = type.find((entry) => entry !== 'null');
    return nonNull ?? 'string';
  }
  return 'string';
}

export function isComputedNode(node: JsonObjectSchema): boolean {
  return typeof node['x-welltaut']?.rule === 'string' && node['x-welltaut'].rule.trim().length > 0;
}

export function isDecimalNode(node: JsonObjectSchema): boolean {
  return node['x-welltaut']?.precision?.mode === PrecisionMode.Decimal;
}

export function getNodeLabel(key: string, node: JsonObjectSchema): string {
  return node['x-welltaut']?.ui?.label ?? node.title ?? key;
}

export function getNodeHint(node: JsonObjectSchema): string | undefined {
  return node['x-welltaut']?.ui?.hint ?? node.description;
}

export function getNodePlaceholder(node: JsonObjectSchema): string | undefined {
  return node['x-welltaut']?.ui?.placeholder;
}

export const MAX_VIEW_MODEL_NODES = 65_536;

function defineFieldProperty(target: Record<string, JsonObjectSchema>, key: string, value: JsonObjectSchema): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

export interface PlaygroundScope {
  readonly path: string;
  readonly kind: 'object' | 'collection';
}

/** Preserve the declaration kind when selecting a validation scope. */
export function collectObjectScopes(schema: JsonObjectSchema): PlaygroundScope[] {
  const scopes: PlaygroundScope[] = [];
  if (!isRecord(schema)) return scopes;
  const props = schema.properties;
  if (!isRecord(props)) return scopes;
  for (const [key, child] of Object.entries(props)) {
    if (!isRecord(child)) continue;
    const primary = getPrimaryType(child.type as string | readonly string[] | undefined);
    if (primary === 'object' && isRecord(child.properties)) {
      scopes.push({ path: key, kind: 'object' });
    } else if (
      primary === 'array' &&
      isRecord(child.items) &&
      getPrimaryType(child.items.type as string | readonly string[] | undefined) === 'object'
    ) {
      scopes.push({ path: key, kind: 'collection' });
    }
  }
  return scopes;
}

/** Collect known scalar/computed paths from a compiled JSON schema for inspection. */
export function collectSchemaFieldPaths(
  schema: JsonObjectSchema,
  prefix = '',
  visited: Set<object> = new Set(),
): string[] {
  const paths: string[] = [];
  if (!isRecord(schema) || visited.has(schema) || !isRecord(schema.properties)) return paths;
  const active = new Set(visited);
  const budget = { count: 0 };
  function frame(node: JsonObjectSchema, parent: string) {
    active.add(node);
    return { node, parent, entries: Object.entries<JsonObjectSchema>(node.properties ?? {}), index: 0 };
  }
  // Shared nodes can occur at several legitimate paths. Charge each occurrence
  // against one traversal budget, including groups without scalar descendants.
  const stack = [frame(schema, prefix)];
  while (stack.length) {
    const current = stack[stack.length - 1];
    if (!current) break;
    const entry = current.entries[current.index++];
    if (!entry) {
      active.delete(current.node);
      stack.pop();
      continue;
    }
    if (!chargeViewModelNode(budget)) break;
    const [key, child] = entry;
    if (!child || typeof child !== 'object' || Array.isArray(child) || active.has(child)) continue;
    const path = current.parent ? `${current.parent}.${key}` : key;
    if (getPrimaryType(child.type) === 'object' && isRecord(child.properties)) {
      stack.push(frame(child, path));
    } else paths.push(path);
  }
  return paths;
}

function chargeViewModelNode(budget: { count: number }): boolean {
  budget.count += 1;
  return budget.count <= MAX_VIEW_MODEL_NODES;
}

function toUiViewMeta(
  ui: unknown,
): { readonly label?: string; readonly hint?: string; readonly placeholder?: string } | undefined {
  if (!isRecord(ui)) return undefined;
  return {
    ...(typeof ui.label === 'string' ? { label: ui.label } : {}),
    ...(typeof ui.hint === 'string' ? { hint: ui.hint } : {}),
    ...(typeof ui.placeholder === 'string' ? { placeholder: ui.placeholder } : {}),
  };
}

function authoringFieldToNode(
  key: string,
  field: AuthoringField,
  visited: Set<object>,
  budget: { count: number },
): JsonObjectSchema {
  if (!isRecord(field) || visited.has(field) || !chargeViewModelNode(budget)) {
    return { type: 'string', 'x-welltaut': { ui: { label: key } } };
  }
  const typedField = field as AuthoringField;
  const uiMeta = toUiViewMeta(typedField.ui);
  visited.add(field);
  try {
    const collection = typedField.collection;
    const itemSchema = isRecord(collection) ? collection.itemSchema : undefined;
    if (isRecord(collection) && isRecord(itemSchema) && isRecord(itemSchema.fields)) {
      const itemProps: Record<string, JsonObjectSchema> = {};
      for (const [childKey, childField] of Object.entries(itemSchema.fields)) {
        defineFieldProperty(
          itemProps,
          childKey,
          authoringFieldToNode(childKey, childField as AuthoringField, visited, budget),
        );
      }
      return {
        type: 'array',
        ...(uiMeta?.label ? { title: uiMeta.label } : {}),
        items: {
          type: 'object',
          properties: itemProps,
        },
        'x-welltaut': {
          ...(isRecord(typedField.visibility) ? { visibility: typedField.visibility } : {}),
          ...(uiMeta ? { ui: uiMeta } : {}),
        },
      };
    }

    if (isRecord(typedField.fields)) {
      const groupProps: Record<string, JsonObjectSchema> = {};
      for (const [childKey, childField] of Object.entries(typedField.fields)) {
        defineFieldProperty(groupProps, childKey, authoringFieldToNode(childKey, childField, visited, budget));
      }
      return {
        type: 'object',
        ...(uiMeta?.label ? { title: uiMeta.label } : {}),
        properties: groupProps,
        ...(isRecord(typedField.visibility) || uiMeta
          ? {
              'x-welltaut': {
                ...(isRecord(typedField.visibility) ? { visibility: typedField.visibility } : {}),
                ...(uiMeta ? { ui: uiMeta } : {}),
              },
            }
          : {}),
      };
    }

    const rule = typeof typedField.rule === 'string' && typedField.rule.trim().length > 0 ? typedField.rule : undefined;
    const isDecimal = typedField.precision === PrecisionMode.Decimal;
    const primaryType =
      typedField.type === 'checkbox' ? 'boolean' : typedField.type === 'number' && !isDecimal ? 'number' : 'string';

    const rawOptions = isRecord(typedField.ui) && Array.isArray(typedField.ui.options) ? typedField.ui.options : [];
    const enumValues =
      rawOptions.length > 0
        ? rawOptions
            .filter(
              (opt): opt is { readonly value: string | number | boolean } =>
                isRecord(opt) &&
                Object.hasOwn(opt, 'value') &&
                (typeof opt.value === 'string' ||
                  typeof opt.value === 'boolean' ||
                  (typeof opt.value === 'number' && Number.isFinite(opt.value))),
            )
            .map((opt) => opt.value)
        : undefined;

    return {
      type: primaryType,
      ...(typedField.type === 'computed' ? { readOnly: true } : {}),
      ...(enumValues && enumValues.length > 0 ? { enum: enumValues } : {}),
      'x-welltaut': {
        ...(rule ? { rule } : {}),
        ...(isDecimal ? { precision: { mode: PrecisionMode.Decimal } } : {}),
        ...(isRecord(typedField.visibility) ? { visibility: typedField.visibility } : {}),
        ui: {
          label: isRecord(typedField.ui) && typeof typedField.ui.label === 'string' ? typedField.ui.label : key,
          ...(isRecord(typedField.ui) && typeof typedField.ui.hint === 'string' ? { hint: typedField.ui.hint } : {}),
          ...(isRecord(typedField.ui) && typeof typedField.ui.placeholder === 'string'
            ? { placeholder: typedField.ui.placeholder }
            : {}),
        },
      },
    };
  } finally {
    visited.delete(field);
  }
}

function flatFieldToNode(
  key: string,
  field: WtField,
  visited: Set<object>,
  budget: { count: number },
): JsonObjectSchema {
  if (!isRecord(field) || visited.has(field) || !chargeViewModelNode(budget)) {
    return { type: 'string', 'x-welltaut': { ui: { label: key } } };
  }
  const typedField = field as WtField;
  visited.add(field);
  try {
    const collection = typedField.collection;
    if (isRecord(collection) && isRecord(collection.itemSchema)) {
      const itemProps: Record<string, JsonObjectSchema> = {};
      for (const [childKey, childField] of Object.entries(collection.itemSchema)) {
        defineFieldProperty(itemProps, childKey, flatFieldToNode(childKey, childField as WtField, visited, budget));
      }
      return {
        type: 'array',
        title: key,
        items: {
          type: 'object',
          properties: itemProps,
        },
      };
    }

    const rule = typeof typedField.rule === 'string' && typedField.rule.trim().length > 0 ? typedField.rule : undefined;
    const isDecimal = typedField.precision === PrecisionMode.Decimal;
    const primaryType =
      typeof typedField.value === 'boolean'
        ? 'boolean'
        : typeof typedField.value === 'number' && !isDecimal
          ? 'number'
          : 'string';

    return {
      type: primaryType,
      ...(rule ? { readOnly: true } : {}),
      'x-welltaut': {
        ...(rule ? { rule } : {}),
        ...(isDecimal ? { precision: { mode: PrecisionMode.Decimal } } : {}),
        ...(isRecord(typedField.visibility) ? { visibility: typedField.visibility } : {}),
        ui: { label: key },
      },
    };
  } finally {
    visited.delete(field);
  }
}

/**
 * Converts a native WellTaut AuthoringSchema or flat WtSchema into the shared JsonObjectSchema view model so both React
 * and Angular form renderers stay unified.
 */
export function nativeSchemaToViewModel(schema: WtSchema | AuthoringSchema): JsonObjectSchema {
  const properties: Record<string, JsonObjectSchema> = {};
  const visited = new Set<object>([schema]);
  const budget = { count: 0 };
  if (isAuthoringSchema(schema)) {
    for (const [key, field] of Object.entries(schema.fields)) {
      defineFieldProperty(properties, key, authoringFieldToNode(key, field, visited, budget));
    }
  } else {
    for (const [key, field] of Object.entries(schema)) {
      if (!isRecord(field) || field.group) continue;
      defineFieldProperty(properties, key, flatFieldToNode(key, field, visited, budget));
    }
  }
  return {
    type: 'object',
    properties,
  };
}
