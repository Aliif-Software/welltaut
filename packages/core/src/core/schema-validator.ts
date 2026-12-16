import {
  CommandOrigin,
  CommandType,
  ErrorCode,
  EvalPhase,
  FieldMetadataKey,
  ResetMode,
  ResetScope,
} from '../constants';
import { extractDependencies } from '../graph/dependency-graph';
import type { Parser } from '../parser/parser';
import {
  INDEX_SEGMENT_SEPARATOR,
  ROW_FIELD_PATTERN,
  TEMPLATE_INDEX_PATTERN,
  itemPrefixForPath,
  normalizeWildcardPath,
  rowIndices,
} from './collection-template';
import { WtProtocolError } from './errors';
import {
  type ActionCommand,
  type WtField,
  type WtSchema,
  type EngineValue,
  type EvalError,
  HiddenValueBehavior,
  type IBlackboard,
  type PatchMetadataCommand,
  PrecisionMode,
  type ReadonlyBlackboard,
  type ValueNode,
} from './model';
import { cloneEvalError, cloneValue } from './transaction';
import type { CompiledField } from './visibility-runtime';

/** The nearest ancestor is $parent. Numbered aliases begin at $parent2. */
export const PARENT_DEPENDENCY = /^\$parent([2-9]|[1-9]\d+)?\.(.+)$/;

export function invalidParentAlias(dep: string): boolean {
  return /^\$parent(?:0\d*|1)\./.test(dep);
}

export function invalidRowIndexBinding(dep: string, path: string): boolean {
  const parent = PARENT_DEPENDENCY.exec(dep);
  if (dep !== '$index' && dep !== '$item.index' && parent?.[2] !== 'index') return false;
  const level = parent ? Number(parent[1] ?? 1) : 0;
  const depth = path.match(TEMPLATE_INDEX_PATTERN)?.length ?? 0;
  return depth <= level;
}

export function invalidRootParentBinding(dep: string, path: string): boolean {
  if (!PARENT_DEPENDENCY.test(dep)) return false;
  return (path.match(TEMPLATE_INDEX_PATTERN)?.length ?? 0) === 0;
}

function validateScopedBindings(
  path: string,
  field: PatchMetadataCommand['payload'],
  parser: Parser,
): void {
  const check = (expression: string | undefined) => {
    if (typeof expression !== 'string' || !expression.includes('$')) return;
    const parsed = parser.parse(expression);
    if (!parsed.ok) return;
    const dependencies = extractDependencies(parsed.node);
    const invalid = dependencies.find(invalidParentAlias);
    if (invalid) {
      throw new WtProtocolError(
        ErrorCode.CompileUndefinedIdentifier,
        `COMPILE_UNDEFINED_IDENTIFIER: Invalid parent alias "${invalid}" at "${path}". Use $parent, $parent2 or higher.`,
      );
    }
    const index = dependencies.find((dep) => invalidRowIndexBinding(dep, path));
    if (index) {
      throw new WtProtocolError(
        ErrorCode.CompileUndefinedIdentifier,
        `COMPILE_UNDEFINED_IDENTIFIER: Row index "${index}" is out of scope at "${path}".`,
      );
    }
    const rootParent = dependencies.find((dep) => invalidRootParentBinding(dep, path));
    if (rootParent) {
      throw new WtProtocolError(
        ErrorCode.CompileUndefinedIdentifier,
        `COMPILE_UNDEFINED_IDENTIFIER: Parent reference "${rootParent}" requires an enclosing collection row at "${path}".`,
      );
    }
  };
  check(field.rule);
  check(field.visibility?.rule);
  for (const validation of field.validations ?? []) check(validation.rule);
}

/** True when `dep` is a runtime-only scoped binding rather than a schema field path. */
export function isRuntimeScopedBinding(dep: string): boolean {
  return (
    dep === '$index' ||
    dep === '$item' ||
    dep.startsWith('$item.') ||
    (dep.startsWith('$parent') && PARENT_DEPENDENCY.exec(dep)?.[2] === 'index')
  );
}

/** An explicit sibling or root field named value takes precedence over the validation alias. */
export function bindsValidationValue(path: string, schema: Readonly<WtSchema>): boolean {
  const row = path.includes('[') ? ROW_FIELD_PATTERN.exec(path) : null;
  if (row) {
    const sibling = `${row[0]}value`;
    if (Object.hasOwn(schema, sibling)) return path === sibling;
  }
  return path === 'value' || !Object.hasOwn(schema, 'value');
}

/** Resolve a single raw AST dependency relative to an owning concrete path. */
export function canonicalizeSingleDependency(
  path: string,
  dep: string,
  indices: readonly RegExpMatchArray[],
  itemPrefix: string | undefined,
  schema?: Readonly<WtSchema>,
): string {
  const parentMatch = dep.match(PARENT_DEPENDENCY);
  if (parentMatch) {
    const level = parentMatch[1] ? Number(parentMatch[1]) : 1;
    const remainder = parentMatch[2] ?? '';
    const target = indices[indices.length - 1 - level];
    if (target && target.index !== undefined) {
      return `${path.slice(0, target.index + target[0].length)}.${remainder}`;
    }
    return remainder;
  }
  if (dep.startsWith('$')) return dep;
  if (!itemPrefix) return dep;
  if (dep.includes('[')) {
    const bracketIdx = dep.indexOf('[');
    const baseName = dep.slice(0, bracketIdx);
    const siblingPath = `${itemPrefix}.${dep}`;
    const siblingBase = `${itemPrefix}.${baseName}`;
    if (schema && (Object.hasOwn(schema, siblingPath) || Object.hasOwn(schema, siblingBase))) {
      return siblingPath;
    }
    return dep;
  }
  const siblingPath = `${itemPrefix}.${dep}`;
  if (schema && !Object.hasOwn(schema, siblingPath) && Object.hasOwn(schema, dep)) {
    return dep;
  }
  return siblingPath;
}

/** Canonicalize relative sibling dependencies for concrete collection item paths (`col[0].field`). */
export function canonicalizeItemDependencies(
  path: string,
  dependencies: string[],
  schema?: Readonly<WtSchema>,
): string[] {
  const indices = rowIndices(path);
  const itemPrefix = itemPrefixForPath(path, indices);

  return dependencies
    .filter((dep) => !isRuntimeScopedBinding(dep))
    .map((dep) => canonicalizeSingleDependency(path, dep, indices, itemPrefix, schema));
}

const TRAILING_COLLECTION_INDEX_REGEX = /^(.+)\[(?:\*|0|[1-9]\d*)\]$/;
const TRAILING_ARRAY_INDICES_REGEX = /(?:\[\d+\])+$/;

/** The field that holds an indexed array value, with collection row indices intact. */
export function indexedArrayBase(path: string): string | undefined {
  const base = path.replace(TRAILING_ARRAY_INDICES_REGEX, '');
  return base === path ? undefined : base;
}

/** Find the field or collection that can invalidate an indexed path without its own schema entry. */
export function indexedDependencySource(
  path: string,
  schema: Readonly<WtSchema>,
): string | undefined {
  const bracket = path.indexOf('[');
  if (bracket < 0 || path.includes('[*]') || Object.hasOwn(schema, path)) return undefined;
  return indexedArrayBase(path) ?? path.slice(0, bracket);
}

/** Check whether a dependency identifier resolves in a schema or nested collection itemSchema. */
export function resolveDependencyInSchema(dep: string, schema: Readonly<WtSchema>): boolean {
  if (Object.hasOwn(schema, dep)) return true;
  if (resolvesArrayElement(dep, schema)) return true;

  const segments = dep.split(INDEX_SEGMENT_SEPARATOR);
  if (segments.some((segment) => segment.length === 0)) {
    return false;
  }

  let fields: Record<string, WtField> = schema;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i];
    if (segment === undefined) return false;
    const isLast = i === segments.length - 1;

    if (!isLast) {
      if (!Object.hasOwn(fields, segment)) return false;
      const collectionField = fields[segment];
      if (!collectionField?.collection?.itemSchema) return false;
      fields = collectionField.collection.itemSchema;
      continue;
    }

    if (!dep.includes('[*]') && resolvesArrayElement(segment, fields)) return true;
    const trailingCollection = segment.match(TRAILING_COLLECTION_INDEX_REGEX);
    if (trailingCollection?.[1]) {
      const baseName = trailingCollection[1];
      if (!Object.hasOwn(fields, baseName)) return false;
      return Boolean(fields[baseName]?.collection?.itemSchema);
    }

    return Object.hasOwn(fields, segment);
  }

  return false;
}

function resolvesArrayElement(path: string, fields: Readonly<WtSchema>): boolean {
  if (path.includes('[*]')) return false;
  const base = indexedArrayBase(path);
  const field = base !== undefined && Object.hasOwn(fields, base) ? fields[base] : undefined;
  return field !== undefined && !field.collection && !field.group;
}

const FORBIDDEN_PROTO_KEY = '__proto__';
const SIMPLE_IDENTIFIER_REGEX = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function hasForbiddenProtoSegment(path: string): boolean {
  if (path === FORBIDDEN_PROTO_KEY) return true;
  return path.split('.').some((segment) => {
    const base = segment.replace(/\[[^\]]*\]/g, '');
    return base === FORBIDDEN_PROTO_KEY;
  });
}

function validateFieldExpressionsSyntax(path: string, field: WtField, parser: Parser): void {
  if (field.rule !== undefined) {
    if (typeof field.rule !== 'string' || field.rule.trim() === '') {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidSyntax,
        `COMPILE_INVALID_SYNTAX: Empty rule at path "${path}"`,
      );
    }
    const parsed = parser.parse(field.rule);
    if (!parsed.ok) {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidSyntax,
        `COMPILE_INVALID_SYNTAX: Invalid rule at "${path}": ${parsed.error.message}`,
      );
    }
  }
  if (field.visibility?.rule !== undefined) {
    const parsed = parser.parse(field.visibility.rule);
    if (!parsed.ok) {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidSyntax,
        `COMPILE_INVALID_SYNTAX: Invalid visibility rule at "${path}": ${parsed.error.message}`,
      );
    }
  }
  if (field.validations !== undefined) {
    for (const validation of field.validations) {
      if (typeof validation.rule !== 'string' || validation.rule.trim() === '') continue;
      if (SIMPLE_IDENTIFIER_REGEX.test(validation.rule.trim())) continue;
      const parsed = parser.parse(validation.rule);
      if (!parsed.ok) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidSyntax,
          `COMPILE_INVALID_SYNTAX: Invalid validation rule at "${path}": ${parsed.error.message}`,
        );
      }
    }
  }
}

function validateFieldStructure(path: string, field: WtField, parser: Parser): void {
  validateScopedBindings(path, field, parser);
  if (
    field.visibility &&
    (typeof field.visibility.rule !== 'string' || field.visibility.rule.trim() === '')
  ) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidSyntax,
      `COMPILE_INVALID_SYNTAX: Empty visibility rule at path "${path}"`,
    );
  }
  if (hasForbiddenProtoSegment(path)) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: Forbidden prototype key in field path "${path}"`,
    );
  }
  if (field.group === true && (field.value !== undefined || field.rule !== undefined)) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: Group field at "${path}" cannot define "value" or "rule"`,
    );
  }
  if (!field.collection) return;
  if (field.value !== undefined || field.rule !== undefined) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: Collection field at "${path}" cannot define "value" or "rule"`,
    );
  }
  if (!field.collection.itemSchema) return;
  for (const [itemKey, itemField] of Object.entries(field.collection.itemSchema)) {
    const itemPath = `${path}[*].${itemKey}`;
    validateFieldStructure(itemPath, itemField, parser);
    validateFieldExpressionsSyntax(itemPath, itemField, parser);
  }
}

/** Validate all rules and static dependencies in a schema prior to compilation. */
export function validateSchemaDefinition(
  schema: WtSchema,
  parser: Parser,
  allowUnresolvedDependencies = false,
): void {
  const fieldPaths = new Set(Object.keys(schema));

  for (const [path, field] of Object.entries(schema)) {
    validateFieldStructure(path, field, parser);
    if (field.rule !== undefined) {
      if (field.rule === '' || field.rule.trim() === '') {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidSyntax,
          `COMPILE_INVALID_SYNTAX: Empty rule at path "${path}"`,
        );
      }
      const parseResult = parser.parse(field.rule);
      if (!parseResult.ok) {
        throw new WtProtocolError(
          ErrorCode.CompileInvalidSyntax,
          `COMPILE_INVALID_SYNTAX: Invalid rule at "${path}": ${parseResult.error.message}`,
        );
      }
      if (allowUnresolvedDependencies) continue;
      const indices = rowIndices(path);
      const itemPrefix = itemPrefixForPath(path, indices);
      const deps = extractDependencies(parseResult.node);
      for (const dep of deps) {
        if (isRuntimeScopedBinding(dep)) continue;
        const resolvedDep = canonicalizeSingleDependency(path, dep, indices, itemPrefix, schema);
        const normalizedDep = normalizeWildcardPath(resolvedDep);
        if (
          !fieldPaths.has(resolvedDep) &&
          !fieldPaths.has(normalizedDep) &&
          !resolveDependencyInSchema(resolvedDep, schema)
        ) {
          throw new WtProtocolError(
            ErrorCode.CompileUndefinedIdentifier,
            `COMPILE_UNDEFINED_IDENTIFIER: Rule at "${path}" references undefined identifier "${dep}"`,
          );
        }
      }
    }
  }
}

const VALID_COMMAND_TYPES = new Set<string>(Object.values(CommandType));
const VALID_COMMAND_ORIGINS = new Set<string>(Object.values(CommandOrigin));
const VALID_RESET_SCOPES = new Set<string>(Object.values(ResetScope));
const VALID_RESET_MODES = new Set<string>(Object.values(ResetMode));
const VALID_FIELD_METADATA_KEYS = new Set<string>(Object.values(FieldMetadataKey));
const VALID_HIDDEN_BEHAVIORS = new Set<string>(Object.values(HiddenValueBehavior));
const VALID_PRECISION_MODES = new Set<string>(Object.values(PrecisionMode));
const VALID_VALIDATION_SEVERITIES = new Set<string>(['error', 'warning']);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidEngineValue(
  value: unknown,
  visited: Set<readonly unknown[]> = new Set(),
): value is EngineValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    if (visited.has(value)) {
      return false;
    }
    visited.add(value);
    try {
      for (let i = 0; i < value.length; i++) {
        if (!(i in value) || !isValidEngineValue(value[i], visited)) {
          return false;
        }
      }
      return true;
    } finally {
      visited.delete(value);
    }
  }
  return false;
}

/** Validate any runtime command entering WtEngine before staging or recomputation. */
export function validateCommand(command: unknown, schema: WtSchema, parser: Parser): void {
  if (!isPlainRecord(command)) {
    throw new WtProtocolError(ErrorCode.InvalidCommand, 'Command must be a plain object');
  }

  const commandType = command['type'];
  if (typeof commandType !== 'string' || !VALID_COMMAND_TYPES.has(commandType)) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      `Unknown command type: ${String(commandType)}`,
    );
  }

  const path = command['path'];
  if (typeof path !== 'string' || path.trim().length === 0) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      `Command "${commandType}" requires a non-empty string path`,
    );
  }
  if (hasForbiddenProtoSegment(path)) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      `Command "${commandType}" cannot target forbidden prototype path "${path}"`,
    );
  }

  const origin = command['origin'];
  if (origin !== undefined && (typeof origin !== 'string' || !VALID_COMMAND_ORIGINS.has(origin))) {
    throw new WtProtocolError(
      ErrorCode.InvalidCommand,
      `Invalid command origin: ${String(origin)}`,
    );
  }

  const typedCommand = command as unknown as ActionCommand;
  switch (typedCommand.type) {
    case CommandType.SetValue: {
      if (!isValidEngineValue(command['payload'])) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Command "${CommandType.SetValue}" at "${path}" requires a finite primitive or array EngineValue payload`,
        );
      }
      if (!Object.hasOwn(schema, path)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Cannot write undeclared path "${path}". Declare it in the schema or use ${CommandType.PatchMetadata}.`,
        );
      }
      const field = schema[path];
      if (field?.collection !== undefined) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Cannot write a scalar value to collection field "${path}". Use ${CommandType.AppendItem} or ${CommandType.RemoveItem}.`,
        );
      }
      if (field?.group === true) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Cannot write a scalar value to object group field "${path}".`,
        );
      }
      if (field?.rule !== undefined) {
        throw new WtProtocolError(
          ErrorCode.ReadOnlyComputedField,
          `Cannot write directly to computed field "${path}". Update its inputs or use ${CommandType.PatchMetadata}.`,
        );
      }
      return;
    }
    case CommandType.Delete: {
      if (!Object.hasOwn(schema, path)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Cannot delete undeclared path "${path}".`,
        );
      }
      const field = schema[path];
      if (field?.collection !== undefined) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Cannot delete collection field "${path}" directly. Use ${CommandType.RemoveItem} to remove rows.`,
        );
      }
      if (field?.group === true) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Cannot delete object group field "${path}" directly.`,
        );
      }
      if (field?.rule !== undefined) {
        throw new WtProtocolError(
          ErrorCode.ReadOnlyComputedField,
          `Cannot delete computed field "${path}". Update its inputs or use ${CommandType.PatchMetadata}.`,
        );
      }
      return;
    }
    case CommandType.Reset: {
      const payload = command['payload'];
      let scope: string = ResetScope.Path;
      if (payload !== undefined) {
        if (!isPlainRecord(payload)) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Command "${CommandType.Reset}" payload must be a plain object`,
          );
        }
        const rawScope = payload['scope'];
        if (
          rawScope !== undefined &&
          (typeof rawScope !== 'string' || !VALID_RESET_SCOPES.has(rawScope))
        ) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Invalid ${CommandType.Reset} scope: ${String(rawScope)}`,
          );
        }
        if (typeof rawScope === 'string') {
          scope = rawScope;
        }
        const mode = payload['mode'];
        if (mode !== undefined && (typeof mode !== 'string' || !VALID_RESET_MODES.has(mode))) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Invalid ${CommandType.Reset} mode: ${String(mode)}`,
          );
        }
      }
      if (scope === ResetScope.Path) {
        if (!Object.hasOwn(schema, path)) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Cannot reset undeclared path "${path}".`,
          );
        }
        const field = schema[path];
        if (field?.collection !== undefined) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Cannot reset collection field "${path}" directly.`,
          );
        }
        if (field?.group === true) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Cannot reset object group field "${path}" directly.`,
          );
        }
        if (field?.rule !== undefined) {
          throw new WtProtocolError(
            ErrorCode.ReadOnlyComputedField,
            `Cannot reset computed field "${path}" directly. Reset its inputs or use ${CommandType.PatchMetadata}.`,
          );
        }
      }
      return;
    }
    case CommandType.PatchMetadata: {
      const payload = command['payload'];
      if (!isPlainRecord(payload)) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Command "${CommandType.PatchMetadata}" requires an object payload`,
        );
      }
      for (const key of Object.keys(payload)) {
        if (!VALID_FIELD_METADATA_KEYS.has(key)) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Command "${CommandType.PatchMetadata}" received unknown metadata key "${key}"`,
          );
        }
      }
      if (
        Object.hasOwn(payload, FieldMetadataKey.Value) &&
        payload[FieldMetadataKey.Value] !== undefined &&
        !isValidEngineValue(payload[FieldMetadataKey.Value])
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Command "${CommandType.PatchMetadata}" at "${path}" requires a finite primitive or array EngineValue`,
        );
      }
      const existingField = Object.hasOwn(schema, path) ? schema[path] : undefined;
      if (
        (existingField?.collection !== undefined || existingField?.group === true) &&
        ((Object.hasOwn(payload, FieldMetadataKey.Value) &&
          payload[FieldMetadataKey.Value] !== undefined) ||
          (Object.hasOwn(payload, FieldMetadataKey.Rule) &&
            payload[FieldMetadataKey.Rule] !== undefined))
      ) {
        const kindLabel = existingField?.group === true ? 'Group' : 'Collection';
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `${kindLabel} field "${path}" cannot accept "${FieldMetadataKey.Value}" or "${FieldMetadataKey.Rule}" via ${CommandType.PatchMetadata}`,
        );
      }
      const validationError = validatePatchMetadataCommand(typedCommand, parser);
      if (validationError) {
        throw new WtProtocolError(
          validationError.code,
          `Invalid ${CommandType.PatchMetadata}: ${validationError.message}`,
        );
      }
      validateScopedBindings(path, typedCommand.payload, parser);
      return;
    }
    case CommandType.AppendItem: {
      const payload = command['payload'];
      if (payload !== undefined) {
        if (!isPlainRecord(payload)) {
          throw new WtProtocolError(
            ErrorCode.InvalidCommand,
            `Command "${CommandType.AppendItem}" payload must be a plain object`,
          );
        }
        for (const [key, entry] of Object.entries(payload)) {
          if (!isValidEngineValue(entry)) {
            throw new WtProtocolError(
              ErrorCode.InvalidCommand,
              `Command "${CommandType.AppendItem}" override "${key}" requires a finite primitive or array EngineValue`,
            );
          }
        }
      }
      return;
    }
    case CommandType.RemoveItem: {
      const index = command['index'];
      if (typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Command "${CommandType.RemoveItem}" requires a non-negative integer index`,
        );
      }
      return;
    }
  }
}

function compileMetadataError(path: string, message: string): EvalError {
  return {
    code: ErrorCode.CompileInvalidMetadata,
    message,
    path,
    phase: EvalPhase.Compile,
  };
}

/** Validate a PATCH_METADATA command's payload field shapes and rule syntax. */
export function validatePatchMetadataCommand(
  command: PatchMetadataCommand,
  parser: Parser,
): EvalError | null {
  const { payload } = command;
  const rawRule: unknown = payload.rule;
  if (rawRule !== undefined) {
    if (typeof rawRule !== 'string' || rawRule.trim() === '') {
      return compileMetadataError(
        command.path,
        `Empty or non-string rule in PATCH_METADATA at path "${command.path}"`,
      );
    }
    const parseResult = parser.parse(rawRule);
    if (!parseResult.ok) {
      return compileMetadataError(
        command.path,
        `Invalid rule syntax: ${parseResult.error.message}`,
      );
    }
  }

  const rawVisibility: unknown = payload.visibility;
  if (rawVisibility !== undefined) {
    if (!isPlainRecord(rawVisibility)) {
      return compileMetadataError(
        command.path,
        `Invalid visibility object in PATCH_METADATA at path "${command.path}"`,
      );
    }
    const visRule = rawVisibility['rule'];
    if (typeof visRule !== 'string' || visRule.trim() === '') {
      return compileMetadataError(
        command.path,
        `Empty or non-string visibility rule in PATCH_METADATA at path "${command.path}"`,
      );
    }
    const onHide = rawVisibility['onHide'];
    if (typeof onHide !== 'string' || !VALID_HIDDEN_BEHAVIORS.has(onHide)) {
      return compileMetadataError(
        command.path,
        `Invalid visibility onHide behavior in PATCH_METADATA at path "${command.path}"`,
      );
    }
    const parseResult = parser.parse(visRule);
    if (!parseResult.ok) {
      return compileMetadataError(
        command.path,
        `Invalid visibility rule syntax: ${parseResult.error.message}`,
      );
    }
  }

  const rawPrecision: unknown = payload.precision;
  if (
    rawPrecision !== undefined &&
    (typeof rawPrecision !== 'string' || !VALID_PRECISION_MODES.has(rawPrecision))
  ) {
    return compileMetadataError(
      command.path,
      `Invalid precision mode in PATCH_METADATA at path "${command.path}"`,
    );
  }

  const rawValidations: unknown = payload.validations;
  if (rawValidations !== undefined) {
    if (!Array.isArray(rawValidations)) {
      return compileMetadataError(
        command.path,
        `Invalid validations list in PATCH_METADATA at path "${command.path}"`,
      );
    }
    for (const entry of rawValidations) {
      if (
        !isPlainRecord(entry) ||
        typeof entry['rule'] !== 'string' ||
        typeof entry['message'] !== 'string' ||
        (entry['severity'] !== undefined &&
          (typeof entry['severity'] !== 'string' ||
            !VALID_VALIDATION_SEVERITIES.has(entry['severity'])))
      ) {
        return compileMetadataError(
          command.path,
          `Invalid validation rule entry in PATCH_METADATA at path "${command.path}"`,
        );
      }
    }
  }

  return null;
}

export function cloneField(field: WtField): WtField {
  const clone: WtField = { ...field };
  for (const key of Object.keys(clone) as (keyof WtField)[]) {
    if (clone[key] === undefined) delete clone[key];
  }
  if (field.value !== undefined) {
    clone.value = cloneValue(field.value);
  }
  if (field.validations) {
    clone.validations = field.validations.map((validation) => ({ ...validation }));
  }
  if (field.visibility) {
    clone.visibility = { ...field.visibility };
  }
  if (field.collection) {
    clone.collection = {
      itemSchema: cloneSchema(field.collection.itemSchema),
    };
  }
  return clone;
}

export function cloneSchema(schema: WtSchema): WtSchema {
  const clone: WtSchema = {};
  for (const [path, field] of Object.entries(schema)) {
    if (path === FORBIDDEN_PROTO_KEY) {
      Object.defineProperty(clone, path, {
        value: cloneField(field),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      clone[path] = cloneField(field);
    }
  }
  return clone;
}

export function cloneCompiledField(compiled: CompiledField): CompiledField {
  const copy: CompiledField = {
    path: compiled.path,
    field: cloneField(compiled.field),
    dependencies: [...compiled.dependencies],
  };

  if (compiled.ruleAST !== undefined) {
    copy.ruleAST = compiled.ruleAST;
  }
  if (compiled.visibilityAST !== undefined) {
    copy.visibilityAST = compiled.visibilityAST;
  }
  if (compiled.rawRuleDependencies !== undefined) {
    copy.rawRuleDependencies = [...compiled.rawRuleDependencies];
  }
  if (compiled.rawVisibilityDependencies !== undefined) {
    copy.rawVisibilityDependencies = [...compiled.rawVisibilityDependencies];
  }

  return copy;
}

export function cloneValueNode(node: ValueNode): ValueNode {
  if (node.kind === 'value') {
    return {
      kind: 'value',
      value: Array.isArray(node.value) ? structuredClone(node.value) : node.value,
    };
  }
  return { kind: 'error', error: cloneEvalError(node.error) };
}

function freezeEngineValue(value: ValueNode extends { value: infer V } ? V : unknown): unknown {
  if (!Array.isArray(value)) return value;
  for (const item of value) {
    freezeEngineValue(item);
  }
  return Object.freeze(value);
}

function freezeClonedValueNode(node: ValueNode): ValueNode {
  if (node.kind === 'value') {
    freezeEngineValue(node.value);
    return Object.freeze(node);
  }
  if (node.error.dependencyChain !== undefined) {
    Object.freeze(node.error.dependencyChain);
  }
  Object.freeze(node.error);
  return Object.freeze(node);
}

export function createReadOnlyBlackboardView(
  blackboard: IBlackboard,
  cloneNode: (node: ValueNode) => ValueNode = cloneValueNode,
): ReadonlyBlackboard {
  const view: IBlackboard = {
    get: (path: string) => {
      const node = blackboard.get(path);
      return node ? freezeClonedValueNode(cloneNode(node)) : undefined;
    },
    set: () => {
      throw new WtProtocolError(
        ErrorCode.ReadOnlyBlackboard,
        'Blackboard is read-only through the public engine API',
      );
    },
    delete: () => {
      throw new WtProtocolError(
        ErrorCode.ReadOnlyBlackboard,
        'Blackboard is read-only through the public engine API',
      );
    },
    snapshot: () => {
      const snapshot: Record<string, ValueNode> = {};
      for (const [path, node] of Object.entries(blackboard.snapshot())) {
        const frozen = freezeClonedValueNode(cloneNode(node));
        if (path === FORBIDDEN_PROTO_KEY) {
          Object.defineProperty(snapshot, path, {
            value: frozen,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        } else {
          snapshot[path] = frozen;
        }
      }
      return Object.freeze(snapshot);
    },
  };
  return view;
}
