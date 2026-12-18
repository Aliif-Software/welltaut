import { AstNodeType, ErrorCode, RoundingMode } from '../constants';
import { countValues, createElementIterationScope, isBuiltinEvaluator } from '../core/builtins';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  PrecisionMode,
  type EvalError,
  type EvalResult,
  type EvalRuntimeContext,
  type EngineValue,
  type DecimalShape,
  type IFunctionRegistryView,
  type ValueNode,
} from '../core/model';
import { compareWildcardPaths, selectedWildcard } from '../core/path';
import type { PatternCache } from '../core/pattern-cache';
import { matchPattern } from '../core/pattern-engine';
import { createEvalRuntimeContext } from '../core/runtime-clock';
import { cloneValue } from '../core/transaction';
import { wildcardMatcher } from '../graph/dependency-graph';
import {
  BigDecimal,
  DecimalArithmetic,
  DecimalError,
  isExactNumeric,
  type DecimalOptions,
  type ExactNumeric,
} from '../precision/big-decimal';
import { decodeValue, encodeValue, type RuntimeValue } from '../precision/decimal-value';
import { PrecisionPolicy, type IPrecisionPolicy } from '../precision/precision-policy';
import type {
  ASTNode,
  LiteralNode,
  IdentifierNode,
  UnaryExpressionNode,
  BinaryExpressionNode,
  MemberExpressionNode,
  IndexExpressionNode,
  WildcardExpressionNode,
  CallExpressionNode,
  ConditionalExpressionNode,
} from './ast';

// Only engine-owned evaluators receive a cache. No callback or shared
// registry can retain cache access through a public runtime context.
const patternCaches = new WeakMap<Evaluator, PatternCache>();
const failureOperandNames = new WeakMap<EvalError, readonly string[]>();

function simpleOperandRef(node: ASTNode): string | null {
  const tokens: string[] = [];
  let current: ASTNode = node;
  while (true) {
    if (current.type === AstNodeType.MemberExpression) {
      tokens.unshift(`.${current.property}`);
      current = current.object;
    } else if (current.type === AstNodeType.IndexExpression) {
      tokens.unshift(`[${current.index}]`);
      current = current.object;
    } else if (current.type === AstNodeType.Identifier) {
      tokens.unshift(current.name);
      return tokens.join('');
    } else {
      return null;
    }
  }
}

function recordFailureOperands(error: EvalError, nodes: readonly ASTNode[]): EvalError {
  const refs: string[] = [];
  for (const node of nodes) {
    const ref = simpleOperandRef(node);
    if (ref === null) return error;
    if (!refs.includes(ref)) refs.push(ref);
  }
  if (refs.length > 0) failureOperandNames.set(error, refs);
  return error;
}

function isExactNumericOrFiniteNumber(value: RuntimeValue): boolean {
  return isExactNumeric(value) || (typeof value === 'number' && Number.isFinite(value));
}

function recordEqualityFailureOperands(error: EvalError, nodes: readonly ASTNode[]): EvalError {
  const refs: string[] = [];
  for (const node of nodes) {
    if (node.type === AstNodeType.Literal) continue;
    const ref = simpleOperandRef(node);
    if (ref === null) return error;
    if (!refs.includes(ref)) refs.push(ref);
  }
  if (refs.length > 0) failureOperandNames.set(error, refs);
  return error;
}

/** Retrieve and remove cold-path offending operand references captured on evaluation failure. */
export function takeFailureOperands(error: EvalError): readonly string[] | undefined {
  const refs = failureOperandNames.get(error);
  if (refs !== undefined) failureOperandNames.delete(error);
  return refs;
}

export { patternCaches };

export interface IEvaluator {
  evaluate(ast: ASTNode, context: Readonly<Record<string, ValueNode>>): EvalResult<EngineValue>;
}

type EvalContext = Readonly<Record<string, ValueNode>>;
type EvaluationResult = EvalResult<EngineValue> & { readonly decimal?: DecimalShape };
// Undefined is neutral. Null represents incompatible field precisions in a nested expression.
type ExpressionPrecision = PrecisionMode | null | undefined;
type NumericBinaryHandler = (left: number, right: number) => EvalResult<RuntimeValue>;

type TypedNodeEvaluator<T extends ASTNode> = (
  node: T,
  context: EvalContext,
) => EvalResult<RuntimeValue>;

type NodeEvaluatorMap = {
  [K in AstNodeType]: TypedNodeEvaluator<Extract<ASTNode, { type: K }>>;
};

const ITERATORS = new Set<string>([
  FunctionName.SumIf,
  FunctionName.CountIf,
  FunctionName.Any,
  FunctionName.All,
]);
const EXACT_FUNCTIONS = new Set<string>([
  FunctionName.Decimal,
  FunctionName.Contains,
  FunctionName.Len,
  FunctionName.Count,
  FunctionName.IsNull,
  FunctionName.Abs,
  FunctionName.Min,
  FunctionName.Max,
  FunctionName.Round,
  FunctionName.Sum,
  FunctionName.Avg,
  FunctionName.Sqrt,
  FunctionName.Power,
  FunctionName.Mod,
  FunctionName.Ceil,
  FunctionName.Floor,
]);

type ArrayCheckResult =
  | { readonly kind: 'clean' }
  | { readonly kind: 'normalized'; readonly value: RuntimeValue[] }
  | { readonly kind: 'overflow' };

function checkRuntimeArray(items: readonly RuntimeValue[]): ArrayCheckResult {
  let copy: RuntimeValue[] | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return { kind: 'overflow' };
      if (Object.is(item, -0)) {
        copy ??= items.slice();
        copy[i] = 0;
      }
    } else if (Array.isArray(item)) {
      const nested = checkRuntimeArray(item);
      if (nested.kind === 'overflow') return nested;
      if (nested.kind === 'normalized') {
        copy ??= items.slice();
        copy[i] = nested.value;
      }
    }
  }
  return copy === null ? { kind: 'clean' } : { kind: 'normalized', value: copy };
}

function argumentAt(args: readonly ASTNode[], index: number): ASTNode {
  const node = args[index];
  if (!node) {
    throw new Error('Missing function argument after arity check');
  }
  return node;
}

export interface NumericPrecisionContext {
  readonly policy: IPrecisionPolicy;
  getPrecision(path: string): PrecisionMode | undefined;
}

export class Evaluator implements IEvaluator {
  private readonly runtime: EvalRuntimeContext;
  private readonly decimal?: DecimalArithmetic;
  private expressionPrecisions: Map<ASTNode, ExpressionPrecision> | undefined;
  private itemPrecisions?: WeakMap<EvalContext, ExpressionPrecision>;

  constructor(
    private functionRegistry: IFunctionRegistryView,
    private precisionContext?: NumericPrecisionContext,
    runtime?: EvalRuntimeContext,
    decimal?: DecimalOptions,
  ) {
    this.runtime = runtime ?? createEvalRuntimeContext();
    if (decimal !== undefined) {
      this.decimal =
        decimal instanceof DecimalArithmetic ? decimal : new DecimalArithmetic(decimal);
    }
  }

  evaluate(ast: ASTNode, context: EvalContext): EvaluationResult {
    // The same AST can run under different row scopes, including reentrant evaluation.
    const previous = this.expressionPrecisions;
    this.expressionPrecisions = undefined;
    try {
      const result = this.evaluateChecked(ast, context);
      if (!result.ok) return result;
      if (!this.decimal) return { ok: true, value: result.value as EngineValue };
      const { value, decimal } = encodeValue(result.value, this.decimal);
      return { ok: true, value, ...(decimal ? { decimal } : {}) };
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return { ok: false, error: { code: error.code, message: error.message } };
    } finally {
      this.expressionPrecisions = previous;
    }
  }

  private readValue(node: Extract<ValueNode, { kind: 'value' }>): RuntimeValue {
    return this.decimal ? decodeValue(node.value, node.decimal, this.decimal) : node.value;
  }

  private evaluateChecked(node: ASTNode, context: EvalContext): EvalResult<RuntimeValue> {
    const result = this.evaluateNodeUnchecked(node, context);
    if (!result.ok) return result;
    if (typeof result.value === 'number') {
      if (!Number.isFinite(result.value)) {
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalNumericOverflow,
            message: 'Expression produced a non-finite number',
          },
        };
      }
      return Object.is(result.value, -0) ? { ok: true, value: 0 } : result;
    }
    if (Array.isArray(result.value)) {
      const checked = checkRuntimeArray(result.value);
      if (checked.kind === 'overflow') {
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalNumericOverflow,
            message: 'Expression produced a non-finite number',
          },
        };
      }
      if (checked.kind === 'normalized') {
        return { ok: true, value: checked.value };
      }
    }
    return result;
  }

  private readonly nodeEvaluators: NodeEvaluatorMap = {
    [AstNodeType.Literal]: (node) => this.evaluateLiteral(node),
    [AstNodeType.Identifier]: (node, context) => this.evaluateIdentifier(node, context),
    [AstNodeType.UnaryExpression]: (node, context) => this.evaluateUnaryExpression(node, context),
    [AstNodeType.BinaryExpression]: (node, context) => this.evaluateBinaryExpression(node, context),
    [AstNodeType.MemberExpression]: (node, context) => this.evaluateMemberExpression(node, context),
    [AstNodeType.IndexExpression]: (node, context) => this.evaluateIndexExpression(node, context),
    [AstNodeType.WildcardExpression]: (node, context) =>
      this.evaluateWildcardExpression(node, context),
    [AstNodeType.CallExpression]: (node, context) => this.evaluateCallExpression(node, context),
    [AstNodeType.ConditionalExpression]: (node, context) =>
      this.evaluateConditionalExpression(node, context),
  };

  private evaluateNodeUnchecked(node: ASTNode, context: EvalContext): EvalResult<RuntimeValue> {
    if (!Object.hasOwn(this.nodeEvaluators, node.type)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArguments,
          message: 'Unknown AST node type',
        },
      };
    }
    const evaluate = this.nodeEvaluators[node.type] as (
      target: ASTNode,
      ctx: EvalContext,
    ) => EvalResult<RuntimeValue>;
    return evaluate(node, context);
  }

  private evaluateLiteral(node: LiteralNode): EvalResult<RuntimeValue> {
    const value =
      this.decimal && typeof node.value === 'number'
        ? this.decimal.parse(node.raw ?? String(node.value))
        : node.value;
    return { ok: true, value };
  }

  private evaluateIdentifier(node: IdentifierNode, context: EvalContext): EvalResult<RuntimeValue> {
    if (!Object.hasOwn(context, node.name)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalUndefinedRuntimeValue,
          message: `Identifier "${node.name}" is not defined`,
          dependencyPath: node.name,
        },
      };
    }
    const valueNode = context[node.name];

    if (valueNode === undefined) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalUndefinedRuntimeValue,
          message: `Identifier "${node.name}" is not defined`,
          dependencyPath: node.name,
        },
      };
    }

    if (valueNode.kind === 'error') {
      return this.propagateNodeError(valueNode, node.name);
    }

    return { ok: true, value: this.readValue(valueNode) };
  }

  private propagateNodeError(
    valueNode: Extract<ValueNode, { kind: 'error' }>,
    fallbackPath: string,
  ): EvalResult<RuntimeValue> {
    return {
      ok: false,
      error: {
        ...valueNode.error,
        dependencyPath: valueNode.error.path ?? fallbackPath,
        ...(valueNode.error.dependencyChain !== undefined
          ? { dependencyChain: [...valueNode.error.dependencyChain] }
          : {}),
      },
    };
  }

  private evaluateUnaryExpression(
    node: UnaryExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const argumentResult = this.evaluateChecked(node.argument, context);
    if (!argumentResult.ok) return argumentResult;

    const value = argumentResult.value;

    switch (node.operator) {
      case '-':
        if (value === null) {
          return {
            ok: false,
            error: recordFailureOperands(
              {
                code: ErrorCode.EvalNullOperand,
                message: 'Unary minus cannot be applied to null',
              },
              [node.argument],
            ),
          };
        }
        if (this.decimal) {
          try {
            return { ok: true, value: this.decimal.negate(this.exactNumber(value)) };
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
            return {
              ok: false,
              error: recordFailureOperands({ code: error.code, message: error.message }, [
                node.argument,
              ]),
            };
          }
        }
        if (typeof value !== 'number') {
          return {
            ok: false,
            error: recordFailureOperands(
              {
                code: ErrorCode.EvalTypeMismatch,
                message: `Unary minus requires number, got ${typeof value}`,
              },
              [node.argument],
            ),
          };
        }
        return { ok: true, value: -value };
      case '!':
        if (typeof value !== 'boolean') {
          return {
            ok: false,
            error: recordFailureOperands(
              {
                code: ErrorCode.EvalTypeMismatch,
                message: `Logical NOT requires boolean, got ${typeof value}`,
              },
              [node.argument],
            ),
          };
        }
        return { ok: true, value: !value };
      default:
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalInvalidArguments,
            message: `Unknown unary operator: ${node.operator}`,
          },
        };
    }
  }

  private readonly numericOperators: Readonly<Record<string, NumericBinaryHandler>> = {
    '+': (left, right) => ({ ok: true, value: left + right }),
    '-': (left, right) => ({ ok: true, value: left - right }),
    '*': (left, right) => ({ ok: true, value: left * right }),
    '/': (left, right) => {
      if (right === 0) {
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalDivisionByZero,
            message: 'Division by zero',
          },
        };
      }
      return { ok: true, value: left / right };
    },
    '>': (left, right) => ({ ok: true, value: left > right }),
    '<': (left, right) => ({ ok: true, value: left < right }),
    '>=': (left, right) => ({ ok: true, value: left >= right }),
    '<=': (left, right) => ({ ok: true, value: left <= right }),
  };

  private evaluateBinaryExpression(
    node: BinaryExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    if (node.operator === '&&' || node.operator === '||') {
      return this.evaluateLogicalBinary(node, context);
    }

    const leftResult = this.evaluateChecked(node.left, context);
    if (!leftResult.ok) return leftResult;

    const rightResult = this.evaluateChecked(node.right, context);
    if (!rightResult.ok) return rightResult;

    const left = leftResult.value;
    const right = rightResult.value;

    const numericHandler = Object.hasOwn(this.numericOperators, node.operator)
      ? this.numericOperators[node.operator]
      : undefined;
    if (numericHandler !== undefined) {
      const precisionError = this.checkNumericPrecision(node, context);
      if (precisionError) return precisionError;
      if (this.decimal && left !== null && right !== null) {
        try {
          return { ok: true, value: this.exactBinary(node.operator, left, right, this.decimal) };
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          const evalError: EvalError = { code: error.code, message: error.message };
          if (error.code === ErrorCode.EvalDivisionByZero) {
            recordFailureOperands(evalError, [node.right]);
          } else if (error.code === ErrorCode.EvalTypeMismatch) {
            const bad: ASTNode[] = [];
            if (!isExactNumericOrFiniteNumber(left)) bad.push(node.left);
            if (!isExactNumericOrFiniteNumber(right)) bad.push(node.right);
            if (bad.length > 0) recordFailureOperands(evalError, bad);
          }
          return { ok: false, error: evalError };
        }
      }
      const binaryResult = this.applyNumericBinary(node.operator, left, right, numericHandler);
      if (!binaryResult.ok) {
        if (binaryResult.error.code === ErrorCode.EvalNullOperand) {
          const bad: ASTNode[] = [];
          if (left === null) bad.push(node.left);
          if (right === null) bad.push(node.right);
          recordFailureOperands(binaryResult.error, bad);
        } else if (binaryResult.error.code === ErrorCode.EvalTypeMismatch) {
          const bad: ASTNode[] = [];
          if (typeof left !== 'number') bad.push(node.left);
          if (typeof right !== 'number') bad.push(node.right);
          recordFailureOperands(binaryResult.error, bad);
        } else if (binaryResult.error.code === ErrorCode.EvalDivisionByZero) {
          recordFailureOperands(binaryResult.error, [node.right]);
        }
      }
      return binaryResult;
    }

    switch (node.operator) {
      case '==':
      case '!=': {
        if (
          left !== null &&
          right !== null &&
          (typeof left === 'number' || isExactNumeric(left)) &&
          (typeof right === 'number' || isExactNumeric(right))
        ) {
          const precisionError = this.checkNumericPrecision(node, context);
          if (precisionError) return precisionError;
        }
        let equalityResult: EvalResult<RuntimeValue>;
        try {
          if (node.operator === '==') {
            equalityResult = this.exactEquality(left, right) ?? this.evaluateEquality(left, right);
          } else {
            const equality = this.exactEquality(left, right);
            equalityResult = equality?.ok
              ? { ok: true, value: !equality.value }
              : this.evaluateInequality(left, right);
          }
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          const evalError: EvalError = { code: error.code, message: error.message };
          if (error.code === ErrorCode.EvalTypeMismatch) {
            const bad: ASTNode[] = [];
            if (!isExactNumericOrFiniteNumber(left)) bad.push(node.left);
            if (!isExactNumericOrFiniteNumber(right)) bad.push(node.right);
            if (bad.length > 0) recordEqualityFailureOperands(evalError, bad);
          }
          return { ok: false, error: evalError };
        }
        return equalityResult;
      }
      default:
        return {
          ok: false,
          error: {
            code: ErrorCode.EvalInvalidArguments,
            message: `Unknown operator: ${node.operator}`,
          },
        };
    }
  }

  private exactNumber(value: RuntimeValue): ExactNumeric {
    if (isExactNumeric(value)) return value;
    if (typeof value === 'number' && Number.isFinite(value) && this.decimal) {
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new DecimalError(ErrorCode.EvalNumericOverflow, 'Cannot promote an unsafe integer');
      }
      return this.decimal.parse(String(value));
    }
    throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Expected a numeric value');
  }

  private exactEquality(left: RuntimeValue, right: RuntimeValue): EvalResult<RuntimeValue> | null {
    if (!this.decimal || (!isExactNumeric(left) && !isExactNumeric(right))) return null;
    if (left === null || right === null) return { ok: true, value: false };
    const equal = this.decimal.compare(this.exactNumber(left), this.exactNumber(right)) === 0;
    return { ok: true, value: equal };
  }

  private exactBinary(
    operator: BinaryExpressionNode['operator'],
    left: RuntimeValue,
    right: RuntimeValue,
    arithmetic: DecimalArithmetic,
  ): RuntimeValue {
    const a = this.exactNumber(left);
    const b = this.exactNumber(right);
    switch (operator) {
      case '+':
        return arithmetic.add(a, b);
      case '-':
        return arithmetic.subtract(a, b);
      case '*':
        return arithmetic.multiply(a, b);
      case '/':
        return arithmetic.divide(a, b);
      case '<':
        return arithmetic.compare(a, b) < 0;
      case '<=':
        return arithmetic.compare(a, b) <= 0;
      case '>':
        return arithmetic.compare(a, b) > 0;
      case '>=':
        return arithmetic.compare(a, b) >= 0;
      default:
        throw new DecimalError(ErrorCode.EvalInvalidArguments, 'Unexpected decimal operator');
    }
  }

  private resolveExpressionPrecision(
    node: ASTNode,
    itemPrecision?: ExpressionPrecision,
  ): ExpressionPrecision {
    if (!this.precisionContext) return undefined;
    switch (node.type) {
      case AstNodeType.Identifier:
      case AstNodeType.MemberExpression:
      case AstNodeType.IndexExpression:
      case AstNodeType.WildcardExpression: {
        const path = this.getPathFromNode(node);
        if (path === '$item' && itemPrecision !== undefined) return itemPrecision;
        return path ? this.precisionContext.getPrecision(path) : undefined;
      }
      case AstNodeType.UnaryExpression:
        return node.operator === '-'
          ? this.resolveExpressionPrecision(node.argument, itemPrecision)
          : undefined;
      case AstNodeType.BinaryExpression:
        if (!this.isArithmetic(node.operator)) return undefined;
        return this.combineExpressionPrecision(node, node.left, node.right, itemPrecision);
      case AstNodeType.ConditionalExpression:
        return this.combineExpressionPrecision(
          node,
          node.consequent,
          node.alternate,
          itemPrecision,
        );
      case AstNodeType.CallExpression:
        return this.resolveCallPrecision(node, itemPrecision);
      default:
        return undefined;
    }
  }

  private resolveCallPrecision(
    node: CallExpressionNode,
    itemPrecision: ExpressionPrecision,
  ): ExpressionPrecision {
    const { callee, args } = node;
    if (!isBuiltinEvaluator(callee, this.functionRegistry.get(callee)?.evaluate)) return undefined;
    switch (callee) {
      case FunctionName.Decimal:
        return PrecisionMode.Decimal;
      case FunctionName.ToNumber:
        return PrecisionMode.Standard;
      case FunctionName.Abs:
      case FunctionName.Round:
      case FunctionName.Floor:
      case FunctionName.Ceil:
      case FunctionName.Sqrt:
        return args[0] && this.resolveExpressionPrecision(args[0], itemPrecision);
      case FunctionName.SumIf: {
        const source = args[0] && this.resolveExpressionPrecision(args[0], itemPrecision);
        if (source === null) return null;
        return args[2] ? this.resolveExpressionPrecision(args[2], source) : source;
      }
      case FunctionName.If:
      case FunctionName.Coalesce:
      case FunctionName.Min:
      case FunctionName.Max:
      case FunctionName.Sum:
      case FunctionName.Avg:
      case FunctionName.Mod:
      case FunctionName.Power: {
        let result: ExpressionPrecision;
        for (let i = callee === FunctionName.If ? 1 : 0; i < args.length; i++) {
          const arg = args[i];
          if (arg)
            result = this.combinePrecision(
              result,
              this.resolveExpressionPrecision(arg, itemPrecision),
            );
          if (result === null) break;
        }
        return result;
      }
      default:
        return undefined;
    }
  }

  private isArithmetic(operator: BinaryExpressionNode['operator']): boolean {
    return operator === '+' || operator === '-' || operator === '*' || operator === '/';
  }

  private combineExpressionPrecision(
    node: BinaryExpressionNode | ConditionalExpressionNode,
    first: ASTNode,
    second: ASTNode,
    itemPrecision: ExpressionPrecision,
  ): ExpressionPrecision {
    // SUM_IF projections bind $item to the source precision independently of the outer scope.
    const cache =
      itemPrecision === undefined ? (this.expressionPrecisions ??= new Map()) : undefined;
    if (cache?.has(node)) return cache.get(node);
    const left = this.resolveExpressionPrecision(first, itemPrecision);
    const right = this.resolveExpressionPrecision(second, itemPrecision);
    const result = this.combinePrecision(left, right);
    cache?.set(node, result);
    return result;
  }

  private combinePrecision(
    left: ExpressionPrecision,
    right: ExpressionPrecision,
  ): ExpressionPrecision {
    if (left === null || right === null) return null;
    if (left === undefined) return right;
    if (right === undefined || right === left) return left;
    return this.precisionContext?.policy.getResultPrecision(left, right);
  }

  private shouldCheckPrecision(): boolean {
    if (!this.precisionContext) return false;
    const { policy } = this.precisionContext;
    return !(
      policy instanceof PrecisionPolicy &&
      policy.promotionEnabled &&
      policy.getResultPrecision === PrecisionPolicy.prototype.getResultPrecision
    );
  }

  private bindIteratorPrecision(
    node: CallExpressionNode,
    context: EvalContext,
    scope: EvalContext,
  ): void {
    // Each iterator reuses one scope. Nested iterators shadow $item only in their own scope.
    const bindings = (this.itemPrecisions ??= new WeakMap());
    if (bindings.has(scope)) return;
    const source = argumentAt(node.args, 0);
    bindings.set(scope, this.resolveExpressionPrecision(source, bindings.get(context)));
  }

  private checkResultPrecision(
    node: CallExpressionNode | ConditionalExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> | null {
    if (!this.shouldCheckPrecision()) return null;
    if (this.resolveExpressionPrecision(node, this.itemPrecisions?.get(context)) !== null)
      return null;
    const name =
      node.type === AstNodeType.CallExpression ? node.callee : 'a conditional expression';
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `Cannot mix precision modes in ${name}`,
      },
    };
  }

  private checkNumericPrecision(
    node: BinaryExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> | null {
    if (!this.shouldCheckPrecision()) return null;
    const itemPrecision = this.itemPrecisions?.get(context);
    const left = this.resolveExpressionPrecision(node.left, itemPrecision);
    const right = this.resolveExpressionPrecision(node.right, itemPrecision);
    if (this.combinePrecision(left, right) !== null) return null;
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message:
          left === null || right === null
            ? 'Cannot mix precision modes in a nested expression'
            : `Cannot mix precision modes ${left} and ${right}`,
      },
    };
  }

  private applyNumericBinary(
    operator: string,
    left: RuntimeValue,
    right: RuntimeValue,
    handler: NumericBinaryHandler,
  ): EvalResult<RuntimeValue> {
    if (left === null || right === null) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalNullOperand,
          message: `Operator ${operator} cannot be applied to null`,
        },
      };
    }
    if (typeof left !== 'number' || typeof right !== 'number') {
      return this.typeMismatchError(operator, left, right);
    }
    return handler(left, right);
  }

  private evaluateEquality(left: RuntimeValue, right: RuntimeValue): EvalResult<RuntimeValue> {
    if (left === null || right === null) {
      return { ok: true, value: left === right };
    }
    if (typeof left !== typeof right) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: `Cannot compare ${typeof left} with ${typeof right} using ==`,
        },
      };
    }
    return { ok: true, value: left === right };
  }

  private evaluateInequality(left: RuntimeValue, right: RuntimeValue): EvalResult<RuntimeValue> {
    if (left === null || right === null) {
      return { ok: true, value: left !== right };
    }
    if (typeof left !== typeof right) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: `Cannot compare ${typeof left} with ${typeof right} using !=`,
        },
      };
    }
    return { ok: true, value: left !== right };
  }

  private evaluateLogicalBinary(
    node: BinaryExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const isAnd = node.operator === '&&';
    const label = isAnd ? 'Logical AND' : 'Logical OR';

    const leftResult = this.evaluateChecked(node.left, context);
    if (!leftResult.ok) return leftResult;

    const left = leftResult.value;
    if (typeof left !== 'boolean') {
      return {
        ok: false,
        error: recordFailureOperands(
          {
            code: ErrorCode.EvalTypeMismatch,
            message: `${label} requires booleans, got ${typeof left}`,
          },
          [node.left],
        ),
      };
    }

    if (isAnd && left === false) {
      return { ok: true, value: false };
    }
    if (!isAnd && left === true) {
      return { ok: true, value: true };
    }

    const rightResult = this.evaluateChecked(node.right, context);
    if (!rightResult.ok) return rightResult;

    const right = rightResult.value;
    if (typeof right !== 'boolean') {
      return {
        ok: false,
        error: recordFailureOperands(
          {
            code: ErrorCode.EvalTypeMismatch,
            message: `${label} requires booleans, got ${typeof left} and ${typeof right}`,
          },
          [node.right],
        ),
      };
    }

    return { ok: true, value: right };
  }

  /** Exact declarations such as val[0] take precedence over indexing an array named val. */
  private evaluateScopedValue(
    node: MemberExpressionNode | IndexExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> | undefined {
    const scopedPath = this.getScopedPath(node);
    if (scopedPath === null || Object.hasOwn(context, scopedPath) === false) return undefined;
    const valueNode = context[scopedPath];
    if (valueNode === undefined) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalUndefinedRuntimeValue,
          message: `Property "${scopedPath}" is undefined`,
          dependencyPath: scopedPath,
        },
      };
    }
    if (valueNode.kind === 'error') return this.propagateNodeError(valueNode, scopedPath);
    return { ok: true, value: this.readValue(valueNode) };
  }

  private evaluateMemberExpression(
    node: MemberExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const fullWildcardPath = this.getWildcardPath(node);
    if (fullWildcardPath !== null) {
      return this.evaluateWildcardPath(fullWildcardPath, context);
    }
    const scoped = this.evaluateScopedValue(node, context);
    if (scoped) return scoped;

    const objectResult = this.evaluateChecked(node.object, context);
    if (!objectResult.ok) return objectResult;

    const obj = objectResult.value;

    if (obj === null || typeof obj !== 'object' || Array.isArray(obj) || isExactNumeric(obj)) {
      return {
        ok: false,
        error: recordFailureOperands(
          {
            code: ErrorCode.EvalNullAccess,
            message: `Cannot access property "${node.property}" on ${typeof obj}`,
            dependencyPath: node.property,
          },
          [node.object],
        ),
      };
    }

    const record = obj as unknown as Record<string, EngineValue>;
    if (!Object.hasOwn(record, node.property)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalUndefinedRuntimeValue,
          message: `Property "${node.property}" is undefined`,
          dependencyPath: node.property,
        },
      };
    }
    const value = record[node.property];

    if (value === undefined) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalUndefinedRuntimeValue,
          message: `Property "${node.property}" is undefined`,
          dependencyPath: node.property,
        },
      };
    }

    return { ok: true, value };
  }

  private evaluateWildcardPath(
    wildcardPath: string,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    // A terminal collection wildcard is already bound to row keys by the engine.
    const rows = context[wildcardPath];
    if (rows?.kind === 'value' && Array.isArray(rows.value)) return { ok: true, value: rows.value };
    const selected = selectedWildcard.get(context);
    const values: RuntimeValue[] = [];
    const paths =
      selected?.name === wildcardPath
        ? selected.paths
        : Object.keys(context).filter(wildcardMatcher(wildcardPath));
    paths.sort(compareWildcardPaths);
    for (const path of paths) {
      const valueNode = context[path];
      if (!valueNode) continue;
      if (valueNode.kind === 'error') {
        return this.propagateNodeError(valueNode, path);
      }
      values.push(this.readValue(valueNode));
    }

    return { ok: true, value: values };
  }

  private evaluateIndexExpression(
    node: IndexExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const scoped = this.evaluateScopedValue(node, context);
    if (scoped) return scoped;
    const objectResult = this.evaluateChecked(node.object, context);
    if (!objectResult.ok) return objectResult;

    const obj = objectResult.value;

    if (!Array.isArray(obj)) {
      return {
        ok: false,
        error: recordFailureOperands(
          {
            code: ErrorCode.EvalTypeMismatch,
            message: `Cannot index ${typeof obj} with [${node.index}]`,
          },
          [node.object],
        ),
      };
    }

    if (node.index < 0 || node.index >= obj.length) {
      return {
        ok: false,
        error: recordFailureOperands(
          {
            code: ErrorCode.EvalOutOfBounds,
            message: `Index ${node.index} is out of bounds for array of length ${obj.length}`,
            dependencyPath: `[${node.index}]`,
          },
          [node.object],
        ),
      };
    }

    const value = obj[node.index];
    if (value === undefined) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalUndefinedRuntimeValue,
          message: `Value at index ${node.index} is undefined`,
          dependencyPath: `[${node.index}]`,
        },
      };
    }
    return { ok: true, value };
  }

  private evaluateWildcardExpression(
    node: WildcardExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const wildcardPath = this.getWildcardPath(node);
    if (wildcardPath !== null) {
      return this.evaluateWildcardPath(wildcardPath, context);
    }
    const objectResult = this.evaluateChecked(node.object, context);
    if (!objectResult.ok) return objectResult;
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: 'Wildcard [*] requires a collection path',
      },
    };
  }

  private getWildcardPath(node: ASTNode): string | null {
    const tokens: string[] = [];
    let hasWildcard = false;
    let current: ASTNode = node;
    while (true) {
      if (current.type === AstNodeType.MemberExpression) {
        tokens.unshift(`.${current.property}`);
        current = current.object;
      } else if (current.type === AstNodeType.IndexExpression) {
        tokens.unshift(`[${current.index}]`);
        current = current.object;
      } else if (current.type === AstNodeType.WildcardExpression) {
        hasWildcard = true;
        tokens.unshift('[*]');
        current = current.object;
      } else if (current.type === AstNodeType.Identifier) {
        if (!hasWildcard) return null;
        tokens.unshift(current.name);
        return tokens.join('');
      } else {
        return null;
      }
    }
  }

  private getScopedPath(node: MemberExpressionNode | IndexExpressionNode): string | null {
    const tokens: string[] = [];
    let current: ASTNode = node;
    while (true) {
      if (current.type === AstNodeType.MemberExpression) {
        tokens.unshift(`.${current.property}`);
        current = current.object;
      } else if (current.type === AstNodeType.IndexExpression) {
        tokens.unshift(`[${current.index}]`);
        current = current.object;
      } else if (current.type === AstNodeType.Identifier) {
        tokens.unshift(current.name);
        return tokens.join('');
      } else {
        return null;
      }
    }
  }

  private getPathFromNode(node: ASTNode): string {
    switch (node.type) {
      case AstNodeType.Identifier:
        return node.name;
      case AstNodeType.UnaryExpression:
        return `${node.operator}${this.getPathFromNode(node.argument)}`;
      case AstNodeType.MemberExpression:
        return `${this.getPathFromNode(node.object)}.${node.property}`;
      case AstNodeType.IndexExpression:
        return `${this.getPathFromNode(node.object)}[${node.index}]`;
      case AstNodeType.WildcardExpression:
        return `${this.getPathFromNode(node.object)}[*]`;
      default:
        return '';
    }
  }

  private evaluateCallExpression(
    node: CallExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const func = this.functionRegistry.get(node.callee);

    if (!func) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalUnknownFunction,
          message: `Unknown function: ${node.callee}`,
          dependencyPath: node.callee,
        },
      };
    }

    const count = node.args.length;
    const arity = func.arity;
    const arityOk =
      arity.kind === ArityKind.Exact
        ? count === arity.count
        : arity.kind === ArityKind.Range
          ? count >= arity.min && count <= arity.max
          : count >= arity.min;
    if (!arityOk) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalInvalidArguments,
          message: `Function ${node.callee} received ${count} arguments, which does not match its arity`,
          dependencyPath: node.callee,
        },
      };
    }

    const builtin = isBuiltinEvaluator(node.callee, func.evaluate);
    if (builtin) {
      const precisionError = this.checkResultPrecision(node, context);
      if (precisionError) return precisionError;
    }
    if (this.decimal && builtin) {
      const result = this.evaluateExactCall(node, context, this.decimal);
      if (result !== null) return result;
    }

    let result: EvalResult<EngineValue>;
    if (func.mode === FunctionMode.Lazy) {
      const bindItem = builtin && this.shouldCheckPrecision() && ITERATORS.has(node.callee);
      result = func.evaluate(node.args, {
        scope: context,
        runtime: this.runtime,
        evaluate: (arg) => this.evaluate(arg, context),
        evaluateIn: (arg, scope) => {
          if (bindItem) this.bindIteratorPrecision(node, context, scope);
          return this.evaluate(arg, scope);
        },
      });
    } else {
      const argsResult = this.evaluateArgumentList(node.args, context);
      if (!argsResult.ok) return argsResult;
      const args = this.decimal
        ? argsResult.value.map((value, index) =>
            this.encodeFunctionArgument(node.callee, value, index, builtin),
          )
        : (argsResult.value as EngineValue[]);
      // A branded alias or a registry from the other module format must use this engine's cache.
      const match = builtin
        ? node.callee === FunctionName.Match
        : isBuiltinEvaluator(FunctionName.Match, func.evaluate);
      result = match
        ? matchPattern(args[0], args[1], patternCaches.get(this))
        : func.evaluate(args, this.runtime);
    }

    // Initial compilation writes results directly. Normalize and detach callback-owned arrays here.
    if (!builtin && result.ok && Array.isArray(result.value)) {
      return { ok: true, value: cloneValue(result.value) };
    }
    if (
      this.decimal &&
      result.ok &&
      typeof result.value === 'number' &&
      builtin &&
      node.callee !== FunctionName.ToNumber
    ) {
      return { ok: true, value: this.decimal.fromInteger(BigInt(result.value)) };
    }
    return result;
  }

  private encodeFunctionArgument(
    name: string,
    value: RuntimeValue,
    index: number,
    builtin: boolean,
  ): EngineValue {
    if (isExactNumeric(value) && this.decimal) {
      if (builtin && name === FunctionName.DateAdd && index === 1) {
        const integer = this.decimal.toInteger(value);
        const count = Number(integer);
        if (integer !== null && Number.isSafeInteger(count)) return count;
        throw new DecimalError(
          ErrorCode.EvalInvalidArgument,
          'DATE_ADD requires an integer day offset',
        );
      }
      if (!builtin || name === FunctionName.Text || name === FunctionName.ToNumber) {
        return this.decimal.materialize(value).toString();
      }
      throw new DecimalError(
        ErrorCode.EvalTypeMismatch,
        'Use TEXT to pass a decimal to a text function',
      );
    }
    if (Array.isArray(value))
      return value.map((item) => this.encodeFunctionArgument(name, item, index, builtin));
    return value as EngineValue;
  }

  private evaluateExactCall(
    node: CallExpressionNode,
    context: EvalContext,
    arithmetic: DecimalArithmetic,
  ): EvalResult<RuntimeValue> | null {
    const name = node.callee;
    if (name === FunctionName.If) {
      const condition = this.evaluateChecked(argumentAt(node.args, 0), context);
      if (!condition.ok) return condition;
      if (typeof condition.value !== 'boolean') {
        const failed = this.aggregateTypeError(name, condition.value, 'boolean');
        if (!failed.ok) recordFailureOperands(failed.error, [argumentAt(node.args, 0)]);
        return failed;
      }
      return this.evaluateChecked(argumentAt(node.args, condition.value ? 1 : 2), context);
    }
    if (name === FunctionName.Coalesce) {
      for (const arg of node.args) {
        const result = this.evaluateChecked(arg, context);
        if (!result.ok || result.value !== null) return result;
      }
      return { ok: true, value: null };
    }

    if (ITERATORS.has(name)) return this.evaluateExactIterator(node, context, arithmetic);

    if (!EXACT_FUNCTIONS.has(name)) return null;
    if (name === FunctionName.Round || name === FunctionName.Floor || name === FunctionName.Ceil) {
      return this.evaluateExactRound(node, context, arithmetic);
    }
    const args = this.evaluateArgumentList(node.args, context);
    if (!args.ok) return args;
    if (name === FunctionName.Decimal) {
      const text = args.value[0];
      if (typeof text !== 'string') {
        const failed = this.aggregateTypeError(name, text ?? null, 'string');
        if (!failed.ok) recordFailureOperands(failed.error, [argumentAt(node.args, 0)]);
        return failed;
      }
      try {
        return { ok: true, value: arithmetic.parse(text) };
      } catch (error) {
        if (!(error instanceof DecimalError)) throw error;
        return {
          ok: false,
          error: recordFailureOperands({ code: error.code, message: error.message }, [
            argumentAt(node.args, 0),
          ]),
        };
      }
    }
    if (name === FunctionName.Len) {
      const value = args.value[0];
      if (typeof value !== 'string' && !Array.isArray(value)) {
        const failed = this.aggregateTypeError(name, value ?? null, 'string or array');
        if (!failed.ok) recordFailureOperands(failed.error, [argumentAt(node.args, 0)]);
        return failed;
      }
      return { ok: true, value: arithmetic.fromInteger(BigInt(value.length)) };
    }
    if (name === FunctionName.Count) {
      const count = countValues(args.value);
      return { ok: true, value: arithmetic.fromInteger(BigInt(count)) };
    }
    if (name === FunctionName.IsNull) {
      return { ok: true, value: args.value[0] === null };
    }
    if (name === FunctionName.Contains) {
      const haystack = args.value[0];
      const needle = args.value[1];
      if (typeof haystack === 'string' && typeof needle === 'string') {
        return { ok: true, value: haystack.includes(needle) };
      }
      if (!Array.isArray(haystack) || needle === undefined) {
        return this.aggregateTypeError(
          name,
          haystack ?? null,
          'array or string with a text needle',
        );
      }
      return {
        ok: true,
        value: haystack.some((item) => {
          const itemNumeric = isExactNumeric(item) || typeof item === 'number';
          const needleNumeric = isExactNumeric(needle) || typeof needle === 'number';
          if (itemNumeric && needleNumeric) {
            return arithmetic.compare(this.exactNumber(item), this.exactNumber(needle)) === 0;
          }
          return item === needle;
        }),
      };
    }
    if (name === FunctionName.Sum || name === FunctionName.Avg) {
      const values: ExactNumeric[] = [];
      for (const item of args.value.flat()) {
        if (item !== null) values.push(this.exactNumber(item));
      }
      return { ok: true, value: arithmetic.aggregate(values, name === FunctionName.Avg) };
    }
    if (name === FunctionName.Min || name === FunctionName.Max) {
      let best: ExactNumeric | null = null;
      for (const item of args.value.flat()) {
        if (item === null) continue;
        const value = this.exactNumber(item);
        const order = best === null ? 0 : arithmetic.compare(value, best);
        if (best === null || (name === FunctionName.Min ? order < 0 : order > 0)) best = value;
      }
      return { ok: true, value: best };
    }
    let a: ExactNumeric;
    try {
      a = this.exactNumber(args.value[0] ?? null);
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      if (name === FunctionName.Abs || name === FunctionName.Sqrt) {
        return {
          ok: false,
          error: recordFailureOperands({ code: error.code, message: error.message }, [
            argumentAt(node.args, 0),
          ]),
        };
      }
      throw error;
    }
    let value: ExactNumeric;
    switch (name) {
      case FunctionName.Abs:
        value = arithmetic.absolute(a);
        break;
      case FunctionName.Mod:
        try {
          value = arithmetic.mod(a, this.exactNumber(args.value[1] ?? null));
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          const evalError: EvalError = { code: error.code, message: error.message };
          if (error.code === ErrorCode.EvalDivisionByZero) {
            recordFailureOperands(evalError, [argumentAt(node.args, 1)]);
          }
          return { ok: false, error: evalError };
        }
        break;
      case FunctionName.Power:
        value = arithmetic.power(a, this.exactNumber(args.value[1] ?? null));
        break;
      case FunctionName.Sqrt:
        try {
          value = arithmetic.sqrt(a);
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          return {
            ok: false,
            error: recordFailureOperands({ code: error.code, message: error.message }, [
              argumentAt(node.args, 0),
            ]),
          };
        }
        break;
      default:
        throw new DecimalError(ErrorCode.EvalInvalidArguments, 'Unexpected decimal function');
    }
    return { ok: true, value };
  }

  private evaluateExactRound(
    node: CallExpressionNode,
    context: EvalContext,
    arithmetic: DecimalArithmetic,
  ): EvalResult<RuntimeValue> {
    const amount = argumentAt(node.args, 0);
    const squareRoot =
      amount.type === AstNodeType.CallExpression &&
      amount.callee === FunctionName.Sqrt &&
      amount.args.length === 1 &&
      isBuiltinEvaluator(FunctionName.Sqrt, this.functionRegistry.get(FunctionName.Sqrt)?.evaluate);
    const operandNode = squareRoot ? argumentAt(amount.args, 0) : amount;
    const operand = this.evaluateChecked(operandNode, context);
    if (!operand.ok) return operand;
    let value: ExactNumeric;
    try {
      value = this.exactNumber(operand.value);
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return {
        ok: false,
        error: recordFailureOperands({ code: error.code, message: error.message }, [operandNode]),
      };
    }
    if (squareRoot && arithmetic.compare(value, new BigDecimal(0n, 0)) < 0) {
      return {
        ok: false,
        error: recordFailureOperands(
          { code: ErrorCode.EvalInvalidArgument, message: 'SQRT requires a non-negative value' },
          [operandNode],
        ),
      };
    }
    const round = (scale: number, mode: RoundingMode) =>
      squareRoot ? arithmetic.sqrt(value, scale, mode) : arithmetic.round(value, scale, mode);
    if (node.callee === FunctionName.Floor || node.callee === FunctionName.Ceil) {
      const mode = node.callee === FunctionName.Floor ? RoundingMode.Floor : RoundingMode.Ceil;
      return { ok: true, value: round(0, mode) };
    }
    const digitsNode = argumentAt(node.args, 1);
    const digits = this.evaluateChecked(digitsNode, context);
    if (!digits.ok) return digits;
    let places: bigint | null;
    try {
      places = arithmetic.toInteger(this.exactNumber(digits.value));
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return {
        ok: false,
        error: recordFailureOperands({ code: error.code, message: error.message }, [digitsNode]),
      };
    }
    const scale = Number(places);
    if (places === null || !Number.isSafeInteger(scale)) {
      return {
        ok: false,
        error: recordFailureOperands(
          { code: ErrorCode.EvalInvalidArgument, message: 'ROUND requires an integer scale' },
          [digitsNode],
        ),
      };
    }
    let mode = arithmetic.roundingMode;
    if (node.args.length === 3) {
      const modeNode = argumentAt(node.args, 2);
      const resolved = this.evaluateChecked(modeNode, context);
      if (!resolved.ok) return resolved;
      const rounding = Object.values(RoundingMode).find((value) => value === resolved.value);
      if (!rounding) {
        return {
          ok: false,
          error: recordFailureOperands(
            { code: ErrorCode.EvalInvalidArgument, message: 'Invalid ROUND mode' },
            [modeNode],
          ),
        };
      }
      mode = rounding;
    }
    return { ok: true, value: round(scale, mode) };
  }

  private evaluateExactIterator(
    node: CallExpressionNode,
    context: EvalContext,
    arithmetic: DecimalArithmetic,
  ): EvalResult<RuntimeValue> {
    const source = this.evaluateChecked(argumentAt(node.args, 0), context);
    if (!source.ok) return source;
    const name = node.callee;
    if (!Array.isArray(source.value)) {
      const failed = this.aggregateTypeError(name, source.value, 'array');
      if (!failed.ok) recordFailureOperands(failed.error, [argumentAt(node.args, 0)]);
      return failed;
    }
    const selectedValues: ExactNumeric[] = [];
    let count = 0n;
    const scope = createElementIterationScope(context);
    if (this.shouldCheckPrecision()) this.bindIteratorPrecision(node, context, scope);
    for (const item of source.value) {
      scope['$item'] = encodeValue(item, arithmetic);
      const predicate = this.evaluateChecked(argumentAt(node.args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean')
        return this.aggregateTypeError(name, predicate.value, 'boolean');
      if (name === FunctionName.All && !predicate.value) return { ok: true, value: false };
      if (!predicate.value) continue;
      if (name === FunctionName.Any) return { ok: true, value: true };
      if (name === FunctionName.CountIf) count += 1n;
      if (name === FunctionName.SumIf) {
        const selected =
          node.args.length === 3
            ? this.evaluateChecked(argumentAt(node.args, 2), scope)
            : { ok: true as const, value: item };
        if (!selected.ok) return selected;
        selectedValues.push(this.exactNumber(selected.value));
      }
    }
    return {
      ok: true,
      value:
        name === FunctionName.All
          ? true
          : name === FunctionName.Any
            ? false
            : name === FunctionName.CountIf
              ? arithmetic.fromInteger(count)
              : arithmetic.aggregate(selectedValues, false),
    };
  }

  private aggregateTypeError(
    operation: string,
    value: RuntimeValue,
    expected: string,
  ): EvalResult<RuntimeValue> {
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `${operation} expected ${expected}, got ${isExactNumeric(value) ? 'decimal' : typeof value}`,
      },
    };
  }

  private evaluateArgumentList(
    args: readonly ASTNode[],
    context: EvalContext,
  ): EvalResult<RuntimeValue[]> {
    const values: RuntimeValue[] = [];
    for (const arg of args) {
      const result = this.evaluateChecked(arg, context);
      if (!result.ok) return result;
      values.push(result.value);
    }
    return { ok: true, value: values };
  }

  private evaluateConditionalExpression(
    node: ConditionalExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const testResult = this.evaluateChecked(node.test, context);
    if (!testResult.ok) return testResult;
    if (typeof testResult.value !== 'boolean') {
      return {
        ok: false,
        error: recordFailureOperands(
          {
            code: ErrorCode.EvalTypeMismatch,
            message: 'Ternary condition must evaluate to a boolean',
          },
          [node.test],
        ),
      };
    }

    const precisionError = this.checkResultPrecision(node, context);
    if (precisionError) return precisionError;
    const branch = testResult.value ? node.consequent : node.alternate;
    return this.evaluateChecked(branch, context);
  }

  private typeMismatchError(
    operator: string,
    left: RuntimeValue,
    right: RuntimeValue,
  ): EvalResult<never> {
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `Operator ${operator} requires numbers, got ${typeof left} and ${typeof right}`,
      },
    };
  }
}
