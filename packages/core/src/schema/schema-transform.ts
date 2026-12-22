import { ErrorCode } from '../constants';
import { WtProtocolError } from '../core/errors';
import type {
  WtField,
  WtSchema,
  EngineValue,
  FieldValidationRule,
  FieldVisibilityRule,
  PrecisionMode,
} from '../core/model';
import { isValidDeclarationPath, parseTemplatePath } from '../core/path';

/** Authoring schema with version and rich UI/structural metadata. */
export interface AuthoringSchema {
  version: string;
  fields: Record<string, AuthoringField>;
  metadata?: Record<string, unknown>;
}

/** Optional text resolver for localized labels, hints, validation messages, and option labels across UI adapters. */
export interface WtTextResolver {
  /** Normalize localized numeric edit text to ASCII without converting it to a number. */
  readonly numericInput?: (raw: string, path: string, field: AuthoringField) => string;
  label?(path: string, field: AuthoringField): string | undefined;
  hint?(path: string, field: AuthoringField): string | undefined;
  error?(messageOrCode: string, path: string, field: AuthoringField): string | undefined;
  option?(value: string | number | boolean, fallbackLabel: string, path: string): string | undefined;
}

export interface AuthoringField {
  type: string;
  value?: EngineValue;
  rule?: string;
  validations?: FieldValidationRule[];
  precision?: PrecisionMode;
  ui?: UiMetadata;
  collection?: CollectionMetadata;
  visibility?: VisibilityRule;
  /** Nested object fields (flattened into dotted paths in core schema). */
  fields?: Record<string, AuthoringField>;
}

export interface UiMetadata {
  integer?: boolean;
  label?: string;
  placeholder?: string;
  hint?: string;
  layout?: {
    row?: number;
    col?: number;
    span?: number;
  };
  component?: string;
  props?: Record<string, unknown>;
  /** Options for select / radio fields */
  options?: Array<{ label: string; value: string | number | boolean }>;
}

export interface CollectionMetadata {
  /** Inline item schema, or a string key resolved via SchemaTransformOptions.schemaRegistry. */
  itemSchema: AuthoringSchema | string;
}

export type VisibilityRule = FieldVisibilityRule;

export interface SchemaTransformResult {
  schemaVersion: string;
  coreSchema: WtSchema;
  uiSchema: AuthoringSchema;
  pathMaps: {
    toCanonical: Map<string, string>;
    toAuthoring: Map<string, string>;
  };
}

export interface SchemaTransformOptions {
  /** Named collection item schemas for `collection.itemSchema: "Name"` references. */
  schemaRegistry?: Record<string, AuthoringSchema>;
}

const PATH_SEPARATOR = '.';
const FORBIDDEN_PROTO_KEY = '__proto__';

function defineOwnField<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === FORBIDDEN_PROTO_KEY) {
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

function assertSafeAuthoringKey(key: string, currentPath: string): void {
  if (key === FORBIDDEN_PROTO_KEY) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `Forbidden prototype field key "${key}" at path "${currentPath}".`,
    );
  }
}

/** Type guard detecting whether a schema object is a versioned AuthoringSchema vs flat WtSchema. */
export function isAuthoringSchema(schema: WtSchema | AuthoringSchema): schema is AuthoringSchema {
  return (
    typeof schema === 'object' &&
    schema !== null &&
    !Array.isArray(schema) &&
    typeof (schema as AuthoringSchema).version === 'string' &&
    typeof (schema as AuthoringSchema).fields === 'object' &&
    (schema as AuthoringSchema).fields !== null &&
    !Array.isArray((schema as AuthoringSchema).fields) &&
    !('rule' in (schema as AuthoringSchema).fields && typeof (schema as AuthoringSchema).fields['rule'] === 'string')
  );
}

export class SchemaTransform {
  constructor(private readonly options: SchemaTransformOptions = {}) {}

  transform(authoring: AuthoringSchema): SchemaTransformResult {
    if (!authoring.version || authoring.version.trim() === '') {
      throw new WtProtocolError(ErrorCode.InvalidSchemaVersion, 'Schema version is required');
    }

    const toCanonical = new Map<string, string>();
    const toAuthoring = new Map<string, string>();
    const coreFields: WtSchema = {};
    const visitedCoreSchemas = new Set<object>([authoring]);
    const visitedUiSchemas = new Set<object>([authoring]);

    this.transformFields(authoring.fields, '', coreFields, toCanonical, toAuthoring, visitedCoreSchemas);
    const resolvedUiSchema = this.resolveUiSchema(authoring, '', visitedUiSchemas);

    return {
      schemaVersion: authoring.version,
      coreSchema: coreFields,
      uiSchema: resolvedUiSchema,
      pathMaps: { toCanonical, toAuthoring },
    };
  }

  private resolveItemSchema(itemSchema: AuthoringSchema | string, path: string): AuthoringSchema {
    if (typeof itemSchema !== 'string') {
      return itemSchema;
    }
    const registry = this.options.schemaRegistry;
    const resolved = registry && Object.hasOwn(registry, itemSchema) ? registry[itemSchema] : undefined;
    if (!resolved) {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidMetadata,
        `Unknown collection schema reference "${itemSchema}" at "${path}". ` +
          'Register it via SchemaTransformOptions.schemaRegistry.',
      );
    }
    return resolved;
  }

  private resolveUiSchema(
    schema: AuthoringSchema,
    parentPath: string = '',
    visited: Set<object> = new Set([schema]),
  ): AuthoringSchema {
    const resolvedFields: Record<string, AuthoringField> = {};

    for (const [key, field] of Object.entries(schema.fields)) {
      const currentPath = parentPath ? `${parentPath}.${key}` : key;
      assertSafeAuthoringKey(key, currentPath);
      defineOwnField(resolvedFields, key, this.resolveUiField(field, currentPath, visited));
    }

    const clone: AuthoringSchema = {
      ...schema,
      fields: resolvedFields,
    };
    for (const [key, value] of Object.entries(schema)) {
      if (key === 'fields') continue;
      Object.defineProperty(clone, key, {
        value: clonePlainData(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return clone;
  }

  private resolveUiField(field: AuthoringField, path: string, visited: Set<object>): AuthoringField {
    const clone: AuthoringField = { type: field.type };
    for (const [key, value] of Object.entries(field)) {
      if (key === 'type' || key === 'collection' || key === 'fields') continue;
      Object.defineProperty(clone, key, {
        value: clonePlainData(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    if (field.collection !== undefined) {
      const target = this.resolveItemSchema(field.collection.itemSchema, path);
      if (visited.has(target)) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Circular collection schema reference detected at "${path}".`,
        );
      }
      visited.add(target);
      try {
        clone.collection = {
          ...field.collection,
          itemSchema: this.resolveUiSchema(target, path, visited),
        };
      } finally {
        visited.delete(target);
      }
    }
    if (field.fields !== undefined) {
      if (visited.has(field.fields)) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Circular nested field object detected at "${path}".`,
        );
      }
      visited.add(field.fields);
      try {
        const nested: Record<string, AuthoringField> = {};
        for (const [nestedKey, nestedField] of Object.entries(field.fields)) {
          const nestedPath = `${path}.${nestedKey}`;
          assertSafeAuthoringKey(nestedKey, nestedPath);
          defineOwnField(nested, nestedKey, this.resolveUiField(nestedField, nestedPath, visited));
        }
        clone.fields = nested;
      } finally {
        visited.delete(field.fields);
      }
    }
    return clone;
  }

  private toCoreField(field: AuthoringField, path: string, visited: Set<object>): WtField {
    const coreField: WtField = {};
    if (field.value !== undefined) {
      coreField.value = clonePlainData(field.value);
    }
    if (field.rule !== undefined) coreField.rule = field.rule;
    if (field.precision !== undefined) coreField.precision = field.precision;
    if (field.type === 'number') coreField.numericInput = true;
    if (field.validations !== undefined) {
      coreField.validations = field.validations.map((entry) => ({ ...entry }));
    }
    if (field.visibility !== undefined) coreField.visibility = { ...field.visibility };
    if (field.collection) {
      const itemSchema = this.resolveItemSchema(field.collection.itemSchema, path);
      if (visited.has(itemSchema)) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Circular collection schema reference detected at "${path}".`,
        );
      }
      visited.add(itemSchema);
      try {
        coreField.collection = {
          itemSchema: this.transformToCoreFields(itemSchema.fields, visited),
        };
      } finally {
        visited.delete(itemSchema);
      }
    }
    return coreField;
  }

  private transformFields(
    fields: Record<string, AuthoringField>,
    parentPath: string,
    coreFields: WtSchema,
    toCanonical: Map<string, string>,
    toAuthoring: Map<string, string>,
    visited: Set<object>,
  ): void {
    for (const [key, field] of Object.entries(fields)) {
      const currentPath = parentPath ? `${parentPath}.${key}` : key;
      assertSafeAuthoringKey(key, currentPath);

      if (key.trim() === '') {
        throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, 'Authoring field keys cannot be empty');
      }
      if (key.includes('.') || isValidDeclarationPath(key, true) === false) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Invalid field key "${key}" at path "${currentPath}". ` + 'Keys cannot contain ".", "[", or "]"',
        );
      }

      if (field.collection) {
        const coreField = this.toCoreField(field, currentPath, visited);
        defineOwnField(coreFields, currentPath, coreField);
        toCanonical.set(currentPath, currentPath);
        toAuthoring.set(currentPath, currentPath);
      } else if (field.fields) {
        if (visited.has(field.fields)) {
          throw new WtProtocolError(
            ErrorCode.CompileInvalidMetadata,
            `Circular nested field object detected at "${currentPath}".`,
          );
        }
        if (field.visibility !== undefined) {
          const groupField: WtField = {
            group: true,
            visibility: { ...field.visibility },
          };
          defineOwnField(coreFields, currentPath, groupField);
          toCanonical.set(currentPath, currentPath);
          toAuthoring.set(currentPath, currentPath);
        }
        visited.add(field.fields);
        try {
          this.transformFields(field.fields, currentPath, coreFields, toCanonical, toAuthoring, visited);
        } finally {
          visited.delete(field.fields);
        }
      } else {
        const coreField = this.toCoreField(field, currentPath, visited);
        defineOwnField(coreFields, currentPath, coreField);
        toCanonical.set(currentPath, currentPath);
        toAuthoring.set(currentPath, currentPath);
      }
    }
  }

  private transformToCoreFields(fields: Record<string, AuthoringField>, visited: Set<object>): Record<string, WtField> {
    const coreFields: Record<string, WtField> = {};
    this.transformFields(fields, '', coreFields, new Map(), new Map(), visited);
    return coreFields;
  }

  canonicalize(path: string): string {
    const parts = path.split(PATH_SEPARATOR);
    const canonicalParts: string[] = [];

    for (const part of parts) {
      const previous = canonicalParts.at(-1);
      if (previous !== undefined && /^\d+$/.test(part)) {
        canonicalParts[canonicalParts.length - 1] = `${previous}[${part}]`;
      } else {
        canonicalParts.push(part);
      }
    }

    const canonical = canonicalParts.join(PATH_SEPARATOR);
    assertCanonicalPath(canonical);
    return canonical;
  }

  validatePath(path: string): boolean {
    const parts = parseTemplatePath(path);
    return parts !== undefined && parts.every((part) => part.kind !== 'field' || /^\w+$/.test(part.name));
  }
}

function assertCanonicalPath(path: string) {
  const parsed = parseTemplatePath(path);
  if (parsed === undefined) {
    throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, `Invalid canonical path "${path}"`);
  }
  return parsed;
}

export function createCanonicalPath(parts: Array<string | number>): string {
  let path = '';
  for (const part of parts) {
    if (typeof part === 'number' || part === '*') path += `[${part}]`;
    else {
      if (part.includes('.') || isValidDeclarationPath(part, true) === false) {
        throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, `Invalid field name "${part}"`);
      }
      path += (path === '' ? '' : '.') + part;
    }
  }
  assertCanonicalPath(path);
  return path;
}

export function parseCanonicalPath(path: string): Array<string | number> {
  return assertCanonicalPath(path).map((part) =>
    part.kind === 'field' ? part.name : part.kind === 'index' ? part.index : '*',
  );
}

function isPlainRecord(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

function clonePlainData<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  const makeContainer = (source: object): unknown[] | Record<string, unknown> | undefined => {
    if (Array.isArray(source)) {
      const arr: unknown[] = [];
      arr.length = source.length;
      return arr;
    }
    if (!isPlainRecord(source)) return undefined;
    return Object.getPrototypeOf(source) === null ? (Object.create(null) as Record<string, unknown>) : {};
  };
  const rootTarget = makeContainer(value);
  if (rootTarget === undefined) return value;
  const seen = new WeakMap<object, unknown[] | Record<string, unknown>>([[value, rootTarget]]);
  const stack: {
    readonly source: unknown[] | Record<string, unknown>;
    readonly target: unknown[] | Record<string, unknown>;
    readonly keys?: readonly string[];
    index: number;
  }[] = [
    {
      source: value as unknown[] | Record<string, unknown>,
      target: rootTarget,
      ...(Array.isArray(value) ? {} : { keys: Object.keys(value) }),
      index: 0,
    },
  ];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (Array.isArray(frame.source)) {
      if (frame.index >= frame.source.length) {
        stack.pop();
        continue;
      }
      const i = frame.index++;
      if (!Object.hasOwn(frame.source, i)) continue;
      const item = frame.source[i];
      const target = frame.target as unknown[];
      if (typeof item !== 'object' || item === null) {
        target[i] = item;
        continue;
      }
      const cached = seen.get(item);
      if (cached) {
        target[i] = cached;
        continue;
      }
      const child = makeContainer(item);
      if (child === undefined) {
        target[i] = item;
        continue;
      }
      seen.set(item, child);
      target[i] = child;
      stack.push({
        source: item as unknown[] | Record<string, unknown>,
        target: child,
        ...(Array.isArray(item) ? {} : { keys: Object.keys(item) }),
        index: 0,
      });
      continue;
    }
    const keys = frame.keys ?? [];
    if (frame.index >= keys.length) {
      stack.pop();
      continue;
    }
    const key = keys[frame.index++];
    if (key === undefined) continue;
    const entry = frame.source[key];
    const target = frame.target as Record<string, unknown>;
    let cloned: unknown = entry;
    if (typeof entry === 'object' && entry !== null) {
      const cached = seen.get(entry);
      if (cached) {
        cloned = cached;
      } else {
        const child = makeContainer(entry);
        if (child !== undefined) {
          seen.set(entry, child);
          cloned = child;
          stack.push({
            source: entry as unknown[] | Record<string, unknown>,
            target: child,
            ...(Array.isArray(entry) ? {} : { keys: Object.keys(entry) }),
            index: 0,
          });
        }
      }
    }
    Object.defineProperty(target, key, {
      value: cloned,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return rootTarget as T;
}

function freezePlainInPlace(value: unknown): void {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return;
  const stack: object[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || Object.isFrozen(current)) continue;
    if (Array.isArray(current)) {
      Object.freeze(current);
      for (const item of current) {
        if (typeof item === 'object' && item !== null && !Object.isFrozen(item)) stack.push(item);
      }
      continue;
    }
    if (!isPlainRecord(current)) continue;
    Object.freeze(current);
    for (const entry of Object.values(current)) {
      if (typeof entry === 'object' && entry !== null && !Object.isFrozen(entry)) stack.push(entry);
    }
  }
}

/**
 * Recursively freeze a cloned `WtSchema` or `AuthoringSchema` snapshot in place without performing a second deep clone.
 * Call only on already-cloned objects.
 */
export function freezeSchemaSnapshot<T extends WtSchema | AuthoringSchema>(schema: T): Readonly<T> {
  freezePlainInPlace(schema);
  return schema;
}

/**
 * Resolve authoring UI field metadata by canonical path, normalizing concrete collection indices and guarding every
 * property lookup with `Object.hasOwn()`.
 */
export function resolveAuthoringUiField(
  schema: Readonly<AuthoringSchema> | undefined,
  path: string,
): Readonly<AuthoringField> | undefined {
  if (!schema) return undefined;
  const parts = parseTemplatePath(path);
  if (parts === undefined) return undefined;
  let current: AuthoringField | undefined;
  let fields: Readonly<Record<string, AuthoringField>> | undefined = schema.fields;
  for (const segment of parts) {
    if (segment.kind !== 'field') continue;
    const part = segment.name;
    current = fields && Object.hasOwn(fields, part) ? fields[part] : undefined;
    if (!current) return undefined;
    const itemSchema: AuthoringSchema | string | undefined = current.collection?.itemSchema;
    fields = itemSchema && typeof itemSchema === 'object' ? itemSchema.fields : current.fields;
  }
  return current;
}
