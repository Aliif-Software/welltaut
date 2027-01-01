import { EngineLimit, ErrorCode } from '../constants';
import { WtProtocolError } from '../core/errors';
import { isPlainRecord } from '../core/field-guards';
import type {
  WtField,
  WtSchema,
  EngineValue,
  FieldValidationRule,
  FieldVisibilityRule,
  PrecisionMode,
} from '../core/model';
import { isValidDeclarationPath, parseTemplatePath } from '../core/path';
import { setOwnProperty } from '../core/transaction-values';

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

const MAX_AUTHORING_NODES = 65_536;
const LARGE_SPARSE_ARRAY_THRESHOLD = 1024;

export class SchemaTransform {
  constructor(private readonly options: SchemaTransformOptions = {}) {}

  transform(authoring: AuthoringSchema): SchemaTransformResult {
    if (!isPlainRecord(authoring)) {
      throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, 'Authoring schema must be an object.');
    }
    if (typeof authoring.version !== 'string' || authoring.version.trim() === '') {
      throw new WtProtocolError(ErrorCode.InvalidSchemaVersion, 'Schema version is required');
    }
    if (!isPlainRecord(authoring.fields)) {
      throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, 'Authoring schema "fields" must be an object.');
    }

    const toCanonical = new Map<string, string>();
    const toAuthoring = new Map<string, string>();
    const coreFields: WtSchema = {};
    const visitedCoreSchemas = new Set<object>([authoring]);
    const visitedUiSchemas = new Set<object>([authoring]);
    const coreBudget = { count: 0 };
    const uiBudget = { count: 0 };

    this.transformFields(authoring.fields, '', coreFields, toCanonical, toAuthoring, visitedCoreSchemas, coreBudget);
    const resolvedUiSchema = this.resolveUiSchema(authoring, '', visitedUiSchemas, uiBudget);

    return {
      schemaVersion: authoring.version,
      coreSchema: coreFields,
      uiSchema: resolvedUiSchema,
      pathMaps: { toCanonical, toAuthoring },
    };
  }

  private chargeNode(budget: { count: number }, path: string): void {
    budget.count += 1;
    if (budget.count > MAX_AUTHORING_NODES) {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidMetadata,
        `Authoring schema expansion exceeded maximum size (${MAX_AUTHORING_NODES}) at "${path}".`,
      );
    }
  }

  private resolveItemSchema(itemSchema: AuthoringSchema | string, path: string): AuthoringSchema {
    if (typeof itemSchema !== 'string') {
      if (!isPlainRecord(itemSchema) || !isPlainRecord(itemSchema.fields)) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Collection itemSchema at "${path}" must be an object with a "fields" object.`,
        );
      }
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
    if (!isPlainRecord(resolved) || !isPlainRecord(resolved.fields)) {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidMetadata,
        `Registered collection itemSchema "${itemSchema}" at "${path}" must have a "fields" object.`,
      );
    }
    return resolved;
  }

  private resolveUiSchema(
    schema: AuthoringSchema,
    parentPath: string = '',
    visited: Set<object> = new Set([schema]),
    budget: { count: number } = { count: 0 },
  ): AuthoringSchema {
    const resolvedFields: Record<string, AuthoringField> = {};

    for (const [key, field] of Object.entries(schema.fields)) {
      const currentPath = parentPath ? `${parentPath}.${key}` : key;
      assertSafeAuthoringKey(key, currentPath);
      this.chargeNode(budget, currentPath);
      setOwnProperty(resolvedFields, key, this.resolveUiField(field, currentPath, visited, budget));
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

  private resolveUiField(
    field: AuthoringField,
    path: string,
    visited: Set<object>,
    budget: { count: number },
  ): AuthoringField {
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
          itemSchema: this.resolveUiSchema(target, path, visited, budget),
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
          this.chargeNode(budget, nestedPath);
          setOwnProperty(nested, nestedKey, this.resolveUiField(nestedField, nestedPath, visited, budget));
        }
        clone.fields = nested;
      } finally {
        visited.delete(field.fields);
      }
    }
    return clone;
  }

  private toCoreField(field: AuthoringField, path: string, visited: Set<object>, budget: { count: number }): WtField {
    const coreField: WtField = {};
    if (field.value !== undefined) {
      coreField.value = clonePlainData(field.value);
    }
    if (field.rule !== undefined) coreField.rule = field.rule;
    if (field.precision !== undefined) coreField.precision = field.precision;
    if (field.type === 'number') coreField.numericInput = true;
    const validations = field.validations;
    if (validations !== undefined) {
      if (!Array.isArray(validations)) {
        throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, `Field validations at "${path}" must be an array.`);
      }
      coreField.validations = [];
      for (let i = 0; i < validations.length; i++) {
        const entry = Object.hasOwn(validations, i) ? validations[i] : undefined;
        if (!isPlainRecord(entry)) {
          throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, `Invalid validation at "${path}" (index ${i}).`);
        }
        coreField.validations.push({ ...entry });
      }
    }
    if (field.visibility !== undefined) {
      if (!isPlainRecord(field.visibility)) {
        throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, `Field visibility at "${path}" must be an object.`);
      }
      coreField.visibility = { ...field.visibility };
    }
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
          itemSchema: this.transformToCoreFields(itemSchema.fields, visited, budget),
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
    budget: { count: number },
  ): void {
    if (visited.size > EngineLimit.MaxSchemaDepth) {
      throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, 'Authoring schema exceeds maximum nesting depth.');
    }
    for (const [key, field] of Object.entries(fields)) {
      const currentPath = parentPath ? `${parentPath}.${key}` : key;
      assertSafeAuthoringKey(key, currentPath);
      this.chargeNode(budget, currentPath);

      if (key.trim() === '') {
        throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, 'Authoring field keys cannot be empty');
      }
      if (key.includes('.') || isValidDeclarationPath(key, true) === false) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Invalid field key "${key}" at path "${currentPath}". ` + 'Keys cannot contain ".", "[", or "]"',
        );
      }

      if (!isPlainRecord(field)) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Authoring field at "${currentPath}" must be an object.`,
        );
      }
      if (field.collection !== undefined && !isPlainRecord(field.collection)) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Collection metadata at "${currentPath}" must be an object.`,
        );
      }
      if (field.fields !== undefined && !isPlainRecord(field.fields)) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Nested "fields" at "${currentPath}" must be an object.`,
        );
      }
      if (field.collection && field.fields) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidMetadata,
          `Field "${currentPath}" cannot define both "collection" and "fields".`,
        );
      }
      if (field.collection) {
        const coreField = this.toCoreField(field, currentPath, visited, budget);
        setOwnProperty(coreFields, currentPath, coreField);
        toCanonical.set(currentPath, currentPath);
        toAuthoring.set(currentPath, currentPath);
      } else if (field.fields) {
        if (
          field.value !== undefined ||
          field.rule !== undefined ||
          field.validations !== undefined ||
          field.precision !== undefined
        ) {
          throw new WtProtocolError(
            ErrorCode.CompileInvalidMetadata,
            `Group "${currentPath}" cannot define value, rule, validations or precision.`,
          );
        }
        if (visited.has(field.fields)) {
          throw new WtProtocolError(
            ErrorCode.CompileInvalidMetadata,
            `Circular nested field object detected at "${currentPath}".`,
          );
        }
        if (field.visibility !== undefined) {
          if (!isPlainRecord(field.visibility)) {
            throw new WtProtocolError(
              ErrorCode.CompileInvalidMetadata,
              `Field visibility at "${currentPath}" must be an object.`,
            );
          }
          const groupField: WtField = {
            group: true,
            visibility: { ...field.visibility },
          };
          setOwnProperty(coreFields, currentPath, groupField);
          toCanonical.set(currentPath, currentPath);
          toAuthoring.set(currentPath, currentPath);
        }
        visited.add(field.fields);
        try {
          this.transformFields(field.fields, currentPath, coreFields, toCanonical, toAuthoring, visited, budget);
        } finally {
          visited.delete(field.fields);
        }
      } else {
        const coreField = this.toCoreField(field, currentPath, visited, budget);
        setOwnProperty(coreFields, currentPath, coreField);
        toCanonical.set(currentPath, currentPath);
        toAuthoring.set(currentPath, currentPath);
      }
    }
  }

  private transformToCoreFields(
    fields: Record<string, AuthoringField>,
    visited: Set<object>,
    budget: { count: number },
  ): Record<string, WtField> {
    const coreFields: Record<string, WtField> = {};
    this.transformFields(fields, '', coreFields, new Map(), new Map(), visited, budget);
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

function clonePlainData<T>(value: T): T {
  type Container = unknown[] | Record<string, unknown>;
  const seen = new WeakMap<object, Container>();
  const stack: { source: Container; target: Container; keys?: string[]; index: number }[] = [];

  // Register each copy before visiting its children to preserve sharing and cycles.
  function copy(source: unknown): unknown {
    if (typeof source !== 'object' || source === null) return source;
    const cached = seen.get(source);
    if (cached) return cached;
    let target: Container;
    if (Array.isArray(source)) {
      target = [];
      target.length = source.length;
      stack.push({ source, target, index: 0 });
    } else {
      if (!isPlainRecord(source)) return source;
      target = Object.getPrototypeOf(source) === null ? (Object.create(null) as Record<string, unknown>) : {};
      stack.push({ source, target, keys: Object.keys(source), index: 0 });
    }
    seen.set(source, target);
    return target;
  }

  const root = copy(value);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const { source, target } = frame;
    const i = frame.index++;
    if (Array.isArray(source)) {
      if (i >= source.length) stack.pop();
      else if (Object.hasOwn(source, i)) (target as unknown[])[i] = copy(source[i]);
      else if (source.length > LARGE_SPARSE_ARRAY_THRESHOLD) {
        throw new WtProtocolError(ErrorCode.CompileInvalidMetadata, 'Sparse arrays are not supported.');
      }
      continue;
    }
    const key = frame.keys?.[i];
    if (key === undefined) stack.pop();
    else
      Object.defineProperty(target, key, {
        value: copy(source[key]),
        enumerable: true,
        configurable: true,
        writable: true,
      });
  }
  return root as T;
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
    if (segment.kind !== 'field') {
      if (!current?.collection) return undefined;
      const itemSchema: AuthoringSchema | string | undefined = current.collection.itemSchema;
      fields = itemSchema && typeof itemSchema === 'object' ? itemSchema.fields : undefined;
      current = undefined;
      continue;
    }
    if (current?.collection) return undefined;
    const part = segment.name;
    current = fields && Object.hasOwn(fields, part) ? fields[part] : undefined;
    if (!current) return undefined;
    fields = current.collection ? undefined : current.fields;
  }
  return current;
}
