import { AstNodeType, ErrorCode } from '../constants';
import { createElementIterationScope } from '../core/builtins';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  type EvalResult,
  type EvalRuntimeContext,
  type EngineValue,
  type IFunctionRegistryView,
  type ValueNode,
} from '../core/model';
import type { PrecisionMode } from '../core/model';
import { createEvalRuntimeContext } from '../core/runtime-clock';
import { wildcardPatternToRegex } from '../graph/dependency-graph';
import { Ieee754Adapter, NumericMode, type NumericAdapter } from '../precision';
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

type EvalContext = Readonly<Record<string, ValueNode>>;
type NumericBinaryHandler = (left: number, right: number) => EvalResult<EngineValue>;

type TypedNodeEvaluator<T extends ASTNode> = (
  node: T,
  context: EvalContext,
) => EvalResult<EngineValue>;

type NodeEvaluatorMap = {
  [K in AstNodeType]: TypedNodeEvaluator<Extract<ASTNode, { type: K }>>;
};

const DECIMAL_AGGREGATES = new Set<string>([
  FunctionName.Sum,
  FunctionName.Avg,
  FunctionName.SumIf,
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
  ) {
    this.runtime = runtime ?? createEvalRuntimeContext();
  }

  evaluate(ast: ASTNode, context: EvalContext): EvalResult<EngineValue> {
    return this.evaluateChecked(ast, context);
  }

  private evaluateChecked(node: ASTNode, context: EvalContext): EvalResult<EngineValue> {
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

  private evaluateNodeUnchecked(node: ASTNode, context: EvalContext): EvalResult<EngineValue> {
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
    ) => EvalResult<EngineValue>;
    return evaluate(node, context);
  }

  private evaluateLiteral(node: LiteralNode): EvalResult<EngineValue> {
    return { ok: true, value: node.value };
  }

  private evaluateIdentifier(node: IdentifierNode, context: EvalContext): EvalResult<EngineValue> {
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

    return { ok: true, value: valueNode.value };
  }

  private propagateNodeError(
    valueNode: Extract<ValueNode, { kind: 'error' }>,
    fallbackPath: string,
  ): EvalResult<EngineValue> {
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
  ): EvalResult<EngineValue> {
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
  ): EvalResult<EngineValue> {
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
      return this.applyNumericBinary(node.operator, left, right, numericHandler);
    }

    switch (node.operator) {
      case '==':
        return this.evaluateEquality(left, right);
      case '!=':
        return this.evaluateInequality(left, right);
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

  private checkNumericPrecision(node: BinaryExpressionNode): EvalResult<EngineValue> | null {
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
    left: EngineValue,
    right: EngineValue,
    handler: NumericBinaryHandler,
  ): EvalResult<EngineValue> {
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

  private evaluateEquality(left: EngineValue, right: EngineValue): EvalResult<EngineValue> {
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

  private evaluateInequality(left: EngineValue, right: EngineValue): EvalResult<EngineValue> {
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
  ): EvalResult<EngineValue> {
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
  ): EvalResult<EngineValue> {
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
      return { ok: true, value: valueNode.value };
    }

    const objectResult = this.evaluateChecked(node.object, context);
    if (!objectResult.ok) return objectResult;

    const obj = objectResult.value;

    if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
      return {
        ok: false,
        error: {
          code: ErrorCode.EvalNullAccess,
          message: `Cannot access property "${node.property}" on ${typeof obj}`,
          dependencyPath: node.property,
        },
      };
    }

    const record = obj as Record<string, EngineValue>;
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
  ): EvalResult<EngineValue> {
    const regex = wildcardPatternToRegex(wildcardPath);

    const values: EngineValue[] = [];
    for (const [path, valueNode] of Object.entries(context)) {
      if (!regex.test(path)) continue;
      if (valueNode.kind === 'error') {
        return this.propagateNodeError(valueNode, path);
      }
      values.push(valueNode.value);
    }

    return { ok: true, value: values };
  }

  private evaluateIndexExpression(
    node: IndexExpressionNode,
    context: EvalContext,
  ): EvalResult<EngineValue> {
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
  ): EvalResult<EngineValue> {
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
  ): EvalResult<EngineValue> {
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

    const decimalResult = this.evaluateDecimalAggregate(node, context);
    if (decimalResult !== null) return decimalResult;

    let result: EvalResult<EngineValue>;
    if (func.mode === FunctionMode.Lazy) {
      result = func.evaluate(node.args, {
        scope: context,
        runtime: this.runtime,
        evaluate: (arg) => this.evaluateChecked(arg, context),
        evaluateIn: (arg, scope) => this.evaluateChecked(arg, scope),
      });
    } else {
      const argsResult = this.evaluateArgumentList(node.args, context);
      if (!argsResult.ok) return argsResult;
      result = func.evaluate(argsResult.value, this.runtime);
    }

    return result;
  }

  private evaluateDecimalAggregate(
    node: CallExpressionNode,
    context: EvalContext,
  ): EvalResult<EngineValue> | null {
    if (this.numericAdapter.mode !== NumericMode.FixedDecimal) return null;
    if (!DECIMAL_AGGREGATES.has(node.callee)) return null;
    if (node.callee === FunctionName.SumIf) {
      return this.evaluateDecimalSumIf(node.args, context);
    }

    const argsResult = this.evaluateArgumentList(node.args, context);
    if (!argsResult.ok) return argsResult;
    const numbers: number[] = [];
    const add = (value: EngineValue): boolean => {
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
  ): EvalResult<EngineValue> {
    const source = this.evaluateChecked(argumentAt(args, 0), context);
    if (!source.ok) return source;
    if (!Array.isArray(source.value)) {
      return this.aggregateTypeError(FunctionName.SumIf, source.value, 'array');
    }

    const selectedValues: number[] = [];
    const scope = createElementIterationScope(context);
    for (const item of source.value) {
      scope['$item'] = { kind: 'value', value: item };
      const predicate = this.evaluateChecked(argumentAt(args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean') {
        return this.aggregateTypeError(FunctionName.SumIf, predicate.value, 'boolean');
      }
      if (predicate.value !== true) continue;
      const selected =
        args.length === 3
          ? this.evaluateChecked(argumentAt(args, 2), scope)
          : ({ ok: true, value: item } as EvalResult<EngineValue>);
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
    value: EngineValue,
    expected: string,
  ): EvalResult<EngineValue> {
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `${operation} expected ${expected}, got ${typeof value}`,
      },
    };
  }

  private evaluateArgumentList(
    args: readonly ASTNode[],
    context: EvalContext,
  ): EvalResult<EngineValue[]> {
    const values: EngineValue[] = [];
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
  ): EvalResult<EngineValue> {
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
    left: EngineValue,
    right: EngineValue,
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
