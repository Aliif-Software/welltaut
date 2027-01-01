import { AstNodeType, EngineLimit, SchemaLintCode } from '../constants';
import { isBuiltinEvaluator } from '../core/builtins';
import { callsDecimal, resolveFieldPrecision } from '../core/engine-precision';
import { isValidEngineValue } from '../core/field-guards';
import { FunctionName, PrecisionMode, type WtField, type WtSchema, type IFunctionRegistryView } from '../core/model';
import { ROW_WILDCARD, normalizeToWildcard, wildcardMatcher } from '../core/path';
import { FunctionRegistry } from '../core/registry';
import { analyzeSchema } from '../core/schema-analyzer';
import { extractCalledFunctions } from '../graph/dependency-graph';
import type { ASTNode } from '../parser/ast';
import { Parser, hasOversizedLiteral } from '../parser/parser';
import type { DecimalOptions } from '../precision/big-decimal';
import { isDecimalInput } from '../precision/decimal-input';
import { parseNormalizedDecimal, validateDecimalOptions } from '../precision/decimal-lexeme';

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
  readonly decimal?: DecimalOptions;
}

interface LintExpression {
  readonly node: ASTNode;
  readonly dependencies: readonly string[];
  readonly label: string;
}

interface PrecisionField {
  readonly field: WtField;
  readonly rule?: ASTNode;
  readonly dependencies?: readonly string[];
  readonly extraExpressions: readonly LintExpression[];
}

/**
 * Static analysis for WellTaut schemas (no engine compile required for basic checks). Detects empty rules, unparseable
 * expressions, missing dependencies, dependency cycles, unused fields, and calls to functions declared with `pure:
 * false`.
 */
export function lintSchema(schema: WtSchema, options?: SchemaLintOptions): SchemaLintResult {
  const decimalOptions = options?.decimal !== undefined ? validateDecimalOptions(options.decimal) : undefined;
  const issues: SchemaLintIssue[] = [];
  const parser = new Parser();
  const registry: IFunctionRegistryView = options?.registry ?? FunctionRegistry.createWithBuiltins();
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
    if (field.value !== undefined && field.rule !== undefined && !field.collection && field.group !== true) {
      issues.push({
        severity: 'warning',
        code: SchemaLintCode.RedundantFieldValue,
        path,
        message: `Field "${path}" defines both "value" and "rule". The rule overwrites the value at compile time.`,
      });
    } else if (
      isDecimalInput(field, options?.defaultPrecision) &&
      field.value !== undefined &&
      isValidEngineValue(field.value)
    ) {
      if (field.value !== null) {
        const message =
          typeof field.value !== 'string'
            ? 'Decimal inputs require a decimal string or null'
            : (() => {
                const parsed = parseNormalizedDecimal(
                  field.value,
                  decimalOptions?.maxInputDigits,
                  decimalOptions?.maxScale,
                  decimalOptions?.maxExponent,
                );
                if (parsed === 'syntax') return 'Expected a decimal string';
                if (parsed === 'overflow') return 'Decimal value exceeds configured precision or scale limits';
                return undefined;
              })();
        if (message !== undefined) {
          issues.push({ severity: 'error', code: SchemaLintCode.InvalidDefaultValue, path, message });
        }
      }
    }
    const extraExpressions: LintExpression[] = [];
    const inspect = (expression: typeof rule, label: string, extra = false): void => {
      if (expression === undefined) return;
      if (extra) extraExpressions.push({ node: expression.node, dependencies: expression.dependencies, label });
      lintImpureCalls(expression.node, path, label, registry, issues);
      for (const dep of expression.dependencies) {
        referenced.add(dep);
        referenced.add(normalizeToWildcard(dep));
      }
    };
    inspect(rule, 'Rule');
    inspect(visibility, 'Visibility rule', true);
    validations?.forEach((validation, index) => inspect(validation, `Validation rule #${index + 1}`, true));
    precisionFields.set(path, {
      field,
      ...(rule ? { rule: rule.node, dependencies: rule.dependencies } : {}),
      extraExpressions,
    });
  }

  const { decimalPaths, concreteColumns } = resolveDecimalLintPaths(
    precisionFields,
    options?.defaultPrecision,
    registry,
  );
  for (const [path, { field, rule, extraExpressions }] of precisionFields) {
    const fieldDecimal = decimalPaths.has(path);
    if (rule) lintPrecisionRound(rule, path, fieldDecimal, registry, issues, 'Rule', decimalOptions?.maxScale);
    for (const expression of extraExpressions) {
      const decimal =
        fieldDecimal ||
        expression.dependencies.some((dep) =>
          resolveLintSources(dep, precisionFields, concreteColumns).some((source) => decimalPaths.has(source)),
        ) ||
        (field.precision !== PrecisionMode.Standard && callsDecimal(expression.node, registry));
      lintPrecisionRound(expression.node, path, decimal, registry, issues, expression.label, decimalOptions?.maxScale);
    }
  }

  for (const [path, { field }] of fields) {
    if (Object.hasOwn(schema, path) === false) continue;
    const isReferenced = referenced.has(path) || referenced.has(normalizeToWildcard(path));
    if (
      typeof field.rule === 'string' &&
      field.rule.trim() &&
      !field.collection &&
      field.group !== true &&
      !isReferenced
    ) {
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
  maxScale: number,
  exactContext = false,
): boolean {
  switch (node.type) {
    case AstNodeType.BinaryExpression: {
      const comparesExactly = ['==', '!=', '<', '<=', '>', '>='].includes(node.operator);
      return (
        (exactContext === false && node.operator === '/') ||
        hasImplicitDecimalDivision(node.left, registry, maxScale, exactContext || comparesExactly) ||
        hasImplicitDecimalDivision(node.right, registry, maxScale, exactContext || comparesExactly)
      );
    }
    case AstNodeType.CallExpression: {
      // Evaluating an argument for a custom callback materializes its decimal result.
      if (isBuiltinEvaluator(node.callee, registry.get(node.callee)?.evaluate) === false) {
        return node.args.some((arg) => hasImplicitDecimalDivision(arg, registry, maxScale));
      }
      if (!exactContext && node.callee === FunctionName.Power) {
        let exponent = node.args[1];
        const negative = exponent?.type === AstNodeType.UnaryExpression && exponent.operator === '-';
        if (exponent?.type === AstNodeType.UnaryExpression && exponent.operator === '-') exponent = exponent.argument;
        if (exponent?.type !== AstNodeType.Literal || typeof exponent.value !== 'number') return true;
        const n = negative ? -exponent.value : exponent.value;
        if (n === 0) return false;
        if (!Number.isInteger(n)) return true;
        let base = node.args[0];
        while (base?.type === AstNodeType.UnaryExpression && base.operator === '-') base = base.argument;
        const wrapped =
          base?.type === AstNodeType.CallExpression &&
          base.callee === FunctionName.Decimal &&
          base.args.length === 1 &&
          isBuiltinEvaluator(base.callee, registry.get(base.callee)?.evaluate);
        if (
          base?.type === AstNodeType.CallExpression &&
          base.callee === FunctionName.Decimal &&
          base.args.length === 1 &&
          isBuiltinEvaluator(base.callee, registry.get(base.callee)?.evaluate)
        ) {
          base = base.args[0];
        }
        if (base?.type !== AstNodeType.Literal || (!wrapped && typeof base.value !== 'number')) return n < 0;
        const rawBase = typeof base.value === 'string' ? base.value : (base.raw ?? String(base.value));
        const x = parseNormalizedDecimal(rawBase, undefined, maxScale);
        if (typeof x === 'object') {
          if (n > 0) return x.scale * n > maxScale;
          let c = BigInt(x.coefficient);
          if (c === 0n) return false;
          let scale = 0;
          for (const factor of [2n, 5n]) {
            let count = 0;
            while (c % factor === 0n) {
              count += 1;
              c /= factor;
            }
            scale = Math.max(scale, count - x.scale);
          }
          return c !== 1n || -n * scale > maxScale;
        }
        return n < 0;
      }
      if (node.callee === FunctionName.Sqrt || (exactContext === false && node.callee === FunctionName.Avg)) {
        return true;
      }
      const exactArguments =
        node.callee === FunctionName.Contains ||
        node.callee === FunctionName.IsNull ||
        (exactContext && RATIONAL_PRESERVING_CALLS.has(node.callee));
      const explicitRounding =
        node.callee === FunctionName.Round || node.callee === FunctionName.Floor || node.callee === FunctionName.Ceil;
      return node.args.some((arg, index) => {
        if (
          explicitRounding &&
          index === 0 &&
          arg.type === AstNodeType.CallExpression &&
          arg.callee === FunctionName.Sqrt &&
          arg.args.length === 1 &&
          isBuiltinEvaluator(arg.callee, registry.get(arg.callee)?.evaluate)
        ) {
          return arg.args.some((operand) => hasImplicitDecimalDivision(operand, registry, maxScale, true));
        }
        return hasImplicitDecimalDivision(arg, registry, maxScale, exactArguments || (index === 0 && explicitRounding));
      });
    }
    case AstNodeType.UnaryExpression:
      return hasImplicitDecimalDivision(node.argument, registry, maxScale, exactContext);
    case AstNodeType.ConditionalExpression:
      return (
        hasImplicitDecimalDivision(node.test, registry, maxScale, exactContext) ||
        hasImplicitDecimalDivision(node.consequent, registry, maxScale, exactContext) ||
        hasImplicitDecimalDivision(node.alternate, registry, maxScale, exactContext)
      );
    case AstNodeType.MemberExpression:
    case AstNodeType.IndexExpression:
    case AstNodeType.WildcardExpression:
      return hasImplicitDecimalDivision(node.object, registry, maxScale, exactContext);
    default:
      return false;
  }
}

function resolveLintSources(
  dependency: string,
  fields: ReadonlyMap<string, PrecisionField>,
  concreteColumns: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  const wildcard = normalizeToWildcard(dependency);
  const column = dependency.includes(ROW_WILDCARD) ? concreteColumns.get(wildcard) : undefined;
  const matcher = column && wildcard !== dependency ? wildcardMatcher(dependency) : null;
  const matches = matcher ? column?.filter(matcher) : column;
  // A template may promote an aggregate as soon as its first matching row is added.
  return matches?.length
    ? dependency === wildcard && fields.has(wildcard)
      ? [...matches, wildcard]
      : matches
    : [fields.has(dependency) ? dependency : wildcard];
}

function resolveDecimalLintPaths(
  fields: ReadonlyMap<string, PrecisionField>,
  defaultPrecision: PrecisionMode | undefined,
  registry: IFunctionRegistryView,
): { readonly decimalPaths: ReadonlySet<string>; readonly concreteColumns: ReadonlyMap<string, readonly string[]> } {
  const concreteColumns = new Map<string, string[]>();
  const decimalPaths = new Set<string>();
  for (const [path, { field, rule }] of fields) {
    if (
      resolveFieldPrecision(field, defaultPrecision) === PrecisionMode.Decimal ||
      (field.precision === undefined && rule && callsDecimal(rule, registry))
    ) {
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
      for (const source of resolveLintSources(dependency, fields, concreteColumns)) {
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
  return { decimalPaths, concreteColumns };
}

function lintPrecisionRound(
  ast: ASTNode,
  path: string,
  decimal: boolean,
  registry: IFunctionRegistryView,
  issues: SchemaLintIssue[],
  expressionKind: string,
  maxScale: number = EngineLimit.MaxDecimalScale,
): void {
  if (!decimal && hasOversizedLiteral(ast)) {
    issues.push({
      severity: 'error',
      code: 'EVAL_NUMERIC_OVERFLOW',
      path,
      message: 'Numeric literal exceeds Standard range',
    });
    return;
  }
  if (decimal) {
    if (hasImplicitDecimalDivision(ast, registry, maxScale)) {
      issues.push({
        severity: 'warning',
        code: SchemaLintCode.UnroundedDecimalDivision,
        path,
        message: `${expressionKind} at "${path}" uses a decimal operation that rounds at the configured division scale`,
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
      message: `${expressionKind} at "${path}" calls "${FunctionName.Round}" without PrecisionMode.Decimal; set field.precision or EngineOptions.defaultPrecision to PrecisionMode.Decimal to avoid IEEE-754 drift`,
    });
  }
}
