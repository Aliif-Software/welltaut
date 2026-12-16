import { AstNodeType, ErrorCode, RoundingMode } from '../constants';
import { allBuiltins, createElementIterationScope, sqrtDefinition } from '../core/builtins';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  type EvalResult,
  type EvalRuntimeContext,
  type EngineValue,
  type DecimalShape,
  type IFunctionRegistryView,
  type ValueNode,
} from '../core/model';
import type { PrecisionMode } from '../core/model';
import { createEvalRuntimeContext } from '../core/runtime-clock';
import { cloneValue } from '../core/transaction';
import { wildcardPatternToRegex } from '../graph/dependency-graph';
import { Ieee754Adapter, NumericMode, type NumericAdapter } from '../precision';
import {
  BigDecimal,
  DecimalArithmetic,
  DecimalError,
  isExactNumeric,
  type ExactNumeric,
} from '../precision/big-decimal';
import { decodeValue, encodeValue, type RuntimeValue } from '../precision/decimal-value';
import type { IPrecisionPolicy } from '../precision/precision-policy';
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

export interface IEvaluator {
  evaluate(ast: ASTNode, context: Readonly<Record<string, ValueNode>>): EvalResult<EngineValue>;
}

// Paths matching one wildcard differ only in their indices. A rollback or row replacement
// can change insertion order, which must not reorder arrays or choose a different first error.
function compareWildcardPaths(left: string, right: string): number {
  let leftOffset = 0;
  let rightOffset = 0;
  while (leftOffset < left.length && rightOffset < right.length) {
    const leftStart = left.indexOf('[', leftOffset);
    const rightStart = right.indexOf('[', rightOffset);
    if (leftStart < 0 || rightStart < 0) break;
    const leftEnd = left.indexOf(']', leftStart);
    const rightEnd = right.indexOf(']', rightStart);
    const a = Number(left.slice(leftStart + 1, leftEnd));
    const b = Number(right.slice(rightStart + 1, rightEnd));
    if (a !== b) return a - b;
    leftOffset = leftEnd + 1;
    rightOffset = rightEnd + 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

type EvalContext = Readonly<Record<string, ValueNode>>;
type EvaluationResult = EvalResult<EngineValue> & { readonly decimal?: DecimalShape };
type NumericBinaryHandler = (left: number, right: number) => EvalResult<RuntimeValue>;

type TypedNodeEvaluator<T extends ASTNode> = (
  node: T,
  context: EvalContext,
) => EvalResult<RuntimeValue>;

type NodeEvaluatorMap = {
  [K in AstNodeType]: TypedNodeEvaluator<Extract<ASTNode, { type: K }>>;
};

const DECIMAL_AGGREGATES = new Set<string>([
  FunctionName.Sum,
  FunctionName.Avg,
  FunctionName.SumIf,
]);

const BUILTIN_DEFINITIONS = new Map(
  allBuiltins.map((definition) => [definition.name, definition.evaluate]),
);
const EXACT_ITERATORS = new Set<string>([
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

  constructor(
    private functionRegistry: IFunctionRegistryView,
    private numericAdapter: NumericAdapter = new Ieee754Adapter(),
    private precisionContext?: NumericPrecisionContext,
    runtime?: EvalRuntimeContext,
    private readonly decimal?: DecimalArithmetic,
  ) {
    this.runtime = runtime ?? createEvalRuntimeContext();
  }

  evaluate(ast: ASTNode, context: EvalContext): EvaluationResult {
    try {
      const result = this.evaluateChecked(ast, context);
      if (!result.ok) return result;
      if (!this.decimal) return { ok: true, value: result.value as EngineValue };
      const { value, decimal } = encodeValue(result.value, this.decimal);
      return { ok: true, value, ...(decimal ? { decimal } : {}) };
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return { ok: false, error: { code: error.code, message: error.message } };
    }
  }

  private readValue(node: Extract<ValueNode, { kind: 'value' }>): RuntimeValue {
    return this.decimal ? decodeValue(node.value, node.decimal, this.decimal) : node.value;
  }

  private evaluateChecked(node: ASTNode, context: EvalContext): EvalResult<RuntimeValue> {
    const result = this.evaluateNodeUnchecked(node, context);
    if (result.ok && typeof result.value === 'number' && !Number.isFinite(result.value)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalNumericOverflow,
          message: 'Expression produced a non-finite number',
        },
      };
    }
    return result.ok && Object.is(result.value, -0) ? { ok: true, value: 0 } : result;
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
            error: {
              code: ErrorCode.EvalNullOperand,
              message: 'Unary minus cannot be applied to null',
            },
          };
        }
        if (this.decimal) {
          return { ok: true, value: this.decimal.negate(this.exactNumber(value)) };
        }
        if (typeof value !== 'number') {
          return {
            ok: false,
            error: {
              code: ErrorCode.EvalTypeMismatch,
              message: `Unary minus requires number, got ${typeof value}`,
            },
          };
        }
        return { ok: true, value: -value };
      case '!':
        if (typeof value !== 'boolean') {
          return {
            ok: false,
            error: {
              code: ErrorCode.EvalTypeMismatch,
              message: `Logical NOT requires boolean, got ${typeof value}`,
            },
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
    '+': (left, right) => ({ ok: true, value: this.numericAdapter.add(left, right) }),
    '-': (left, right) => ({ ok: true, value: this.numericAdapter.sub(left, right) }),
    '*': (left, right) => ({ ok: true, value: this.numericAdapter.mul(left, right) }),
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
      return { ok: true, value: this.numericAdapter.div(left, right) };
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
      const precisionError = this.checkNumericPrecision(node);
      if (precisionError) return precisionError;
      if (this.decimal && left !== null && right !== null) {
        return { ok: true, value: this.exactBinary(node.operator, left, right, this.decimal) };
      }
      return this.applyNumericBinary(node.operator, left, right, numericHandler);
    }

    switch (node.operator) {
      case '==':
        return this.exactEquality(left, right) ?? this.evaluateEquality(left, right);
      case '!=':
        const equality = this.exactEquality(left, right);
        return equality?.ok
          ? { ok: true, value: !equality.value }
          : this.evaluateInequality(left, right);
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

  private checkNumericPrecision(node: BinaryExpressionNode): EvalResult<RuntimeValue> | null {
    if (!this.precisionContext) return null;
    const leftPath = this.getPathFromNode(node.left);
    const rightPath = this.getPathFromNode(node.right);
    if (leftPath === '' || rightPath === '') return null;
    const left = this.precisionContext.getPrecision(leftPath);
    const right = this.precisionContext.getPrecision(rightPath);
    if (left === undefined || right === undefined || left === right) return null;
    if (this.precisionContext.policy.getResultPrecision(left, right) !== null) return null;
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `Cannot mix precision modes ${left} and ${right}`,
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
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: `${label} requires booleans, got ${typeof left}`,
        },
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
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: `${label} requires booleans, got ${typeof left} and ${typeof right}`,
        },
      };
    }

    return { ok: true, value: right };
  }

  private evaluateMemberExpression(
    node: MemberExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const fullWildcardPath = this.getWildcardPath(node);
    if (fullWildcardPath !== null) {
      return this.evaluateWildcardPath(fullWildcardPath, context);
    }

    const scopedPath = this.getScopedPath(node);
    if (scopedPath !== null && Object.hasOwn(context, scopedPath)) {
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
      if (valueNode.kind === 'error') {
        return this.propagateNodeError(valueNode, scopedPath);
      }
      return { ok: true, value: this.readValue(valueNode) };
    }

    const objectResult = this.evaluateChecked(node.object, context);
    if (!objectResult.ok) return objectResult;

    const obj = objectResult.value;

    if (obj === null || typeof obj !== 'object' || Array.isArray(obj) || isExactNumeric(obj)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalNullAccess,
          message: `Cannot access property "${node.property}" on ${typeof obj}`,
          dependencyPath: node.property,
        },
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
    const regex = wildcardPatternToRegex(wildcardPath);

    const values: RuntimeValue[] = [];
    const paths = Object.keys(context).filter((path) => regex.test(path));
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
    const objectResult = this.evaluateChecked(node.object, context);
    if (!objectResult.ok) return objectResult;

    const obj = objectResult.value;

    if (!Array.isArray(obj)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: `Cannot index ${typeof obj} with [${node.index}]`,
        },
      };
    }

    if (node.index < 0 || node.index >= obj.length) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalOutOfBounds,
          message: `Index ${node.index} is out of bounds for array of length ${obj.length}`,
          dependencyPath: `[${node.index}]`,
        },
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
    const wildcardPath = this.getPathFromNode(node);
    return this.evaluateWildcardPath(wildcardPath, context);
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

  private getScopedPath(node: MemberExpressionNode): string | null {
    const tokens: string[] = [`.${node.property}`];
    let current: ASTNode = node.object;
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

    const builtin = func.evaluate === BUILTIN_DEFINITIONS.get(node.callee);
    if (this.decimal && builtin) {
      const result = this.evaluateExactCall(node, context, this.decimal);
      if (result !== null) return result;
    }
    const decimalResult = builtin ? this.evaluateDecimalAggregate(node, context) : null;
    if (decimalResult !== null) return decimalResult;

    let result: EvalResult<EngineValue>;
    if (func.mode === FunctionMode.Lazy) {
      result = func.evaluate(node.args, {
        scope: context,
        runtime: this.runtime,
        evaluate: (arg) => this.evaluate(arg, context),
        evaluateIn: (arg, scope) => this.evaluate(arg, scope),
      });
    } else {
      const argsResult = this.evaluateArgumentList(node.args, context);
      if (!argsResult.ok) return argsResult;
      const args = this.decimal
        ? argsResult.value.map((value, index) =>
            this.encodeFunctionArgument(node.callee, value, index, builtin),
          )
        : (argsResult.value as EngineValue[]);
      result = func.evaluate(args, this.runtime);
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
      if (typeof condition.value !== 'boolean')
        return this.aggregateTypeError(name, condition.value, 'boolean');
      return this.evaluateChecked(argumentAt(node.args, condition.value ? 1 : 2), context);
    }
    if (name === FunctionName.Coalesce) {
      for (const arg of node.args) {
        const result = this.evaluateChecked(arg, context);
        if (!result.ok || result.value !== null) return result;
      }
      return { ok: true, value: null };
    }

    if (EXACT_ITERATORS.has(name)) return this.evaluateExactIterator(node, context, arithmetic);

    if (!EXACT_FUNCTIONS.has(name)) return null;
    if (name === FunctionName.Round || name === FunctionName.Floor || name === FunctionName.Ceil) {
      return this.evaluateExactRound(node, context, arithmetic);
    }
    const args = this.evaluateArgumentList(node.args, context);
    if (!args.ok) return args;
    if (name === FunctionName.Decimal) {
      const text = args.value[0];
      if (typeof text !== 'string') return this.aggregateTypeError(name, text ?? null, 'string');
      return { ok: true, value: arithmetic.parse(text) };
    }
    if (name === FunctionName.Len) {
      const value = args.value[0];
      if (typeof value !== 'string' && !Array.isArray(value)) {
        return this.aggregateTypeError(name, value ?? null, 'string or array');
      }
      return { ok: true, value: arithmetic.fromInteger(BigInt(value.length)) };
    }
    if (name === FunctionName.Count) {
      const count = args.value.reduce<number>(
        (total, value) => total + (Array.isArray(value) ? value.length : 1),
        0,
      );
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
    const a = this.exactNumber(args.value[0] ?? null);
    let value: ExactNumeric;
    switch (name) {
      case FunctionName.Abs:
        value = arithmetic.absolute(a);
        break;
      case FunctionName.Mod:
        value = arithmetic.mod(a, this.exactNumber(args.value[1] ?? null));
        break;
      case FunctionName.Power:
        value = arithmetic.power(a, this.exactNumber(args.value[1] ?? null));
        break;
      case FunctionName.Sqrt:
        value = arithmetic.sqrt(a);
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
      this.functionRegistry.get(FunctionName.Sqrt)?.evaluate === sqrtDefinition.evaluate;
    const operand = this.evaluateChecked(squareRoot ? argumentAt(amount.args, 0) : amount, context);
    if (!operand.ok) return operand;
    const value = this.exactNumber(operand.value);
    if (squareRoot && arithmetic.compare(value, new BigDecimal(0n, 0)) < 0) {
      throw new DecimalError(ErrorCode.EvalInvalidArgument, 'SQRT requires a non-negative value');
    }
    const round = (scale: number, mode: RoundingMode) =>
      squareRoot ? arithmetic.sqrt(value, scale, mode) : arithmetic.round(value, scale, mode);
    if (node.callee === FunctionName.Floor || node.callee === FunctionName.Ceil) {
      const mode = node.callee === FunctionName.Floor ? RoundingMode.Floor : RoundingMode.Ceil;
      return { ok: true, value: round(0, mode) };
    }
    const digits = this.evaluateChecked(argumentAt(node.args, 1), context);
    if (!digits.ok) return digits;
    const places = arithmetic.toInteger(this.exactNumber(digits.value));
    const scale = Number(places);
    if (places === null || !Number.isSafeInteger(scale)) {
      throw new DecimalError(ErrorCode.EvalInvalidArgument, 'ROUND requires an integer scale');
    }
    let mode = arithmetic.roundingMode;
    if (node.args.length === 3) {
      const resolved = this.evaluateChecked(argumentAt(node.args, 2), context);
      if (!resolved.ok) return resolved;
      const rounding = Object.values(RoundingMode).find((value) => value === resolved.value);
      if (!rounding) throw new DecimalError(ErrorCode.EvalInvalidArgument, 'Invalid ROUND mode');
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
    if (!Array.isArray(source.value)) return this.aggregateTypeError(name, source.value, 'array');
    const selectedValues: ExactNumeric[] = [];
    let count = 0n;
    const scope = createElementIterationScope(context);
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

  private evaluateDecimalAggregate(
    node: CallExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> | null {
    if (this.numericAdapter.mode !== NumericMode.FixedDecimal) return null;
    if (!DECIMAL_AGGREGATES.has(node.callee)) return null;
    if (node.callee === FunctionName.SumIf) {
      return this.evaluateDecimalSumIf(node.args, context);
    }

    const argsResult = this.evaluateArgumentList(node.args, context);
    if (!argsResult.ok) return argsResult;
    const numbers: number[] = [];
    const add = (value: RuntimeValue): boolean => {
      if (value === null) return true;
      if (typeof value !== 'number') return false;
      numbers.push(value);
      return true;
    };
    for (const arg of argsResult.value) {
      if (Array.isArray(arg)) {
        for (const item of arg) {
          if (!add(item)) return this.aggregateTypeError(node.callee, item, 'numbers');
        }
        continue;
      }
      if (!add(arg)) return this.aggregateTypeError(node.callee, arg, 'numbers');
    }

    if (node.callee === FunctionName.Avg) {
      return { ok: true, value: this.numericAdapter.avg(numbers) };
    }
    return { ok: true, value: this.numericAdapter.sum(numbers) };
  }

  private evaluateDecimalSumIf(
    args: readonly ASTNode[],
    context: EvalContext,
  ): EvalResult<RuntimeValue> {
    const source = this.evaluateChecked(argumentAt(args, 0), context);
    if (!source.ok) return source;
    if (!Array.isArray(source.value)) {
      return this.aggregateTypeError(FunctionName.SumIf, source.value, 'array');
    }

    const selectedValues: number[] = [];
    const scope = createElementIterationScope(context);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item as EngineValue };
      const predicate = this.evaluateChecked(argumentAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean') {
        return this.aggregateTypeError(FunctionName.SumIf, predicate.value, 'boolean');
      }
      if (predicate.value !== true) continue;
      const selected =
        args.length === 3
          ? this.evaluateChecked(argumentAt(args, 2), scope)
          : ({ ok: true, value: item } as EvalResult<RuntimeValue>);
      if (!selected.ok) return selected;
      if (typeof selected.value !== 'number') {
        return this.aggregateTypeError(FunctionName.SumIf, selected.value, 'number');
      }
      selectedValues.push(selected.value);
    }
    return { ok: true, value: this.numericAdapter.sum(selectedValues) };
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
        error: {
          code: ErrorCode.EvalTypeMismatch,
          message: 'Ternary condition must evaluate to a boolean',
        },
      };
    }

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
