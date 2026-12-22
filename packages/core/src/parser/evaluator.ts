import { AstNodeType, ErrorCode } from '../constants';
import { isBuiltinEvaluator } from '../core/builtins';
import { isValidEngineValue } from '../core/field-guards';
import {
  ArityKind,
  FunctionMode,
  FunctionName,
  type EvalError,
  type EvalResult,
  type EvalRuntimeContext,
  type EngineValue,
  type DecimalShape,
  type IFunctionRegistryView,
  type ValueNode,
} from '../core/model';
import type { PatternCache } from '../core/pattern-cache';
import { matchPattern } from '../core/pattern-engine';
import { createEvalRuntimeContext } from '../core/runtime-clock';
import { cloneValue } from '../core/transaction';
import { DecimalArithmetic, DecimalError, isExactNumeric, type DecimalOptions } from '../precision/big-decimal';
import { encodeValue, type RuntimeValue } from '../precision/decimal-value';
import type {
  ASTNode,
  UnaryExpressionNode,
  BinaryExpressionNode,
  CallExpressionNode,
  ConditionalExpressionNode,
} from './ast';
import { numericOperators, applyNumericBinary, evaluateEquality, evaluateInequality } from './binary-operators';
import { recordFailureOperands, recordEqualityFailureOperands, isExactNumericOrFiniteNumber } from './expression-paths';
import { type EvalContext, type NumericPrecisionContext, ITERATORS, NumericEvaluation } from './numeric-evaluation';
import { ValueEvaluation } from './value-evaluation';

export { takeFailureOperands } from './expression-paths';
export type { NumericPrecisionContext } from './numeric-evaluation';

// Only engine-owned evaluators receive a cache. No callback or shared
// registry can retain cache access through a public runtime context.
const patternCaches = new WeakMap<Evaluator, PatternCache>();
export { patternCaches };

export interface IEvaluator {
  evaluate(ast: ASTNode, context: Readonly<Record<string, ValueNode>>): EvalResult<EngineValue>;
}

type EvaluationResult = EvalResult<EngineValue> & { readonly decimal?: DecimalShape };
type TypedNodeEvaluator<T extends ASTNode> = (node: T, context: EvalContext) => EvalResult<RuntimeValue>;

type NodeEvaluatorMap = {
  [K in AstNodeType]: TypedNodeEvaluator<Extract<ASTNode, { type: K }>>;
};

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

function normalizeCustomReturnValue(value: unknown): EvalResult<EngineValue> {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        error: { code: ErrorCode.EvalNumericOverflow, message: 'Expression produced a non-finite number' },
      };
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (Array.isArray(value)) {
    let hasNonFinite = false;
    const valid = isValidEngineValue(value, undefined, (items) => {
      for (let i = 0; i < items.length; i += 1) {
        if (Object.hasOwn(items, i) && typeof items[i] === 'number' && !Number.isFinite(items[i])) {
          hasNonFinite = true;
          return false;
        }
      }
      return true;
    });
    if (!valid) {
      return {
        ok: false,
        error: hasNonFinite
          ? { code: ErrorCode.EvalNumericOverflow, message: 'Expression produced a non-finite number' }
          : { code: ErrorCode.EvalTypeMismatch, message: 'Custom function returned an unsupported value' },
      };
    }
    return { ok: true, value: cloneValue(value) as EngineValue };
  }
  return {
    ok: false,
    error: { code: ErrorCode.EvalTypeMismatch, message: 'Custom function returned an unsupported value' },
  };
}

export class Evaluator implements IEvaluator {
  private readonly runtime: EvalRuntimeContext;
  private readonly decimal?: DecimalArithmetic;
  private readonly numeric: NumericEvaluation;
  private readonly values: ValueEvaluation;

  constructor(
    private functionRegistry: IFunctionRegistryView,
    precisionContext?: NumericPrecisionContext,
    runtime?: EvalRuntimeContext,
    decimal?: DecimalOptions,
  ) {
    this.runtime = runtime ?? createEvalRuntimeContext();
    if (decimal !== undefined) {
      this.decimal = decimal instanceof DecimalArithmetic ? decimal : new DecimalArithmetic(decimal);
    }

    const evaluate = (node: ASTNode, context: EvalContext) => this.evaluateChecked(node, context);
    this.numeric = new NumericEvaluation(functionRegistry, precisionContext, this.decimal, evaluate);
    this.values = new ValueEvaluation(this.decimal, evaluate);
  }

  evaluate(ast: ASTNode, context: EvalContext): EvaluationResult {
    // The same AST can run under different row scopes, including reentrant evaluation.
    const previous = this.numeric.expressionPrecisions;
    this.numeric.expressionPrecisions = undefined;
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
      this.numeric.expressionPrecisions = previous;
    }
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
    [AstNodeType.Literal]: (node) => this.values.evaluateLiteral(node),
    [AstNodeType.Identifier]: (node, context) => this.values.evaluateIdentifier(node, context),
    [AstNodeType.UnaryExpression]: (node, context) => this.evaluateUnaryExpression(node, context),
    [AstNodeType.BinaryExpression]: (node, context) => this.evaluateBinaryExpression(node, context),
    [AstNodeType.MemberExpression]: (node, context) => this.values.evaluateMemberExpression(node, context),
    [AstNodeType.IndexExpression]: (node, context) => this.values.evaluateIndexExpression(node, context),
    [AstNodeType.WildcardExpression]: (node, context) => this.values.evaluateWildcardExpression(node, context),
    [AstNodeType.CallExpression]: (node, context) => this.evaluateCallExpression(node, context),
    [AstNodeType.ConditionalExpression]: (node, context) => this.evaluateConditionalExpression(node, context),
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
    const evaluate = this.nodeEvaluators[node.type] as (target: ASTNode, ctx: EvalContext) => EvalResult<RuntimeValue>;
    return evaluate(node, context);
  }

  private evaluateUnaryExpression(node: UnaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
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
            return { ok: true, value: this.decimal.negate(this.numeric.exactNumber(value)) };
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
            return {
              ok: false,
              error: recordFailureOperands({ code: error.code, message: error.message }, [node.argument]),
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

  private evaluateBinaryExpression(node: BinaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
    if (node.operator === '&&' || node.operator === '||') {
      return this.evaluateLogicalBinary(node, context);
    }

    const leftResult = this.evaluateChecked(node.left, context);
    if (!leftResult.ok) return leftResult;

    const rightResult = this.evaluateChecked(node.right, context);
    if (!rightResult.ok) return rightResult;

    const left = leftResult.value;
    const right = rightResult.value;

    const numericHandler = Object.hasOwn(numericOperators, node.operator) ? numericOperators[node.operator] : undefined;
    if (numericHandler !== undefined) {
      const precisionError = this.numeric.checkNumericPrecision(node, context);
      if (precisionError) return precisionError;
      if (this.decimal && left !== null && right !== null) {
        try {
          return { ok: true, value: this.numeric.exactBinary(node.operator, left, right, this.decimal) };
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
      const binaryResult = applyNumericBinary(node.operator, left, right, numericHandler);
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
          const precisionError = this.numeric.checkNumericPrecision(node, context);
          if (precisionError) return precisionError;
        }
        let equalityResult: EvalResult<RuntimeValue>;
        try {
          if (node.operator === '==') {
            equalityResult = this.numeric.exactEquality(left, right) ?? evaluateEquality(left, right);
          } else {
            const equality = this.numeric.exactEquality(left, right);
            equalityResult = equality?.ok ? { ok: true, value: !equality.value } : evaluateInequality(left, right);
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

  private evaluateLogicalBinary(node: BinaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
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

  private evaluateCallExpression(node: CallExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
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
      const precisionError = this.numeric.checkResultPrecision(node, context);
      if (precisionError) return precisionError;
    }
    if (this.decimal && builtin) {
      const result = this.numeric.evaluateExactCall(node, context, this.decimal);
      if (result !== null) return result;
    }

    let result: EvalResult<EngineValue>;
    if (func.mode === FunctionMode.Lazy) {
      const bindItem = builtin && this.numeric.shouldCheckPrecision() && ITERATORS.has(node.callee);
      result = func.evaluate(node.args, {
        scope: context,
        runtime: this.runtime,
        evaluate: (arg) => this.evaluate(arg, context),
        evaluateIn: (arg, scope) => {
          if (bindItem) this.numeric.bindIteratorPrecision(node, context, scope);
          return this.evaluate(arg, scope);
        },
      });
    } else {
      const argsResult = this.numeric.evaluateArgumentList(node.args, context);
      if (!argsResult.ok) return argsResult;
      // A branded alias or a registry from the other module format must use this engine's cache and strict type checks.
      const match = builtin
        ? node.callee === FunctionName.Match
        : isBuiltinEvaluator(FunctionName.Match, func.evaluate);
      const args = this.decimal
        ? argsResult.value.map((value, index) =>
            this.encodeFunctionArgument(node.callee, value, index, builtin || match),
          )
        : (argsResult.value as EngineValue[]);
      result = match ? matchPattern(args[0], args[1], patternCaches.get(this)) : func.evaluate(args, this.runtime);
    }

    // Initial compilation writes results directly. Validate and detach callback return values here.
    if (!builtin && result.ok) {
      return normalizeCustomReturnValue(result.value);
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

  private encodeFunctionArgument(name: string, value: RuntimeValue, index: number, builtin: boolean): EngineValue {
    if (isExactNumeric(value) && this.decimal) {
      if (builtin && name === FunctionName.DateAdd && index === 1) {
        const integer = this.decimal.toInteger(value);
        const count = Number(integer);
        if (integer !== null && Number.isSafeInteger(count)) return count;
        throw new DecimalError(ErrorCode.EvalInvalidArgument, 'DATE_ADD requires an integer day offset');
      }
      if (!builtin || name === FunctionName.Text || name === FunctionName.ToNumber) {
        return this.decimal.materialize(value).toString();
      }
      throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Use TEXT to pass a decimal to a text function');
    }
    if (Array.isArray(value)) return value.map((item) => this.encodeFunctionArgument(name, item, index, builtin));
    return value as EngineValue;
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

    const precisionError = this.numeric.checkResultPrecision(node, context);
    if (precisionError) return precisionError;
    const branch = testResult.value ? node.consequent : node.alternate;
    return this.evaluateChecked(branch, context);
  }
}
