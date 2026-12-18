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
  isHiddenValueBehavior,
  isPlainRecord,
  isPrecisionMode,
  isValidEngineValue,
  isValidationRule,
} from './field-guards';
import type {
  ActionCommand,
  WtField,
  WtSchema,
  EvalError,
  IBlackboard,
  IFunctionRegistryView,
  PatchMetadataCommand,
  ReadonlyBlackboard,
  ValueNode,
} from './model';
import { hasForbiddenProtoSegment, isValidDeclarationPath } from './path';
import { FunctionRegistry } from './registry';
import { assertCollection } from './row-order';
import {
  analyzeSchema,
  checkPatternLiterals,
  positionLevel,
  scopedBindingError,
  type SchemaAnalysis,
  type SchemaDiagnostic,
} from './schema-analyzer';
import { cloneEvalError, cloneValue } from './transaction';
import type { CompiledField } from './visibility-runtime';

export { isPlainRecord } from './field-guards';
export { indexedArrayBase } from './path';
export {
  bindsValidationValue,
  bindExpression,
  canonicalizeSingleDependency,
  indexedDependencySource,
  isRuntimeScopedBinding,
} from './schema-analyzer';

const FORBIDDEN_PROTO_KEY = '__proto__';

export function rejectDiagnostic(
  { error, message, reason, path, offset }: SchemaDiagnostic,
  operation: string,
): never {
  throw new WtProtocolError(
    error,
    `${error}: ${message}`,
    reason ? { operation, reason, path, ...(offset === undefined ? {} : { offset }) } : undefined,
  );
}

/** Reuse parsed declarations when an adapter supplies new function bindings. */
export function validateRegisteredPatterns(
  analysis: SchemaAnalysis,
  registry: Pick<IFunctionRegistryView, 'get'>,
): void {
  const check = (issue: SchemaDiagnostic) => rejectDiagnostic(issue, EvalPhase.Compile);
  for (const [path, field] of analysis.fields) {
    if (field.rule) checkPatternLiterals(field.rule.node, path, registry, check);
    if (field.visibility) checkPatternLiterals(field.visibility.node, path, registry, check);
    for (const item of field.validations ?? []) {
      if (item) checkPatternLiterals(item.node, path, registry, check);
    }
  }
}

/** Validate all static expressions before installing plugins or mutating live engine state. */
export function validateSchemaDefinition(
  schema: WtSchema,
  parser: Parser,
  registry: IFunctionRegistryView,
  allowUnresolvedDependencies = false,
  positionBindings = false,
): SchemaAnalysis {
  return analyzeSchema(
    schema,
    parser,
    allowUnresolvedDependencies,
    (issue) => rejectDiagnostic(issue, EvalPhase.Compile),
    registry,
    positionBindings,
  );
}

const VALID_COMMAND_TYPES = new Set<string>(Object.values(CommandType));
const VALID_COMMAND_ORIGINS = new Set<string>(Object.values(CommandOrigin));
const VALID_RESET_SCOPES = new Set<string>(Object.values(ResetScope));
const VALID_RESET_MODES = new Set<string>(Object.values(ResetMode));
const VALID_FIELD_METADATA_KEYS = new Set<string>(Object.values(FieldMetadataKey));

/** Validate any runtime command entering WtEngine before staging or recomputation. */
export function validateCommand(
  command: unknown,
  schema: WtSchema,
  parser: Parser,
  registry: IFunctionRegistryView,
  positionBindings = false,
): void {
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
  if (commandType === CommandType.MoveItem)
    assertCollection(schema, path as string, 'moveItemByKey');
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
      if (isValidDeclarationPath(path) === false) {
        throw new WtProtocolError(
          ErrorCode.InvalidCommand,
          `Invalid field path "${path}" in ${CommandType.PatchMetadata}`,
        );
      }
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
      const validationError = validatePatchMetadataCommand(
        typedCommand,
        parser,
        positionBindings,
        registry,
      );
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
    case CommandType.MoveItem:
      // Key membership and the final rank are checked against the active row registry.
      break;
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
  positionBindings = false,
  registry: IFunctionRegistryView = FunctionRegistry.createWithBuiltins(),
): EvalError | null {
  const { payload } = command;
  const parseRule = (expression: string) => {
    const parsed = parser.parse(expression);
    if (parsed.ok && expression.includes('('))
      checkPatternLiterals(parsed.node, command.path, registry, (issue) =>
        rejectDiagnostic(issue, CommandType.PatchMetadata),
      );
    if (parsed.ok && expression.includes('$')) {
      for (const dep of extractDependencies(parsed.node)) {
        if (positionBindings && positionLevel(dep) !== undefined) continue;
        const error = scopedBindingError(dep, command.path);
        if (error !== undefined) {
          throw new WtProtocolError(
            ErrorCode.CompileUndefinedIdentifier,
            `COMPILE_UNDEFINED_IDENTIFIER: ${error}`,
          );
        }
      }
    }
    return parsed;
  };
  const rawRule: unknown = payload.rule;
  if (rawRule !== undefined) {
    if (typeof rawRule !== 'string' || rawRule.trim() === '') {
      return compileMetadataError(
        command.path,
        `Empty or non-string rule in PATCH_METADATA at path "${command.path}"`,
      );
    }
    const parseResult = parseRule(rawRule);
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
    if (isHiddenValueBehavior(onHide) === false) {
      return compileMetadataError(
        command.path,
        `Invalid visibility onHide behavior in PATCH_METADATA at path "${command.path}"`,
      );
    }
    const parseResult = parseRule(visRule);
    if (!parseResult.ok) {
      return compileMetadataError(
        command.path,
        `Invalid visibility rule syntax: ${parseResult.error.message}`,
      );
    }
  }

  const rawPrecision: unknown = payload.precision;
  if (rawPrecision !== undefined && isPrecisionMode(rawPrecision) === false) {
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
        isValidationRule(entry) === false ||
        entry.rule.trim() === '' ||
        parseRule(entry.rule).ok === false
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

  if (compiled.validationPositions) copy.validationPositions = compiled.validationPositions;
  if (compiled.rowScope !== undefined) copy.rowScope = compiled.rowScope;
  if (compiled.ruleAST !== undefined) {
    copy.ruleAST = compiled.ruleAST;
  }
  if (compiled.visibilityAST !== undefined) {
    copy.visibilityAST = compiled.visibilityAST;
  }
  // Rebinding replaces these immutable plans, so a backup keeps its original paths.
  if (compiled.ruleBindings) copy.ruleBindings = compiled.ruleBindings;
  if (compiled.visibilityBindings) copy.visibilityBindings = compiled.visibilityBindings;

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
