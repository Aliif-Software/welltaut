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

const PARENT_INDEX_BINDING_PATTERN = /^\$parent\d*\.index$/;

/** True when `dep` is a runtime-only scoped binding rather than a schema field path. */
export function isRuntimeScopedBinding(dep: string): boolean {
  return (
    dep === '$index' ||
    dep === '$item' ||
    dep.startsWith('$item.') ||
    PARENT_INDEX_BINDING_PATTERN.test(dep)
  );
}

/** Resolve a single raw AST dependency relative to an owning concrete path. */
export function canonicalizeSingleDependency(
  path: string,
  dep: string,
  indices: readonly RegExpMatchArray[],
  itemPrefix: string | undefined,
  schema?: Readonly<WtSchema>,
): string {
  const parentMatch = dep.match(/^\$parent(\d*)\.(.+)$/);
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
  if (dep.includes('[')) return dep;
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
  const indices = [...path.matchAll(/\[(\d+)\]/g)];
  const itemMatch = path.match(/^(.*\[\d+\])\.(.+)$/);
  const itemPrefix = itemMatch?.[1];

  return dependencies.map((dep) =>
    canonicalizeSingleDependency(path, dep, indices, itemPrefix, schema),
  );
}

/** Check whether a dependency identifier resolves in a schema or nested collection itemSchema. */
export function resolveDependencyInSchema(dep: string, schema: WtSchema): boolean {
  if (schema[dep]) return true;

  let fields: Record<string, WtField> = schema;
  const parts = dep.split('.');

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === undefined) return false;
    const collectionMatch = part.match(/^(.+)\[(?:\*|\d+)\]$/);

    if (collectionMatch) {
      const collectionName = collectionMatch[1];
      if (!collectionName) return false;
      const collectionField = fields[collectionName];
      if (!collectionField?.collection?.itemSchema) return false;
      fields = collectionField.collection.itemSchema;
      continue;
    }

    const field = fields[part];
    if (!field) return false;
    if (i === parts.length - 1) return true;

    if (!field.collection?.itemSchema) return false;
    fields = field.collection.itemSchema;
  }

  return true;
}

function validateFieldStructure(path: string, field: WtField): void {
  if (!field.collection) return;
  if (field.value !== undefined || field.rule !== undefined) {
    throw new WtProtocolError(
      ErrorCode.CompileInvalidMetadata,
      `COMPILE_INVALID_METADATA: Collection field at "${path}" cannot define "value" or "rule"`,
    );
  }
  if (!field.collection.itemSchema) return;
  for (const [itemKey, itemField] of Object.entries(field.collection.itemSchema)) {
    validateFieldStructure(`${path}[*].${itemKey}`, itemField);
  }
}

/** Validate all rules and static dependencies in a schema prior to compilation. */
export function validateSchemaDefinition(
  schema: WtSchema,
  parser: Parser,
  resolveDep: (dep: string, s: WtSchema) => boolean = resolveDependencyInSchema,
): void {
  const fieldPaths = new Set(Object.keys(schema));

  for (const [path, field] of Object.entries(schema)) {
    validateFieldStructure(path, field);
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
      const indices = [...path.matchAll(/\[(\d+)\]/g)];
      const itemMatch = path.match(/^(.*\[\d+\])\.(.+)$/);
      const itemPrefix = itemMatch?.[1];
      const deps = extractDependencies(parseResult.node);
      for (const dep of deps) {
        if (isRuntimeScopedBinding(dep)) continue;
        const resolvedDep = canonicalizeSingleDependency(path, dep, indices, itemPrefix, schema);
        const normalizedDep = resolvedDep.replace(/\[\d+\]/g, '[*]');
        if (
          !fieldPaths.has(resolvedDep) &&
          !fieldPaths.has(normalizedDep) &&
          !resolveDep(resolvedDep, schema)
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidEngineValue(value: unknown): value is EngineValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value) || !isValidEngineValue(value[i])) {
        return false;
      }
    }
    return true;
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
        existingField?.collection !== undefined &&
        (payload[FieldMetadataKey.Value] !== undefined ||
          payload[FieldMetadataKey.Rule] !== undefined)
      ) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Collection field "${path}" cannot accept "${FieldMetadataKey.Value}" or "${FieldMetadataKey.Rule}" via ${CommandType.PatchMetadata}`,
        );
      }
      const validationError = validatePatchMetadataCommand(typedCommand, parser);
      if (validationError) {
        throw new WtProtocolError(
          validationError.code,
          `Invalid ${CommandType.PatchMetadata}: ${validationError.message}`,
        );
      }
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
  const clone: WtField = {
    ...field,
  };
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
    clone[path] = cloneField(field);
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
        snapshot[path] = freezeClonedValueNode(cloneNode(node));
      }
      return Object.freeze(snapshot);
    },
  };
  return view;
}
