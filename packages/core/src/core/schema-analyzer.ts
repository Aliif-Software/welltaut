import {
  AstNodeType,
  EngineLimit,
  ErrorCode,
  FieldMetadataKey,
  SchemaLintCode,
  ValidationRuleName,
} from '../constants';
import { DependencyGraph, extractDependencies, visitCalls } from '../graph/dependency-graph';
import type { ASTNode } from '../parser/ast';
import type { Parser } from '../parser/parser';
import { isBuiltinEvaluator } from './builtins';
import {
  isHiddenValueBehavior,
  isPlainRecord,
  isPrecisionMode,
  isValidEngineValue,
  isValidationRule,
} from './field-guards';
import { FunctionMode, FunctionName, type IFunctionRegistryView, type WtField, type WtSchema } from './model';
import {
  hasForbiddenProtoSegment,
  indexedArrayBase,
  isValidDeclarationPath,
  itemPrefixForPath,
  normalizeToWildcard,
  columnKeys,
  WildcardColumns,
  addColumnPath,
  ROW_WILDCARD,
  rowSegments,
  templateRows,
} from './path';
import { PatternReason } from './pattern-limits';
import { checkPattern } from './pattern-parser';
import {
  type Report,
  PARENT_DEPENDENCY,
  positionLevel,
  checkPosition,
  scopedBindingError,
  isRuntimeScopedBinding,
  bindsValidationValue,
  canonicalizeSingleDependency,
  resolvesDependency,
  indexedDependencySource,
  declaredField,
} from './schema-bindings';
export {
  positionLevel,
  type PositionBinding,
  bindPositions,
  scopedBindingError,
  isRuntimeScopedBinding,
  bindsValidationValue,
  canonicalizeSingleDependency,
  type ExpressionBindings,
  bindExpression,
  indexedDependencySource,
  type SchemaDiagnostic,
  PositionDeclarations,
} from './schema-bindings';
// Projected nodes contribute cycle edges. Their declarations already reported errors.
const ignoreProjectedDiagnostic: Report = () => {};

const expressionKinds = {
  [FieldMetadataKey.Rule]: ['Rule', SchemaLintCode.EmptyRule, SchemaLintCode.InvalidRuleSyntax],
  [FieldMetadataKey.Visibility]: [
    'Visibility rule',
    SchemaLintCode.EmptyVisibility,
    SchemaLintCode.InvalidVisibilitySyntax,
  ],
  [FieldMetadataKey.Validations]: [
    'Validation rule',
    SchemaLintCode.EmptyValidation,
    SchemaLintCode.InvalidValidationSyntax,
  ],
} as const;

export interface AnalyzedExpression {
  readonly node: ASTNode;
  readonly rawDependencies: string[];
  readonly dependencies: string[];
}

export interface AnalyzedField {
  readonly field: WtField;
  readonly rule?: AnalyzedExpression;
  readonly visibility?: AnalyzedExpression;
  readonly validations?: (AnalyzedExpression | undefined)[];
}

export interface SchemaAnalysis {
  readonly positionBindings: boolean;
  readonly fields: ReadonlyMap<string, AnalyzedField>;
  /** Graphs containing symbolic template nodes cannot be installed into the live engine. */
  readonly graph: DependencyGraph | undefined;
}

/** Visit every call, including dead branches, without evaluating an argument or callback. */
export function checkPatternLiterals(
  ast: ASTNode,
  path: string,
  registry: Pick<IFunctionRegistryView, 'get'>,
  report: Report,
): void {
  visitCalls(ast, ({ callee, args }) => {
    const pattern = args[1];
    const entry = registry.get(callee);
    if (
      pattern?.type !== AstNodeType.Literal ||
      typeof pattern.value !== 'string' ||
      entry?.mode !== FunctionMode.Eager ||
      !isBuiltinEvaluator(FunctionName.Match, entry.evaluate)
    )
      return;
    const result = checkPattern(pattern.value);
    if (result.ok) return;
    const { reason, offset } = result;
    report({
      path,
      reason,
      offset,
      code:
        reason === PatternReason.Syntax || reason === PatternReason.Unsupported
          ? SchemaLintCode.PatternInvalid
          : SchemaLintCode.PatternLimit,
      error: ErrorCode.CompileInvalidSyntax,
      message: `Invalid MATCH pattern at "${path}" (${reason}, offset ${offset}).`,
    });
  });
}

function parseExpression(
  parser: Parser,
  kind: keyof typeof expressionKinds,
  expression: string,
  path: string,
  report: Report,
  registry: IFunctionRegistryView,
): AnalyzedExpression | undefined {
  const [label, empty, invalid] = expressionKinds[kind];
  const trimmed = typeof expression === 'string' ? expression.trim() : '';
  if (trimmed === '') {
    report({
      path,
      code: empty,
      error: ErrorCode.CompileInvalidSyntax,
      message: `Empty ${label.toLowerCase()} at path "${path}"`,
    });
    return undefined;
  }
  if (
    kind === FieldMetadataKey.Validations &&
    (trimmed === ValidationRuleName.Required ||
      trimmed === ValidationRuleName.RequiredTrue ||
      trimmed === ValidationRuleName.Email)
  ) {
    return undefined;
  }
  const parsed = parser.parse(expression);
  if (parsed.ok === false) {
    report({
      path,
      code: invalid,
      error: ErrorCode.CompileInvalidSyntax,
      message: `Invalid ${label.toLowerCase()} at "${path}": ${parsed.error.message}`,
    });
    return undefined;
  }
  if (expression.includes('(')) checkPatternLiterals(parsed.node, path, registry, report);
  return { node: parsed.node, rawDependencies: extractDependencies(parsed.node), dependencies: [] };
}

function checkDeclaration(key: string, path: string, field: WtField, inItemSchema: boolean, report: Report): void {
  const invalid = (code: SchemaLintCode, message: string) =>
    report({ code, error: ErrorCode.CompileInvalidMetadata, path, message });
  if (hasForbiddenProtoSegment(key)) {
    invalid(SchemaLintCode.ForbiddenProtoSegment, `Forbidden prototype key in field path "${path}"`);
  } else if (isValidDeclarationPath(key, inItemSchema) === false) {
    invalid(SchemaLintCode.InvalidPath, `Invalid field path "${path}"`);
  }
  if (field.collection !== undefined && isPlainRecord(field.collection?.itemSchema) === false) {
    invalid(SchemaLintCode.InvalidCollectionField, `Missing or invalid item schema at "${path}"`);
  }
  if (field.group !== undefined && typeof field.group !== 'boolean') {
    invalid(SchemaLintCode.InvalidGroupField, `Invalid group flag at "${path}"`);
  }
  if (field.value !== undefined && isValidEngineValue(field.value) === false) {
    invalid(SchemaLintCode.InvalidDefaultValue, `Invalid default value at "${path}"`);
  }
  if (field.precision !== undefined && isPrecisionMode(field.precision) === false) {
    invalid(SchemaLintCode.InvalidPrecision, `Invalid precision mode at "${path}"`);
  }
  if (
    field.visibility !== undefined &&
    (isPlainRecord(field.visibility) === false || isHiddenValueBehavior(field.visibility.onHide) === false)
  ) {
    invalid(SchemaLintCode.InvalidVisibilityBehavior, `Invalid visibility onHide behavior at "${path}"`);
  }
  if (field.value === undefined && field.rule === undefined) return;
  if (field.group === true) {
    invalid(SchemaLintCode.InvalidGroupField, `Group field at "${path}" cannot define "value" or "rule"`);
  } else if (field.collection) {
    invalid(SchemaLintCode.InvalidCollectionField, `Collection field at "${path}" cannot define "value" or "rule"`);
  }
}

function parseValidations(
  field: WtField,
  path: string,
  parser: Parser,
  report: Report,
  registry: IFunctionRegistryView,
) {
  const entries = field.validations;
  if (entries === undefined) return undefined;
  const invalid = () =>
    report({
      path,
      code: SchemaLintCode.InvalidFieldMetadata,
      error: ErrorCode.CompileInvalidMetadata,
      message: `Invalid validation metadata at "${path}"`,
    });
  if (Array.isArray(entries) === false) {
    invalid();
    return undefined;
  }
  return Array.from(entries, (entry) => {
    if (isValidationRule(entry) === false) {
      invalid();
      return undefined;
    }
    return parseExpression(parser, FieldMetadataKey.Validations, entry.rule, path, report, registry);
  });
}

/**
 * Collect every declaration first, including templates. Reusing an item schema is legal across siblings, but a
 * reference back to an ancestor would never finish expanding.
 */
export function collectFields(
  schema: WtSchema,
  parser: Parser,
  report: Report,
  registry: IFunctionRegistryView,
): Map<string, AnalyzedField> {
  const fields = new Map<string, AnalyzedField>();
  const ancestors = new Set<WtSchema>();
  const maxCollectedFields = EngineLimit.MaxSchemaFields;
  let collected = 0;
  const visit = (current: WtSchema, prefix: string): void => {
    ancestors.add(current);
    for (const [key, field] of Object.entries(current)) {
      collected += 1;
      if (collected > maxCollectedFields) {
        report({
          path: prefix + key,
          code: SchemaLintCode.InvalidCollectionField,
          error: ErrorCode.CompileInvalidMetadata,
          message: `Schema expansion exceeded maximum field count (${maxCollectedFields})`,
        });
        ancestors.delete(current);
        return;
      }
      const path = prefix + key;
      if (isPlainRecord(field) === false) {
        report({
          path,
          code: SchemaLintCode.InvalidFieldMetadata,
          error: ErrorCode.CompileInvalidMetadata,
          message: `Invalid field declaration at "${path}"`,
        });
        continue;
      }
      checkDeclaration(key, path, field, prefix !== '', report);
      const rule =
        field.rule === undefined
          ? undefined
          : parseExpression(parser, FieldMetadataKey.Rule, field.rule, path, report, registry);
      const visibility = isPlainRecord(field.visibility)
        ? parseExpression(parser, FieldMetadataKey.Visibility, field.visibility.rule, path, report, registry)
        : undefined;
      const validations = parseValidations(field, path, parser, report, registry);
      fields.set(path, {
        field,
        ...(rule ? { rule } : {}),
        ...(visibility ? { visibility } : {}),
        ...(validations ? { validations } : {}),
      });
      const items = field.collection?.itemSchema;
      if (items && isPlainRecord(items)) {
        if (ancestors.has(items)) {
          report({
            code: SchemaLintCode.InvalidCollectionField,
            error: ErrorCode.CompileInvalidMetadata,
            path,
            message: `Circular collection schema reference at "${path}"`,
          });
        } else if (ancestors.size >= EngineLimit.MaxSchemaDepth) {
          report({
            code: SchemaLintCode.InvalidCollectionField,
            error: ErrorCode.CompileInvalidMetadata,
            path,
            message: 'Collection schema exceeds maximum nesting depth.',
          });
        } else {
          visit(items, `${path}[*].`);
        }
      }
    }
    ancestors.delete(current);
  };
  visit(schema, '');
  return fields;
}

function resolveExpression(
  path: string,
  kind: keyof typeof expressionKinds,
  expression: AnalyzedExpression,
  schema: Readonly<WtSchema>,
  allowUnresolved: boolean,
  report: Report,
  positionOverrides: ReadonlySet<string> | undefined,
  bindings?: TemplateBindings,
): void {
  const rows = templateRows(path);
  const prefix = itemPrefixForPath(path, rows);
  const validation = kind === FieldMetadataKey.Validations;
  const projected = bindings && Object.hasOwn(schema, path) === false;
  for (const dep of expression.rawDependencies) {
    if (positionOverrides && dep.startsWith('$')) {
      const level = positionLevel(dep);
      if (level !== undefined) {
        checkPosition(dep, level, path, rows, schema, positionOverrides, report);
        continue;
      }
    }
    const scopeError = scopedBindingError(dep, path);
    if (scopeError !== undefined) {
      report({
        code: SchemaLintCode.UndefinedDependency,
        error: ErrorCode.CompileUndefinedIdentifier,
        path,
        message: scopeError,
      });
      continue;
    }
    if (isRuntimeScopedBinding(dep)) continue;
    if (validation && (dep === 'value' || indexedArrayBase(dep) === 'value') && bindsValidationValue(path, schema))
      continue;
    const resolved = canonicalizeSingleDependency(
      path,
      dep,
      rows,
      prefix,
      schema,
      projected ? hasTemplateField : Object.hasOwn,
    );
    // A bare validation name may be registered after compile. Compound expressions must bind.
    const named = validation && expression.node.type === AstNodeType.Identifier;
    if (allowUnresolved === false && named === false && resolvesDependency(resolved, schema) === false) {
      report({
        code: SchemaLintCode.UndefinedDependency,
        error: ErrorCode.CompileUndefinedIdentifier,
        path,
        message: `${expressionKinds[kind][0]} at "${path}" references undefined identifier "${dep}"`,
      });
    }
    expression.dependencies.push(resolved);
    if (bindings && dep.includes(ROW_WILDCARD) && dep.endsWith(ROW_WILDCARD) === false) {
      // Wildcards inherited from the current row are local bindings. Only an explicit
      // collection read can reach other rows' overrides.
      const suffix = PARENT_DEPENDENCY.exec(dep)?.[2] ?? dep;
      if (resolved.indexOf(ROW_WILDCARD) >= resolved.length - suffix.length) {
        expandOverrides(resolved, bindings);
      }
    }
    const source =
      indexedDependencySource(resolved, schema) ??
      (resolved.includes(ROW_WILDCARD) && dep.includes(ROW_WILDCARD) === false
        ? indexedArrayBase(resolved)
        : undefined);
    if (source !== undefined) expression.dependencies.push(source);
  }
}

interface TemplateBindings {
  readonly indices: Map<string, Set<number>>;
  readonly extra: string[];
}

function collectOverrideIndices(schema: WtSchema): Map<string, Set<number>> {
  const overrides = new Map<string, Set<number>>();
  for (const [path, field] of Object.entries(schema)) {
    if (!field?.rule && !field?.visibility && !field?.collection) continue;
    for (const row of rowSegments(path)) {
      const indices = overrides.get(row.collectionPath) ?? new Set<number>();
      indices.add(row.index);
      overrides.set(row.collectionPath, indices);
    }
  }
  return overrides;
}

function hasTemplateField(schema: Readonly<WtSchema>, key: string): boolean {
  return declaredField(key, schema) !== undefined;
}

// A root aggregate also reads template fields that have yet to materialize next to
// concrete overrides. Only rows with outgoing edges can add a cycle.
function expandOverrides(pattern: string, bindings: TemplateBindings): void {
  const start = pattern.indexOf(ROW_WILDCARD);
  if (start < 0) return;
  const root = pattern.slice(0, start);
  const indices = bindings.indices.get(root);
  if (indices === undefined) return;
  const tail = pattern.slice(start + ROW_WILDCARD.length);
  for (const index of indices) {
    const instance = `${root}[${index}]${tail}`;
    bindings.extra.push(instance);
    expandOverrides(instance, bindings);
  }
}

/** Resolve only referenced template rules, retaining the caller's concrete row indices. */
function templateSource(dep: string, fields: ReadonlyMap<string, AnalyzedField>): AnalyzedField | undefined {
  for (const row of templateRows(dep).reverse()) {
    if (fields.has(row.collectionPath) === false) continue;
    const tail = normalizeToWildcard(dep.slice(row.end + 1));
    return fields.get(`${row.collectionPath}[*].${tail}`);
  }
  return undefined;
}

/**
 * Compile throws from report on the first diagnostic. Lint collects them all. Validation references affect
 * invalidation, never calculation or visibility order.
 */
export function analyzeSchema(
  schema: WtSchema,
  parser: Parser,
  allowUnresolved: boolean,
  report: Report,
  registry: IFunctionRegistryView,
  positionBindings = false,
): SchemaAnalysis {
  if (typeof positionBindings !== 'boolean')
    report({
      code: SchemaLintCode.InvalidFieldMetadata,
      error: ErrorCode.CompileInvalidMetadata,
      path: '',
      reason: 'options',
      message: 'positionBindings must be a boolean.',
    });
  const fields = collectFields(schema, parser, report, registry);
  let declarations = schema;
  for (const [path, { field }] of fields) {
    if (path.includes(ROW_WILDCARD) === false) continue;
    if (declarations === schema) declarations = { ...schema };
    declarations[path] = field;
  }

  // An ancestor reference in a template must also reject a concrete override
  // at a slot that has no child rows yet.
  const positionOverrides = positionBindings ? new Set<string>() : undefined;
  if (positionOverrides) {
    for (const path of fields.keys()) {
      if (!path.endsWith('.position')) continue;
      for (const pattern of columnKeys(path)) positionOverrides.add(pattern);
    }
  }

  const graph = new DependencyGraph();
  const overrides = declarations === schema ? undefined : collectOverrideIndices(schema);
  const pending = new Set<string>();
  const columns = new WildcardColumns();
  if (overrides === undefined) {
    for (const path of Object.keys(schema)) {
      for (const key of columnKeys(path)) addColumnPath(columns, key, path);
    }
  }

  const register = (path: string, { rule, visibility, validations }: AnalyzedField, reportIssue: Report) => {
    const bindings: TemplateBindings | undefined =
      overrides && (rule || visibility) ? { indices: overrides, extra: [] } : undefined;
    if (rule)
      resolveExpression(
        path,
        FieldMetadataKey.Rule,
        rule,
        declarations,
        allowUnresolved,
        reportIssue,
        positionOverrides,
        bindings,
      );
    if (visibility)
      resolveExpression(
        path,
        FieldMetadataKey.Visibility,
        visibility,
        declarations,
        allowUnresolved,
        reportIssue,
        positionOverrides,
        bindings,
      );
    if (validations) {
      for (const validation of validations) {
        if (validation)
          resolveExpression(
            path,
            FieldMetadataKey.Validations,
            validation,
            declarations,
            allowUnresolved,
            reportIssue,
            positionOverrides,
          );
      }
    }
    const dependencies =
      rule && visibility
        ? rule.dependencies.concat(visibility.dependencies)
        : (rule?.dependencies ?? visibility?.dependencies);
    if (!dependencies?.length) return;
    const edges = bindings?.extra.length ? dependencies.concat(bindings.extra) : dependencies;
    graph.register(path, edges);
    if (bindings) {
      for (const dep of edges) {
        if (dep.includes('[') && fields.has(dep) === false) pending.add(dep);
      }
    } else if (columns.size > 0) {
      graph.wireWildcardEdgesForTarget(path, columns);
    }
  };
  for (const [path, field] of fields) register(path, field, report);
  // Set iteration visits newly referenced siblings once, including cyclic references.
  for (const dep of pending) {
    const source = templateSource(dep, fields);
    if (source?.rule || source?.visibility) {
      register(
        dep,
        {
          field: source.field,
          ...(source.rule ? { rule: { ...source.rule, dependencies: [] } } : {}),
          ...(source.visibility ? { visibility: { ...source.visibility, dependencies: [] } } : {}),
        },
        ignoreProjectedDiagnostic,
      );
    }
  }

  for (const cycle of graph.detectCycles()) {
    report({
      code: SchemaLintCode.CycleDetected,
      error: ErrorCode.CompileCycleDetected,
      path: cycle[0] ?? '',
      message: `Cycles detected: ${cycle.join(' -> ')}`,
    });
  }
  return { fields, positionBindings, graph: declarations === schema ? graph : undefined };
}
