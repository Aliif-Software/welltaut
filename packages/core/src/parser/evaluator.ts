import { AstNodeType, ErrorCode } from '../constants';
import { isBuiltinEvaluator, isValidIsoDate } from '../core/builtins';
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
  type FunctionDefinition,
  type ValueNode,
} from '../core/model';
import type { PatternCache } from '../core/pattern-cache';
import { matchPattern } from '../core/pattern-engine';
import { createEvalRuntimeContext } from '../core/runtime-clock';
import { mapArrayGraph } from '../core/transaction-values';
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
import {
  collectBadOperands,
  failDecimal,
  failEval,
  isExactNumericOrFiniteNumber,
  recordEqualityFailureOperands,
  recordFailureOperands,
} from './expression-paths';
import { type EvalContext, type NumericPrecisionContext, ITERATORS, NumericEvaluation } from './numeric-evaluation';
import { hasOversizedLiteral } from './parser';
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
  | { readonly kind: 'overflow' }
  | { readonly kind: 'cycle' };

class CyclicArrayError extends Error {}

const NON_FINITE_NUMBER_MESSAGE = 'Expression produced a non-finite number';
function unsafeOperands(node: BinaryExpressionNode, left: RuntimeValue, right: RuntimeValue) {
  const safe = (value: RuntimeValue) =>
    typeof value !== 'number' || !Number.isInteger(value) || Number.isSafeInteger(value);
  return collectBadOperands(node.left, node.right, safe(left), safe(right));
}

const UNSUPPORTED_RETURN_MESSAGE = 'Custom function returned an unsupported value';
const CYCLIC_ARRAY_MESSAGE = 'Cyclic array is not supported';

function checkRuntimeArray(items: readonly RuntimeValue[]): ArrayCheckResult {
  try {
    return mapArrayGraph<RuntimeValue, ArrayCheckResult>(
      items,
      (current, lookup) => {
        let copy: RuntimeValue[] | null = null;
        for (let i = 0; i < current.length; i += 1) {
          const item = current[i];
          if (typeof item === 'number') {
            if (!Number.isFinite(item)) return { kind: 'overflow' };
            if (Object.is(item, -0)) (copy ??= current.slice())[i] = 0;
          } else if (Array.isArray(item)) {
            const nested = lookup(item);
            if (nested.kind === 'overflow') return nested;
            if (nested.kind === 'normalized') (copy ??= current.slice())[i] = nested.value;
          }
        }
        return copy === null ? { kind: 'clean' } : { kind: 'normalized', value: copy };
      },
      () => {
        throw new CyclicArrayError(CYCLIC_ARRAY_MESSAGE);
      },
    );
  } catch (error) {
    if (error instanceof CyclicArrayError) return { kind: 'cycle' };
    throw error;
  }
}

function normalizeCustomReturnValue(value: unknown): EvalResult<EngineValue> {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return failEval(ErrorCode.EvalNumericOverflow, NON_FINITE_NUMBER_MESSAGE);
    }
    return { ok: true, value: Object.is(value, -0) ? 0 : value };
  }
  if (!Array.isArray(value)) {
    return failEval(ErrorCode.EvalTypeMismatch, UNSUPPORTED_RETURN_MESSAGE);
  }
  // Single-pass iterative copy and validate avoids sparse-hole hangs, DAG blowup, and getter TOCTOU.
  const active = new Set<readonly unknown[]>([value]);
  const memo = new WeakMap<readonly unknown[], EngineValue[]>();
  const rootCopy: EngineValue[] = [];
  rootCopy.length = value.length;
  memo.set(value, rootCopy);
  const stack: { readonly source: readonly unknown[]; readonly target: EngineValue[]; index: number }[] = [
    { source: value, target: rootCopy, index: 0 },
  ];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index >= frame.source.length) {
      active.delete(frame.source);
      stack.pop();
      continue;
    }
    const i = frame.index++;
    if (!Object.hasOwn(frame.source, i)) {
      return failEval(ErrorCode.EvalTypeMismatch, UNSUPPORTED_RETURN_MESSAGE);
    }
    const item: unknown = frame.source[i];
    if (item === null || typeof item === 'boolean' || typeof item === 'string') {
      frame.target[i] = item;
      continue;
    }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) {
        return failEval(ErrorCode.EvalNumericOverflow, NON_FINITE_NUMBER_MESSAGE);
      }
      frame.target[i] = Object.is(item, -0) ? 0 : item;
      continue;
    }
    if (!Array.isArray(item) || active.has(item)) {
      return failEval(ErrorCode.EvalTypeMismatch, UNSUPPORTED_RETURN_MESSAGE);
    }
    const existing = memo.get(item);
    if (existing) {
      frame.target[i] = existing;
      continue;
    }
    const childCopy: EngineValue[] = [];
    childCopy.length = item.length;
    memo.set(item, childCopy);
    active.add(item);
    frame.target[i] = childCopy;
    stack.push({ source: item, target: childCopy, index: 0 });
  }
  return { ok: true, value: rootCopy };
}

export class Evaluator implements IEvaluator {
  readonly #runtime: EvalRuntimeContext;
  readonly #decimal?: DecimalArithmetic;
  readonly #numeric: NumericEvaluation;
  readonly #values: ValueEvaluation;
  readonly #nodeEvaluators: NodeEvaluatorMap;

  constructor(
    private functionRegistry: IFunctionRegistryView,
    precisionContext?: NumericPrecisionContext,
    runtime?: EvalRuntimeContext,
    decimal?: DecimalOptions,
  ) {
    this.#runtime = runtime ?? createEvalRuntimeContext();
    if (decimal !== undefined) {
      this.#decimal = decimal instanceof DecimalArithmetic ? decimal : new DecimalArithmetic(decimal);
    }

    const evaluate = (node: ASTNode, context: EvalContext) => this.#evaluateChecked(node, context);
    this.#numeric = new NumericEvaluation(functionRegistry, precisionContext, this.#decimal, evaluate);
    this.#values = new ValueEvaluation(this.#decimal, evaluate);
    this.#nodeEvaluators = {
      [AstNodeType.Literal]: (node) => this.#values.evaluateLiteral(node),
      [AstNodeType.Identifier]: (node, context) => this.#values.evaluateIdentifier(node, context),
      [AstNodeType.UnaryExpression]: (node, context) => this.#evaluateUnaryExpression(node, context),
      [AstNodeType.BinaryExpression]: (node, context) => this.#evaluateBinaryExpression(node, context),
      [AstNodeType.MemberExpression]: (node, context) => this.#values.evaluateMemberExpression(node, context),
      [AstNodeType.IndexExpression]: (node, context) => this.#values.evaluateIndexExpression(node, context),
      [AstNodeType.WildcardExpression]: (node, context) => this.#values.evaluateWildcardExpression(node, context),
      [AstNodeType.CallExpression]: (node, context) => this.#evaluateCallExpression(node, context),
      [AstNodeType.ConditionalExpression]: (node, context) => this.#evaluateConditionalExpression(node, context),
    };
  }

  evaluate(ast: ASTNode, context: EvalContext): EvaluationResult {
    // The same AST can run under different row scopes, including reentrant evaluation.
    if (!this.#decimal && hasOversizedLiteral(ast))
      return failEval(ErrorCode.EvalNumericOverflow, NON_FINITE_NUMBER_MESSAGE);
    const previous = this.#numeric.expressionPrecisions;
    const branches = this.#numeric.selectedBranches;
    this.#numeric.selectedBranches = undefined;
    this.#numeric.expressionPrecisions = undefined;
    try {
      const result = this.#evaluateChecked(ast, context);
      if (!result.ok) return result;
      if (!this.#decimal) return { ok: true, value: result.value as EngineValue };
      const { value, decimal } = encodeValue(result.value, this.#decimal);
      return { ok: true, value, ...(decimal ? { decimal } : {}) };
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return failDecimal(error);
    } finally {
      this.#numeric.selectedBranches = branches;
      this.#numeric.expressionPrecisions = previous;
    }
  }

  #evaluateChecked(node: ASTNode, context: EvalContext): EvalResult<RuntimeValue> {
    const result = this.#evaluateNodeUnchecked(node, context);
    if (!result.ok) return result;
    if (typeof result.value === 'number') {
      if (!Number.isFinite(result.value)) {
        return failEval(ErrorCode.EvalNumericOverflow, NON_FINITE_NUMBER_MESSAGE);
      }
      return Object.is(result.value, -0) ? { ok: true, value: 0 } : result;
    }
    if (Array.isArray(result.value)) {
      const checked = checkRuntimeArray(result.value);
      if (checked.kind === 'overflow') {
        return failEval(ErrorCode.EvalNumericOverflow, NON_FINITE_NUMBER_MESSAGE);
      }
      if (checked.kind === 'cycle') {
        return failEval(ErrorCode.EvalTypeMismatch, CYCLIC_ARRAY_MESSAGE);
      }
      if (checked.kind === 'normalized') {
        return { ok: true, value: checked.value };
      }
    }
    return result;
  }

  #evaluateNodeUnchecked(node: ASTNode, context: EvalContext): EvalResult<RuntimeValue> {
    if (!Object.hasOwn(this.#nodeEvaluators, node.type)) {
      return failEval(ErrorCode.EvalInvalidArguments, 'Unknown AST node type');
    }
    const evaluate = this.#nodeEvaluators[node.type] as (target: ASTNode, ctx: EvalContext) => EvalResult<RuntimeValue>;
    return evaluate(node, context);
  }

  #evaluateUnaryExpression(node: UnaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
    const argumentResult = this.#evaluateChecked(node.argument, context);
    if (!argumentResult.ok) return argumentResult;

    const value = argumentResult.value;

    switch (node.operator) {
      case '-':
        if (value === null) {
          return failEval(ErrorCode.EvalNullOperand, 'Unary minus cannot be applied to null', [node.argument]);
        }
        if (this.#decimal) {
          try {
            return { ok: true, value: this.#decimal.negate(this.#numeric.exactNumber(value)) };
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
            return failDecimal(error, [node.argument]);
          }
        }
        if (typeof value !== 'number') {
          return failEval(ErrorCode.EvalTypeMismatch, `Unary minus requires number, got ${typeof value}`, [
            node.argument,
          ]);
        }
        return { ok: true, value: -value };
      case '!':
        if (typeof value !== 'boolean') {
          return failEval(ErrorCode.EvalTypeMismatch, `Logical NOT requires boolean, got ${typeof value}`, [
            node.argument,
          ]);
        }
        return { ok: true, value: !value };
      default:
        return failEval(ErrorCode.EvalInvalidArguments, `Unknown unary operator: ${node.operator}`);
    }
  }

  #evaluateBinaryExpression(node: BinaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
    if (node.operator === '&&' || node.operator === '||') {
      return this.#evaluateLogicalBinary(node, context);
    }

    const leftResult = this.#evaluateChecked(node.left, context);
    if (!leftResult.ok) return leftResult;

    const rightResult = this.#evaluateChecked(node.right, context);
    if (!rightResult.ok) return rightResult;

    const left = leftResult.value;
    const right = rightResult.value;

    const numericHandler = Object.hasOwn(numericOperators, node.operator) ? numericOperators[node.operator] : undefined;
    if (numericHandler !== undefined) {
      const precisionError = this.#numeric.checkNumericPrecision(node, context);
      if (precisionError) return precisionError;
      if (this.#decimal && left !== null && right !== null) {
        try {
          return { ok: true, value: this.#numeric.exactBinary(node.operator, left, right, this.#decimal) };
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          const bad =
            error.code === ErrorCode.EvalDivisionByZero
              ? [node.right]
              : error.code === ErrorCode.EvalTypeMismatch
                ? collectBadOperands(
                    node.left,
                    node.right,
                    isExactNumericOrFiniteNumber(left),
                    isExactNumericOrFiniteNumber(right),
                  )
                : undefined;
          if (error.code === ErrorCode.EvalNumericOverflow)
            return failDecimal(error, unsafeOperands(node, left, right));
          return failDecimal(error, bad);
        }
      }
      const binaryResult = applyNumericBinary(node.operator, left, right, numericHandler);
      if (!binaryResult.ok) {
        const code = binaryResult.error.code;
        if (code === ErrorCode.EvalNullOperand) {
          recordFailureOperands(
            binaryResult.error,
            collectBadOperands(node.left, node.right, left !== null, right !== null),
          );
        } else if (code === ErrorCode.EvalTypeMismatch) {
          recordFailureOperands(
            binaryResult.error,
            collectBadOperands(node.left, node.right, typeof left === 'number', typeof right === 'number'),
          );
        } else if (code === ErrorCode.EvalDivisionByZero) {
          recordFailureOperands(binaryResult.error, [node.right]);
        }
      }
      return binaryResult;
    }

    switch (node.operator) {
      case '==':
      case '!=': {
        if (
          (Array.isArray(left) && Array.isArray(right)) ||
          ((typeof left === 'number' || isExactNumeric(left)) && (typeof right === 'number' || isExactNumeric(right)))
        ) {
          const precisionError = this.#numeric.checkNumericPrecision(node, context);
          if (precisionError) return precisionError;
        }
        try {
          if (node.operator === '==') {
            return this.#numeric.exactEquality(left, right) ?? evaluateEquality(left, right);
          }
          const equality = this.#numeric.exactEquality(left, right);
          return equality?.ok ? { ok: true, value: !equality.value } : evaluateInequality(left, right);
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          if (error.code === ErrorCode.EvalNumericOverflow)
            return failDecimal(error, unsafeOperands(node, left, right));
          const evalError: EvalError = { code: error.code, message: error.message };
          if (error.code === ErrorCode.EvalTypeMismatch) {
            const bad = collectBadOperands(
              node.left,
              node.right,
              isExactNumericOrFiniteNumber(left),
              isExactNumericOrFiniteNumber(right),
            );
            if (bad.length > 0) recordEqualityFailureOperands(evalError, bad);
          }
          return { ok: false, error: evalError };
        }
      }
      default:
        return failEval(ErrorCode.EvalInvalidArguments, `Unknown operator: ${node.operator}`);
    }
  }

  #evaluateLogicalBinary(node: BinaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
    const isAnd = node.operator === '&&';
    const label = isAnd ? 'Logical AND' : 'Logical OR';

    const leftResult = this.#evaluateChecked(node.left, context);
    if (!leftResult.ok) return leftResult;

    const left = leftResult.value;
    if (typeof left !== 'boolean') {
      return failEval(ErrorCode.EvalTypeMismatch, `${label} requires booleans, got ${typeof left}`, [node.left]);
    }

    if (isAnd && left === false) return { ok: true, value: false };
    if (!isAnd && left === true) return { ok: true, value: true };

    const rightResult = this.#evaluateChecked(node.right, context);
    if (!rightResult.ok) return rightResult;

    const right = rightResult.value;
    if (typeof right !== 'boolean') {
      return failEval(
        ErrorCode.EvalTypeMismatch,
        `${label} requires booleans, got ${typeof left} and ${typeof right}`,
        [node.right],
      );
    }

    return { ok: true, value: right };
  }

  #evaluateCallExpression(node: CallExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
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
    if (builtin && this.#numeric.shouldCheckPrecision()) {
      const result = this.#evaluateRegisteredCall(node, context, func, builtin);
      return result.ok ? (this.#numeric.checkResultPrecision(node, context) ?? result) : result;
    }
    return this.#evaluateRegisteredCall(node, context, func, builtin);
  }

  #evaluateRegisteredCall(
    node: CallExpressionNode,
    context: EvalContext,
    func: FunctionDefinition,
    builtin: boolean,
  ): EvalResult<RuntimeValue> {
    if (this.#decimal && builtin) {
      const result = this.#numeric.evaluateExactCall(node, context, this.#decimal);
      if (result !== null) return result;
    }

    let result: EvalResult<EngineValue>;
    if (func.mode === FunctionMode.Lazy) {
      const bindItem = builtin && this.#numeric.shouldCheckPrecision() && ITERATORS.has(node.callee);
      result = func.evaluate(node.args, {
        scope: context,
        runtime: this.#runtime,
        evaluate: (arg) => {
          if (builtin && (node.callee === FunctionName.If || node.callee === FunctionName.Coalesce)) {
            const result = this.#evaluateChecked(arg, context);
            if (node.callee === FunctionName.Coalesce) {
              if (result.ok && result.value !== null) this.#numeric.selectBranch(node, arg);
              else this.#numeric.selectedBranches?.delete(node);
            } else if (arg !== node.args[0]) this.#numeric.selectBranch(node, arg);
            return result as EvalResult<EngineValue>;
          }
          return bindItem
            ? (this.#evaluateChecked(arg, context) as EvalResult<EngineValue>)
            : this.evaluate(arg, context);
        },
        evaluateIn: (arg, scope) => {
          if (bindItem) this.#numeric.bindIteratorPrecision(node, context, scope);
          return bindItem
            ? (this.#numeric.evaluateIteration(node, arg, scope) as EvalResult<EngineValue>)
            : this.evaluate(arg, scope);
        },
      });
    } else {
      const argsResult = this.#numeric.evaluateArgumentList(node.args, context);
      if (!argsResult.ok) return argsResult;
      // A branded alias or a registry from the other module format must use this engine's cache and strict type checks.
      const match = builtin
        ? node.callee === FunctionName.Match
        : isBuiltinEvaluator(FunctionName.Match, func.evaluate);
      const args = argsResult.value as EngineValue[];
      const dateAdd = builtin && node.callee === FunctionName.DateAdd;
      if (
        dateAdd &&
        typeof args[0] === 'string' &&
        (typeof args[1] === 'number' || isExactNumeric(args[1])) &&
        !isValidIsoDate(args[0])
      ) {
        return failEval(ErrorCode.EvalInvalidArgument, 'DATE_ADD received an invalid date', [node.args[0]!]);
      }
      if (this.#decimal) {
        for (const [index, value] of argsResult.value.entries()) {
          try {
            args[index] = this.#encodeFunctionArgument(node.callee, value, index, builtin || match);
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
            return failDecimal(error, [node.args[index]!]);
          }
        }
      }
      result = match ? matchPattern(args[0], args[1], patternCaches.get(this)) : func.evaluate(args, this.#runtime);
      if (dateAdd && !result.ok && result.error.code === ErrorCode.EvalInvalidArgument) {
        recordFailureOperands(result.error, [node.args[1]!]);
      }
    }

    // Initial compilation writes results directly. Validate and detach callback return values here.
    if (!builtin && result.ok) {
      return normalizeCustomReturnValue(result.value);
    }
    if (
      this.#decimal &&
      result.ok &&
      typeof result.value === 'number' &&
      builtin &&
      node.callee !== FunctionName.ToNumber
    ) {
      return { ok: true, value: this.#decimal.fromInteger(BigInt(result.value)) };
    }
    return result;
  }

  #encodeFunctionArgument(name: string, value: RuntimeValue, index: number, builtin: boolean): EngineValue {
    const encodeScalar = (item: RuntimeValue): EngineValue => {
      if (isExactNumeric(item) && this.#decimal) {
        if (builtin && name === FunctionName.DateAdd && index === 1) {
          const integer = this.#decimal.toInteger(item);
          const count = Number(integer);
          if (integer !== null && Number.isSafeInteger(count)) return count;
          throw new DecimalError(ErrorCode.EvalInvalidArgument, 'DATE_ADD requires an integer day offset');
        }
        if (!builtin || name === FunctionName.Text || name === FunctionName.ToNumber) {
          return this.#decimal.materialize(item).toString();
        }
        throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Use TEXT to pass a decimal to a text function');
      }
      return item as EngineValue;
    };
    if (!Array.isArray(value)) return encodeScalar(value);
    return mapArrayGraph<RuntimeValue, EngineValue[]>(
      value,
      (current, lookup) => current.map((item) => (Array.isArray(item) ? lookup(item) : encodeScalar(item))),
      () => {
        throw new DecimalError(ErrorCode.EvalTypeMismatch, CYCLIC_ARRAY_MESSAGE);
      },
    );
  }

  #evaluateConditionalExpression(node: ConditionalExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
    const testResult = this.#evaluateChecked(node.test, context);
    if (!testResult.ok) return testResult;
    if (typeof testResult.value !== 'boolean') {
      return failEval(ErrorCode.EvalTypeMismatch, 'Ternary condition must evaluate to a boolean', [node.test]);
    }

    const branch = testResult.value ? node.consequent : node.alternate;
    this.#numeric.selectBranch(node, branch);
    return this.#evaluateChecked(branch, context);
  }
}
