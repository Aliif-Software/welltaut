import { AstNodeType, SchemaLintCode, ValidationRuleName } from '../constants';
import { isBuiltinEvaluator } from '../core/builtins';
import { itemPrefixForPath, normalizeWildcardPath, rowIndices } from '../core/collection-template';
import { resolveFieldPrecision } from '../core/engine-evaluation';
import {
  FunctionName,
  PrecisionMode,
  type WtField,
  type WtSchema,
  type IFunctionRegistryView,
} from '../core/model';
import { FunctionRegistry } from '../core/registry';
import {
  canonicalizeSingleDependency,
  hasForbiddenProtoSegment,
  indexedArrayBase,
  indexedDependencySource,
  isRuntimeScopedBinding,
  invalidParentAlias,
  invalidRootParentBinding,
  invalidRowIndexBinding,
  PARENT_DEPENDENCY,
  resolveDependencyInSchema,
} from '../core/schema-validator';
import {
  DependencyGraph,
  extractCalledFunctions,
  extractDependencies,
  wildcardPatternToRegex,
} from '../graph/dependency-graph';
import type { ASTNode } from '../parser/ast';
import { Parser } from '../parser/parser';

export type SchemaLintSeverity = 'error' | 'warning' | 'info';

export interface SchemaLintIssue {
  severity: SchemaLintSeverity;
  code: SchemaLintCode | string;
  path?: string;
  message: string;
}

export interface SchemaLintResult {
  ok: boolean;
  issues: SchemaLintIssue[];
}

export interface SchemaLintOptions {
  readonly registry?: IFunctionRegistryView;
  readonly defaultPrecision?: PrecisionMode;
}

interface PrecisionField {
  readonly field: WtField;
  readonly rule?: ASTNode;
  readonly dependencies?: readonly string[];
}

/**
 * Static analysis for WellTaut schemas (no engine compile required for basic checks). Detects empty
 * rules, unparseable expressions, missing dependencies, dependency cycles, unused fields, and calls
 * to functions declared with `pure: false`.
 */
export function lintSchema(schema: WtSchema, options?: SchemaLintOptions): SchemaLintResult {
  const issues: SchemaLintIssue[] = [];
  const parser = new Parser();
  const registry: IFunctionRegistryView =
    options?.registry ?? FunctionRegistry.createWithBuiltins();
  const dependencyGraph = new DependencyGraph();
  const fieldPaths = new Set(Object.keys(schema));
  const referenced = new Set<string>();
  const precisionFields = new Map<string, PrecisionField>();

  const visitedItemSchemas = new Set<object>();
  for (const [path, field] of Object.entries(schema)) {
    lintField(
      path,
      field,
      parser,
      registry,
      dependencyGraph,
      fieldPaths,
      referenced,
      issues,
      schema,
      precisionFields,
      visitedItemSchemas,
    );
  }

  const decimalPaths = resolveDecimalLintPaths(precisionFields, options?.defaultPrecision);
  for (const [path, { rule }] of precisionFields) {
    if (rule) lintPrecisionRound(rule, path, decimalPaths.has(path), registry, issues);
  }

  // Expand dynamic wildcard edges for concrete collection paths so wildcard cycles are caught.
  for (const path of fieldPaths) {
    if (!path.includes('[')) continue;
    const normalized = normalizeWildcardPath(path);
    if (normalized !== path) {
      dependencyGraph.addWildcardEdge(normalized, path);
    }
  }

  const cycles = dependencyGraph.detectCycles();
  for (const cycle of cycles) {
    issues.push({
      severity: 'error',
      code: SchemaLintCode.CycleDetected,
      ...(cycle[0] ? { path: cycle[0] } : {}),
      message: `Dependency cycle detected: ${cycle.join(' -> ')}`,
    });
  }

  for (const path of fieldPaths) {
    const field = schema[path];
    if (!field) continue;
    const isInput = field.value !== undefined && !field.rule;
    const isCollection = !!field.collection;
    const isGroup = field.group === true;
    const normalized = normalizeWildcardPath(path);
    const isReferenced = referenced.has(path) || referenced.has(normalized);
    if (!isInput && !isCollection && !isGroup && !isReferenced && field.rule) {
      issues.push({
        severity: 'info',
        code: SchemaLintCode.UnusedComputed,
        path,
        message: `Computed field "${path}" is not referenced by other rules`,
      });
    }
  }

  const ok = !issues.some((i) => i.severity === 'error');
  return { ok, issues };
}

function lintRuntimeBinding(dep: string, path: string, issues: SchemaLintIssue[]): boolean {
  if (!isRuntimeScopedBinding(dep)) return false;
  if (invalidRowIndexBinding(dep, path)) {
    issues.push({
      severity: 'error',
      code: SchemaLintCode.UndefinedDependency,
      path,
      message: `Row index "${dep}" is out of scope at "${path}"`,
    });
  }
  return true;
}

function lintImpureCalls(
  ast: ASTNode,
  path: string,
  expressionKind: string,
  registry: IFunctionRegistryView,
  issues: SchemaLintIssue[],
): void {
  // extractCalledFunctions deduplicates by callee name within one AST.
  for (const callee of extractCalledFunctions(ast)) {
    const def = registry.get(callee);
    if (def?.pure === false) {
      issues.push({
        severity: 'warning',
        code: SchemaLintCode.ImpureFunctionCall,
        path,
        message: `${expressionKind} at "${path}" calls impure function "${callee}"`,
      });
    }
  }
}

const RATIONAL_PRESERVING_CALLS = new Set<string>([
  FunctionName.If,
  FunctionName.Coalesce,
  FunctionName.Abs,
  FunctionName.Avg,
  FunctionName.Sum,
  FunctionName.SumIf,
  FunctionName.Min,
  FunctionName.Max,
  FunctionName.Mod,
  FunctionName.Power,
]);

function hasImplicitDecimalDivision(
  node: ASTNode,
  registry: IFunctionRegistryView,
  exactContext = false,
): boolean {
  switch (node.type) {
    case AstNodeType.BinaryExpression: {
      const comparesExactly = ['==', '!=', '<', '<=', '>', '>='].includes(node.operator);
      return (
        (exactContext === false && node.operator === '/') ||
        hasImplicitDecimalDivision(node.left, registry, exactContext || comparesExactly) ||
        hasImplicitDecimalDivision(node.right, registry, exactContext || comparesExactly)
      );
    }
    case AstNodeType.CallExpression: {
      // Evaluating an argument for a custom callback materializes its decimal result.
      if (isBuiltinEvaluator(node.callee, registry.get(node.callee)?.evaluate) === false) {
        return node.args.some((arg) => hasImplicitDecimalDivision(arg, registry));
      }
      const exponent = node.args[1];
      if (
        exactContext === false &&
        node.callee === FunctionName.Power &&
        (exponent?.type !== AstNodeType.Literal ||
          typeof exponent.value !== 'number' ||
          exponent.value < 0)
      ) {
        return true;
      }
      if (
        node.callee === FunctionName.Sqrt ||
        (exactContext === false && node.callee === FunctionName.Avg)
      ) {
        return true;
      }
      const exactArguments =
        node.callee === FunctionName.Contains ||
        node.callee === FunctionName.IsNull ||
        (exactContext && RATIONAL_PRESERVING_CALLS.has(node.callee));
      const explicitRounding =
        node.callee === FunctionName.Round ||
        node.callee === FunctionName.Floor ||
        node.callee === FunctionName.Ceil;
      return node.args.some((arg, index) => {
        if (
          explicitRounding &&
          index === 0 &&
          arg.type === AstNodeType.CallExpression &&
          arg.callee === FunctionName.Sqrt &&
          arg.args.length === 1 &&
          isBuiltinEvaluator(arg.callee, registry.get(arg.callee)?.evaluate)
        ) {
          return arg.args.some((operand) => hasImplicitDecimalDivision(operand, registry, true));
        }
        return hasImplicitDecimalDivision(
          arg,
          registry,
          exactArguments || (index === 0 && explicitRounding),
        );
      });
    }
    case AstNodeType.UnaryExpression:
      return hasImplicitDecimalDivision(node.argument, registry, exactContext);
    case AstNodeType.ConditionalExpression:
      return (
        hasImplicitDecimalDivision(node.test, registry, exactContext) ||
        hasImplicitDecimalDivision(node.consequent, registry, exactContext) ||
        hasImplicitDecimalDivision(node.alternate, registry, exactContext)
      );
    case AstNodeType.MemberExpression:
    case AstNodeType.IndexExpression:
    case AstNodeType.WildcardExpression:
      return hasImplicitDecimalDivision(node.object, registry, exactContext);
    default:
      return false;
  }
}

function resolveDecimalLintPaths(
  fields: ReadonlyMap<string, PrecisionField>,
  defaultPrecision: PrecisionMode | undefined,
): ReadonlySet<string> {
  const concreteColumns = new Map<string, string[]>();
  const decimalPaths = new Set<string>();
  for (const [path, { field }] of fields) {
    if (resolveFieldPrecision(field, defaultPrecision) === PrecisionMode.Decimal) {
      decimalPaths.add(path);
    }
    const wildcard = normalizeWildcardPath(path);
    if (wildcard === path || path.includes('[*]')) continue;
    const column = concreteColumns.get(wildcard) ?? [];
    column.push(path);
    concreteColumns.set(wildcard, column);
  }

  const reverseDependencies = new Map<string, Set<string>>();
  for (const [path, { field, dependencies }] of fields) {
    if (!dependencies || field.precision === PrecisionMode.Standard) continue;
    for (const dependency of dependencies) {
      const wildcard = normalizeWildcardPath(dependency);
      const column = dependency.includes('[*]') ? concreteColumns.get(wildcard) : undefined;
      const matcher = column && wildcard !== dependency ? wildcardPatternToRegex(dependency) : null;
      const matches = matcher ? column?.filter((row) => matcher.test(row)) : column;
      // A template may promote an aggregate as soon as its first matching row is added.
      const sources = matches?.length ? matches : [fields.has(dependency) ? dependency : wildcard];
      for (const source of sources) {
        const dependents = reverseDependencies.get(source) ?? new Set<string>();
        dependents.add(path);
        reverseDependencies.set(source, dependents);
      }
    }
  }

  // Iterating the growing set visits each promoted field once, even when a schema has a cycle.
  for (const path of decimalPaths) {
    for (const dependent of reverseDependencies.get(path) ?? []) decimalPaths.add(dependent);
  }
  return decimalPaths;
}

function lintPrecisionRound(
  ast: ASTNode,
  path: string,
  decimal: boolean,
  registry: IFunctionRegistryView,
  issues: SchemaLintIssue[],
): void {
  if (decimal) {
    if (hasImplicitDecimalDivision(ast, registry)) {
      issues.push({
        severity: 'warning',
        code: SchemaLintCode.UnroundedDecimalDivision,
        path,
        message: `Rule at "${path}" uses a decimal operation that rounds at the configured division scale`,
      });
    }
    return;
  }
  if (
    extractCalledFunctions(ast).includes(FunctionName.Round) &&
    isBuiltinEvaluator(FunctionName.Round, registry.get(FunctionName.Round)?.evaluate)
  ) {
    issues.push({
      severity: 'warning',
      code: SchemaLintCode.NonDecimalRound,
      path,
      message: `Rule at "${path}" calls "${FunctionName.Round}" without PrecisionMode.Decimal; set field.precision or EngineOptions.defaultPrecision to PrecisionMode.Decimal to avoid IEEE-754 drift`,
    });
  }
}

function lintExpressionDependencies(params: {
  readonly path: string;
  readonly expressionKind: 'Rule' | 'Visibility rule';
  readonly deps: readonly string[];
  readonly schema: WtSchema;
  readonly fieldPaths: Set<string>;
  readonly referenced: Set<string>;
  readonly allDeps: string[];
  readonly issues: SchemaLintIssue[];
}): void {
  const { path, expressionKind, deps, schema, fieldPaths, referenced, allDeps, issues } = params;
  const indices = rowIndices(path);
  const itemPrefix = itemPrefixForPath(path, indices);

  for (const dep of deps) {
    if (lintRuntimeBinding(dep, path, issues)) continue;
    if (invalidParentAlias(dep) || invalidRootParentBinding(dep, path)) {
      issues.push({
        severity: 'error',
        code: SchemaLintCode.UndefinedDependency,
        path,
        message: `${expressionKind} at "${path}" references undefined identifier "${dep}"`,
      });
      continue;
    }
    const resolvedDep = canonicalizeSingleDependency(path, dep, indices, itemPrefix, schema);
    recordDependency(allDeps, referenced, resolvedDep);
    const source = indexedDependencySource(resolvedDep, schema);
    if (source !== undefined) recordDependency(allDeps, referenced, source);
    if (!resolvesDependency(resolvedDep, schema, fieldPaths)) {
      issues.push({
        severity: 'error',
        code: SchemaLintCode.UndefinedDependency,
        path,
        message: `${expressionKind} at "${path}" references undefined identifier "${dep}"`,
      });
    }
  }
}

function recordDependency(deps: string[], referenced: Set<string>, path: string): void {
  deps.push(path);
  markReferenced(referenced, path);
}

function markReferenced(referenced: Set<string>, path: string): void {
  referenced.add(path);
  referenced.add(normalizeWildcardPath(path));
}

function indexedLintSource(dep: string, resolved: string, schema: WtSchema): string | undefined {
  // Item templates use wildcard row paths even for relative array references.
  return (
    indexedDependencySource(resolved, schema) ??
    (resolved.includes('[*]') && !dep.includes('[*]') ? indexedArrayBase(resolved) : undefined)
  );
}

function lintFieldStructure(path: string, field: WtField, issues: SchemaLintIssue[]): void {
  if (hasForbiddenProtoSegment(path)) {
    issues.push({
      severity: 'error',
      code: SchemaLintCode.ForbiddenProtoSegment,
      path,
      message: `Forbidden prototype key in field path "${path}"`,
    });
  }
  if (field.group === true && (field.value !== undefined || field.rule !== undefined)) {
    issues.push({
      severity: 'error',
      code: SchemaLintCode.InvalidGroupField,
      path,
      message: `Group field "${path}" cannot define "value" or "rule"`,
    });
    return;
  }
  if (field.collection && (field.value !== undefined || field.rule !== undefined)) {
    issues.push({
      severity: 'error',
      code: SchemaLintCode.InvalidCollectionField,
      path,
      message: `Collection field "${path}" cannot define "value" or "rule"`,
    });
    return;
  }
  if (field.value !== undefined && field.rule !== undefined) {
    issues.push({
      severity: 'warning',
      code: SchemaLintCode.RedundantFieldValue,
      path,
      message: `Field "${path}" defines both "value" and "rule"; "rule" overwrites "value" at compile time`,
    });
  }
}

function lintField(
  path: string,
  field: WtField,
  parser: Parser,
  registry: IFunctionRegistryView,
  dependencyGraph: DependencyGraph,
  fieldPaths: Set<string>,
  referenced: Set<string>,
  issues: SchemaLintIssue[],
  schema: WtSchema,
  precisionFields: Map<string, PrecisionField>,
  visitedItemSchemas: Set<object>,
): void {
  const allDeps: string[] = [];
  precisionFields.set(path, { field });
  lintFieldStructure(path, field, issues);

  if (field.rule !== undefined) {
    if (field.rule.trim() === '') {
      issues.push({
        severity: 'error',
        code: SchemaLintCode.EmptyRule,
        path,
        message: `Empty rule at "${path}"`,
      });
    } else {
      const parseResult = parser.parse(field.rule);
      if (!parseResult.ok) {
        issues.push({
          severity: 'error',
          code: SchemaLintCode.InvalidRuleSyntax,
          path,
          message: `Invalid rule at "${path}": ${parseResult.error.message}`,
        });
      } else {
        lintImpureCalls(parseResult.node, path, 'Rule', registry, issues);
        lintExpressionDependencies({
          path,
          expressionKind: 'Rule',
          deps: extractDependencies(parseResult.node),
          schema,
          fieldPaths,
          referenced,
          allDeps,
          issues,
        });
        precisionFields.set(path, { field, rule: parseResult.node, dependencies: [...allDeps] });
      }
    }
  }

  if (field.visibility?.rule !== undefined) {
    if (field.visibility.rule.trim() === '') {
      issues.push({
        severity: 'error',
        code: SchemaLintCode.EmptyVisibility,
        path,
        message: `Empty visibility rule at "${path}"`,
      });
    } else {
      const parseResult = parser.parse(field.visibility.rule);
      if (!parseResult.ok) {
        issues.push({
          severity: 'error',
          code: SchemaLintCode.InvalidVisibilitySyntax,
          path,
          message: `Invalid visibility at "${path}": ${parseResult.error.message}`,
        });
      } else {
        lintImpureCalls(parseResult.node, path, 'Visibility rule', registry, issues);
        lintExpressionDependencies({
          path,
          expressionKind: 'Visibility rule',
          deps: extractDependencies(parseResult.node),
          schema,
          fieldPaths,
          referenced,
          allDeps,
          issues,
        });
      }
    }
  }

  dependencyGraph.register(path, allDeps);
  lintValidations(path, field, parser, registry, issues, referenced, schema);

  if (field.collection?.itemSchema) {
    const ancestorSchemas: Array<{
      readonly prefix: string;
      readonly fields: Record<string, WtField>;
    }> = [];
    for (const match of rowIndices(path)) {
      if (match.index === undefined) continue;
      const collectionRoot = path.slice(0, match.index);
      const normalizedRoot = normalizeWildcardPath(collectionRoot);
      const directFields = Object.hasOwn(schema, collectionRoot)
        ? schema[collectionRoot]?.collection?.itemSchema
        : undefined;
      const rootFields =
        directFields ??
        (Object.hasOwn(schema, normalizedRoot)
          ? schema[normalizedRoot]?.collection?.itemSchema
          : undefined);
      const nestedFromPrev =
        rootFields ??
        (() => {
          const prev = ancestorSchemas[ancestorSchemas.length - 1];
          if (!prev) return undefined;
          const relPrefix = `${prev.prefix}.`;
          if (!collectionRoot.startsWith(relPrefix)) return undefined;
          const relName = collectionRoot.slice(relPrefix.length);
          return Object.hasOwn(prev.fields, relName)
            ? prev.fields[relName]?.collection?.itemSchema
            : undefined;
        })();
      if (nestedFromPrev) {
        ancestorSchemas.push({
          prefix: path.slice(0, match.index + match[0].length),
          fields: nestedFromPrev,
        });
      }
    }
    lintCollectionItemSchema({
      collectionPath: path,
      itemSchema: field.collection.itemSchema,
      ancestorSchemas,
      rootSchema: schema,
      fieldPaths,
      referenced,
      dependencyGraph,
      parser,
      registry,
      issues,
      precisionFields,
      visited: visitedItemSchemas,
    });
  }
}

function resolveItemSchemaDep(params: {
  readonly dep: string;
  readonly collectionPath: string;
  readonly itemSchema: Record<string, WtField>;
  readonly ancestorSchemas: ReadonlyArray<{
    readonly prefix: string;
    readonly fields: Record<string, WtField>;
  }>;
  readonly rootSchema: WtSchema;
  readonly fieldPaths: Set<string>;
}): string | null {
  const { dep, collectionPath, itemSchema, ancestorSchemas, rootSchema, fieldPaths } = params;
  if (invalidParentAlias(dep)) return null;
  const parentMatch = dep.match(PARENT_DEPENDENCY);
  if (parentMatch?.[2]) {
    const level = parentMatch[1] ? Number(parentMatch[1]) : 1;
    const ancestor = ancestorSchemas[ancestorSchemas.length - level];
    const tail = parentMatch[2];
    if (!ancestor) return resolvesDependency(tail, rootSchema, fieldPaths) ? tail : null;
    if (resolveDependencyInSchema(tail, ancestor.fields)) {
      return `${ancestor.prefix}.${tail}`;
    }
    return null;
  }

  if (Object.hasOwn(itemSchema, dep) || resolveDependencyInSchema(dep, itemSchema)) {
    return `${collectionPath}[*].${dep}`;
  }
  if (resolvesDependency(dep, rootSchema, fieldPaths)) {
    return dep;
  }
  return null;
}

function lintCollectionItemSchema(params: {
  readonly collectionPath: string;
  readonly itemSchema: Record<string, WtField>;
  readonly ancestorSchemas: ReadonlyArray<{
    readonly prefix: string;
    readonly fields: Record<string, WtField>;
  }>;
  readonly rootSchema: WtSchema;
  readonly fieldPaths: Set<string>;
  readonly referenced: Set<string>;
  readonly dependencyGraph: DependencyGraph;
  readonly parser: Parser;
  readonly registry: IFunctionRegistryView;
  readonly issues: SchemaLintIssue[];
  readonly precisionFields: Map<string, PrecisionField>;
  readonly visited: Set<object>;
}): void {
  const {
    collectionPath,
    itemSchema,
    ancestorSchemas,
    rootSchema,
    fieldPaths,
    referenced,
    dependencyGraph,
    parser,
    registry,
    issues,
    precisionFields,
    visited,
  } = params;
  if (visited.has(itemSchema)) return;
  visited.add(itemSchema);

  const resolveDep = (dep: string): string | null =>
    resolveItemSchemaDep({
      dep,
      collectionPath,
      itemSchema,
      ancestorSchemas,
      rootSchema,
      fieldPaths,
    });

  try {
    for (const [itemKey, itemField] of Object.entries(itemSchema)) {
      const itemPath = `${collectionPath}[*].${itemKey}`;
      const itemDeps: string[] = [];
      precisionFields.set(itemPath, { field: itemField });
      lintFieldStructure(itemPath, itemField, issues);

      const recordItemExprDeps = (
        ast: ASTNode,
        expressionKind: 'Rule' | 'Visibility rule',
      ): void => {
        for (const dep of extractDependencies(ast)) {
          if (lintRuntimeBinding(dep, itemPath, issues)) continue;
          const resolved = resolveDep(dep);
          if (resolved === null) {
            issues.push({
              severity: 'error',
              code: SchemaLintCode.UndefinedDependency,
              path: itemPath,
              message: `${expressionKind} at "${itemPath}" references undefined identifier "${dep}"`,
            });
            continue;
          }
          recordDependency(itemDeps, referenced, resolved);
          const source = indexedLintSource(dep, resolved, rootSchema);
          if (source !== undefined) recordDependency(itemDeps, referenced, source);
        }
      };

      if (itemField.rule !== undefined) {
        if (itemField.rule.trim() === '') {
          issues.push({
            severity: 'error',
            code: SchemaLintCode.EmptyRule,
            path: itemPath,
            message: `Empty rule on collection item field "${itemKey}"`,
          });
        } else {
          const parseResult = parser.parse(itemField.rule);
          if (!parseResult.ok) {
            issues.push({
              severity: 'error',
              code: SchemaLintCode.InvalidRuleSyntax,
              path: itemPath,
              message: `Invalid rule at "${itemPath}": ${parseResult.error.message}`,
            });
          } else {
            lintImpureCalls(parseResult.node, itemPath, 'Rule', registry, issues);
            recordItemExprDeps(parseResult.node, 'Rule');
            precisionFields.set(itemPath, {
              field: itemField,
              rule: parseResult.node,
              dependencies: [...itemDeps],
            });
          }
        }
      }

      if (itemField.visibility?.rule !== undefined) {
        if (itemField.visibility.rule.trim() === '') {
          issues.push({
            severity: 'error',
            code: SchemaLintCode.EmptyVisibility,
            path: itemPath,
            message: `Empty visibility rule at "${itemPath}"`,
          });
        } else {
          const parseResult = parser.parse(itemField.visibility.rule);
          if (!parseResult.ok) {
            issues.push({
              severity: 'error',
              code: SchemaLintCode.InvalidVisibilitySyntax,
              path: itemPath,
              message: `Invalid visibility at "${itemPath}": ${parseResult.error.message}`,
            });
          } else {
            lintImpureCalls(parseResult.node, itemPath, 'Visibility rule', registry, issues);
            recordItemExprDeps(parseResult.node, 'Visibility rule');
          }
        }
      }

      if (itemDeps.length > 0) {
        dependencyGraph.register(itemPath, itemDeps);
      }

      lintValidations(
        itemPath,
        itemField,
        parser,
        registry,
        issues,
        referenced,
        rootSchema,
        resolveDep,
      );

      if (itemField.collection?.itemSchema) {
        lintCollectionItemSchema({
          collectionPath: itemPath,
          itemSchema: itemField.collection.itemSchema,
          ancestorSchemas: [
            ...ancestorSchemas,
            { prefix: `${collectionPath}[*]`, fields: itemSchema },
          ],
          rootSchema,
          fieldPaths,
          referenced,
          dependencyGraph,
          parser,
          registry,
          issues,
          precisionFields,
          visited,
        });
      }
    }
  } finally {
    visited.delete(itemSchema);
  }
}

function lintValidations(
  path: string,
  field: WtField,
  parser: Parser,
  registry: IFunctionRegistryView,
  issues: SchemaLintIssue[],
  referenced: Set<string>,
  schema: WtSchema,
  resolveScopedDep?: (dep: string) => string | null,
): void {
  if (!field.validations) return;
  const indices = rowIndices(path);
  const itemPrefix = itemPrefixForPath(path, indices);
  for (let index = 0; index < field.validations.length; index += 1) {
    const v = field.validations[index];
    if (!v) continue;
    const trimmed = v.rule.trim();
    if (
      trimmed === ValidationRuleName.Required ||
      trimmed === ValidationRuleName.RequiredTrue ||
      trimmed === ValidationRuleName.Email
    ) {
      continue;
    }
    if (trimmed === '') {
      issues.push({
        severity: 'error',
        code: SchemaLintCode.EmptyValidation,
        path,
        message: `Empty validation rule at "${path}"`,
      });
      continue;
    }
    const parseResult = parser.parse(v.rule);
    if (!parseResult.ok) {
      issues.push({
        severity: 'error',
        code: SchemaLintCode.InvalidValidationSyntax,
        path,
        message: `Invalid validation at "${path}": ${parseResult.error.message}`,
      });
    } else {
      lintImpureCalls(parseResult.node, path, `Validation rule #${index + 1}`, registry, issues);
      for (const dep of extractDependencies(parseResult.node)) {
        if (lintRuntimeBinding(dep, path, issues)) continue;
        if (invalidParentAlias(dep) || invalidRootParentBinding(dep, path)) {
          issues.push({
            severity: 'error',
            code: SchemaLintCode.UndefinedDependency,
            path,
            message: `Invalid parent alias "${dep}" in validation at "${path}"`,
          });
          continue;
        }
        if (dep === 'value' && !Object.hasOwn(schema, 'value')) continue;
        const resolved = resolveScopedDep
          ? resolveScopedDep(dep)
          : canonicalizeSingleDependency(path, dep, indices, itemPrefix, schema);
        if (resolved === null) continue;
        markReferenced(referenced, resolved);
        const source = indexedLintSource(dep, resolved, schema);
        if (source !== undefined) markReferenced(referenced, source);
      }
    }
  }
}

function resolvesDependency(dep: string, schema: WtSchema, fieldPaths: Set<string>): boolean {
  if (fieldPaths.has(dep)) return true;
  const normalized = normalizeWildcardPath(dep);
  if (fieldPaths.has(normalized)) return true;
  return resolveDependencyInSchema(dep, schema);
}
