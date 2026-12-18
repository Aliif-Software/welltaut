import { AstNodeType, SchemaLintCode } from '../constants';
import { isBuiltinEvaluator } from '../core/builtins';
import { resolveFieldPrecision } from '../core/engine-precision';
import {
  FunctionName,
  PrecisionMode,
  type WtField,
  type WtSchema,
  type IFunctionRegistryView,
} from '../core/model';
import { ROW_WILDCARD, normalizeToWildcard, wildcardMatcher } from '../core/path';
import { FunctionRegistry } from '../core/registry';
import { analyzeSchema } from '../core/schema-analyzer';
import { extractCalledFunctions } from '../graph/dependency-graph';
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
  readonly positionBindings?: boolean;
  readonly registry?: IFunctionRegistryView;
  readonly defaultPrecision?: PrecisionMode;
  readonly allowUnresolvedDependencies?: boolean;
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
  const { fields } = analyzeSchema(
    schema,
    parser,
    options?.allowUnresolvedDependencies === true,
    ({ code, path, message }) => issues.push({ severity: 'error', code, path, message }),
    registry,
    options?.positionBindings,
  );
  const referenced = new Set<string>();
  const precisionFields = new Map<string, PrecisionField>();
  for (const [path, { field, rule, visibility, validations }] of fields) {
    if (
      field.value !== undefined &&
      field.rule !== undefined &&
      !field.collection &&
      field.group !== true
    ) {
      issues.push({
        severity: 'warning',
        code: SchemaLintCode.RedundantFieldValue,
        path,
        message: `Field "${path}" defines both "value" and "rule". The rule overwrites the value at compile time.`,
      });
    }
    precisionFields.set(
      path,
      rule ? { field, rule: rule.node, dependencies: rule.dependencies } : { field },
    );
    const inspect = (expression: typeof rule, label: string): void => {
      if (expression === undefined) return;
      lintImpureCalls(expression.node, path, label, registry, issues);
      for (const dep of expression.dependencies) {
        referenced.add(dep);
        referenced.add(normalizeToWildcard(dep));
      }
    };
    inspect(rule, 'Rule');
    inspect(visibility, 'Visibility rule');
    validations?.forEach((validation, index) =>
      inspect(validation, `Validation rule #${index + 1}`),
    );
  }

  const decimalPaths = resolveDecimalLintPaths(precisionFields, options?.defaultPrecision);
  for (const [path, { rule }] of precisionFields) {
    if (rule) lintPrecisionRound(rule, path, decimalPaths.has(path), registry, issues);
  }

  for (const [path, { field }] of fields) {
    if (Object.hasOwn(schema, path) === false) continue;
    const isReferenced = referenced.has(path) || referenced.has(normalizeToWildcard(path));
    if (field.rule && !field.collection && field.group !== true && !isReferenced) {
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
    const wildcard = normalizeToWildcard(path);
    if (wildcard === path || path.includes(ROW_WILDCARD)) continue;
    const column = concreteColumns.get(wildcard) ?? [];
    column.push(path);
    concreteColumns.set(wildcard, column);
  }

  const reverseDependencies = new Map<string, Set<string>>();
  for (const [path, { field, dependencies }] of fields) {
    if (!dependencies || field.precision === PrecisionMode.Standard) continue;
    for (const dependency of dependencies) {
      const wildcard = normalizeToWildcard(dependency);
      const column = dependency.includes(ROW_WILDCARD) ? concreteColumns.get(wildcard) : undefined;
      const matcher = column && wildcard !== dependency ? wildcardMatcher(dependency) : null;
      const matches = matcher ? column?.filter(matcher) : column;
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
