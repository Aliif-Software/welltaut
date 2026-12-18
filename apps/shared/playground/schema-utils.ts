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

/** Collect all top-level object section paths for scoped validation dropdowns. */
export function collectObjectScopes(schema: JsonObjectSchema): string[] {
  const scopes: string[] = [];
  const props = schema.properties;
  if (!props) return scopes;
  for (const [key, child] of Object.entries(props)) {
    const primary = getPrimaryType(child.type);
    if (primary === 'object' && child.properties) {
      scopes.push(key);
    } else if (
      primary === 'array' &&
      child.items &&
      getPrimaryType(child.items.type) === 'object'
    ) {
      scopes.push(key);
    }
  }
  return scopes;
}

/** Collect known scalar/computed paths from a compiled JSON schema for inspection. */
export function collectSchemaFieldPaths(schema: JsonObjectSchema, prefix = ''): string[] {
  const paths: string[] = [];
  const props = schema.properties;
  if (!props) return paths;
  for (const [key, child] of Object.entries(props)) {
    const path = prefix ? `${prefix}.${key}` : key;
    const primary = getPrimaryType(child.type);
    if (primary === 'object' && child.properties) {
      paths.push(...collectSchemaFieldPaths(child, path));
    } else if (
      primary === 'array' &&
      child.items &&
      getPrimaryType(child.items.type) === 'object'
    ) {
      paths.push(path);
    } else {
      paths.push(path);
    }
  }
  return paths;
}

function authoringFieldToNode(key: string, field: AuthoringField): JsonObjectSchema {
  if (
    field.type === 'collection' &&
    field.collection?.itemSchema &&
    typeof field.collection.itemSchema !== 'string'
  ) {
    const itemProps: Record<string, JsonObjectSchema> = {};
    for (const [childKey, childField] of Object.entries(field.collection.itemSchema.fields)) {
      itemProps[childKey] = authoringFieldToNode(childKey, childField);
    }
    return {
      type: 'array',
      ...(field.ui?.label ? { title: field.ui.label } : {}),
      items: {
        type: 'object',
        properties: itemProps,
      },
      'x-welltaut': {
        ...(field.ui
          ? {
              ui: {
                ...(field.ui.label ? { label: field.ui.label } : {}),
                ...(field.ui.hint ? { hint: field.ui.hint } : {}),
                ...(field.ui.placeholder ? { placeholder: field.ui.placeholder } : {}),
              },
            }
          : {}),
      },
    };
  }

  if (field.type === 'group' && field.fields) {
    const groupProps: Record<string, JsonObjectSchema> = {};
    for (const [childKey, childField] of Object.entries(field.fields)) {
      groupProps[childKey] = authoringFieldToNode(childKey, childField);
    }
    return {
      type: 'object',
      ...(field.ui?.label ? { title: field.ui.label } : {}),
      properties: groupProps,
    };
  }

  const isDecimal = field.precision === PrecisionMode.Decimal;
  const primaryType =
    field.type === 'checkbox'
      ? 'boolean'
      : field.type === 'number' && !isDecimal
        ? 'number'
        : 'string';

  const enumValues =
    field.ui?.options && field.ui.options.length > 0
      ? field.ui.options.map((opt) => opt.value)
      : undefined;

  return {
    type: primaryType,
    ...(field.type === 'computed' ? { readOnly: true } : {}),
    ...(enumValues ? { enum: enumValues } : {}),
    'x-welltaut': {
      ...(field.rule ? { rule: field.rule } : {}),
      ...(isDecimal ? { precision: { mode: PrecisionMode.Decimal } } : {}),
      ...(field.visibility ? { visibility: field.visibility } : {}),
      ui: {
        label: field.ui?.label ?? key,
        ...(field.ui?.hint ? { hint: field.ui.hint } : {}),
        ...(field.ui?.placeholder ? { placeholder: field.ui.placeholder } : {}),
      },
    },
  };
}

function flatFieldToNode(key: string, field: WtField): JsonObjectSchema {
  if (field.collection?.itemSchema) {
    const itemProps: Record<string, JsonObjectSchema> = {};
    for (const [childKey, childField] of Object.entries(field.collection.itemSchema)) {
      itemProps[childKey] = flatFieldToNode(childKey, childField);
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

  const isDecimal = field.precision === PrecisionMode.Decimal;
  const primaryType =
    typeof field.value === 'boolean'
      ? 'boolean'
      : typeof field.value === 'number' && !isDecimal
        ? 'number'
        : 'string';

  return {
    type: primaryType,
    ...(field.rule ? { readOnly: true } : {}),
    'x-welltaut': {
      ...(field.rule ? { rule: field.rule } : {}),
      ...(isDecimal ? { precision: { mode: PrecisionMode.Decimal } } : {}),
      ...(field.visibility ? { visibility: field.visibility } : {}),
      ui: { label: key },
    },
  };
}

/**
 * Converts a native WellTaut AuthoringSchema or flat WtSchema into the shared
 * JsonObjectSchema view model so both React and Angular form renderers stay unified.
 */
export function nativeSchemaToViewModel(schema: WtSchema | AuthoringSchema): JsonObjectSchema {
  const properties: Record<string, JsonObjectSchema> = {};
  if (isAuthoringSchema(schema)) {
    for (const [key, field] of Object.entries(schema.fields)) {
      properties[key] = authoringFieldToNode(key, field);
    }
  } else {
    for (const [key, field] of Object.entries(schema)) {
      if (field.group) continue;
      properties[key] = flatFieldToNode(key, field);
    }
  }
  return {
    type: 'object',
    properties,
  };
}

