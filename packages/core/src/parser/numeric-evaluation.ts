import { AstNodeType, ErrorCode, RoundingMode } from '../constants';
import { countValues, createElementIterationScope, isBuiltinEvaluator } from '../core/builtins';
import {
  FunctionName,
  PrecisionMode,
  type EvalError,
  type EvalResult,
  type IFunctionRegistryView,
  type ValueNode,
} from '../core/model';
import {
  BigDecimal,
  DecimalArithmetic,
  DecimalError,
  isExactNumeric,
  type ExactNumeric,
} from '../precision/big-decimal';
import { encodeValue, type RuntimeValue } from '../precision/decimal-value';
import { isDefaultResultPrecision, PrecisionPolicy, type IPrecisionPolicy } from '../precision/precision-policy';
import type { ASTNode, BinaryExpressionNode, CallExpressionNode, ConditionalExpressionNode } from './ast';
import { getPathFromNode, recordFailureOperands } from './expression-paths';
export type EvalContext = Readonly<Record<string, ValueNode>>;
// Undefined is neutral. Null represents incompatible field precisions in a nested expression.
type ExpressionPrecision = PrecisionMode | null | undefined;

export const ITERATORS = new Set<string>([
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

export class NumericEvaluation {
  expressionPrecisions: Map<ASTNode, ExpressionPrecision> | undefined;
  private itemPrecisions?: WeakMap<EvalContext, ExpressionPrecision>;

  constructor(
    private readonly functionRegistry: IFunctionRegistryView,
    private readonly precisionContext: NumericPrecisionContext | undefined,
    private readonly decimal: DecimalArithmetic | undefined,
    private readonly evaluateChecked: (node: ASTNode, context: EvalContext) => EvalResult<RuntimeValue>,
  ) {}
  exactNumber(value: RuntimeValue): ExactNumeric {
    if (isExactNumeric(value)) return value;
    if (typeof value === 'number' && Number.isFinite(value) && this.decimal) {
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        throw new DecimalError(ErrorCode.EvalNumericOverflow, 'Cannot promote an unsafe integer');
      }
      return this.decimal.parse(String(value));
    }
    throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Expected a numeric value');
  }

  exactEquality(left: RuntimeValue, right: RuntimeValue): EvalResult<RuntimeValue> | null {
    if (!this.decimal || (!isExactNumeric(left) && !isExactNumeric(right))) return null;
    if (left === null || right === null) return { ok: true, value: false };
    const equal = this.decimal.compare(this.exactNumber(left), this.exactNumber(right)) === 0;
    return { ok: true, value: equal };
  }

  exactBinary(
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

  private resolveExpressionPrecision(node: ASTNode, itemPrecision?: ExpressionPrecision): ExpressionPrecision {
    if (!this.precisionContext) return undefined;
    switch (node.type) {
      case AstNodeType.Identifier:
      case AstNodeType.MemberExpression:
      case AstNodeType.IndexExpression:
      case AstNodeType.WildcardExpression: {
        const path = getPathFromNode(node);
        if (path === '$item' && itemPrecision !== undefined) return itemPrecision;
        return path ? this.precisionContext.getPrecision(path) : undefined;
      }
      case AstNodeType.UnaryExpression:
        return node.operator === '-' ? this.resolveExpressionPrecision(node.argument, itemPrecision) : undefined;
      case AstNodeType.BinaryExpression:
        if (!this.isArithmetic(node.operator)) return undefined;
        return this.combineExpressionPrecision(node, node.left, node.right, itemPrecision);
      case AstNodeType.ConditionalExpression:
        return this.combineExpressionPrecision(node, node.consequent, node.alternate, itemPrecision);
      case AstNodeType.CallExpression:
        return this.resolveCallPrecision(node, itemPrecision);
      default:
        return undefined;
    }
  }

  private resolveCallPrecision(node: CallExpressionNode, itemPrecision: ExpressionPrecision): ExpressionPrecision {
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
          if (arg) result = this.combinePrecision(result, this.resolveExpressionPrecision(arg, itemPrecision));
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
    const cache = itemPrecision === undefined ? (this.expressionPrecisions ??= new Map()) : undefined;
    if (cache?.has(node)) return cache.get(node);
    const left = this.resolveExpressionPrecision(first, itemPrecision);
    const right = this.resolveExpressionPrecision(second, itemPrecision);
    const result = this.combinePrecision(left, right);
    cache?.set(node, result);
    return result;
  }

  private combinePrecision(left: ExpressionPrecision, right: ExpressionPrecision): ExpressionPrecision {
    if (left === null || right === null) return null;
    if (left === undefined) return right;
    if (right === undefined || right === left) return left;
    return this.precisionContext?.policy.getResultPrecision(left, right);
  }

  shouldCheckPrecision(): boolean {
    if (!this.precisionContext) return false;
    const { policy } = this.precisionContext;
    return !(
      policy instanceof PrecisionPolicy &&
      policy.promotionEnabled &&
      isDefaultResultPrecision(policy.getResultPrecision)
    );
  }

  bindIteratorPrecision(node: CallExpressionNode, context: EvalContext, scope: EvalContext): void {
    // Each iterator reuses one scope. Nested iterators shadow $item only in their own scope.
    const bindings = (this.itemPrecisions ??= new WeakMap());
    if (bindings.has(scope)) return;
    const source = argumentAt(node.args, 0);
    bindings.set(scope, this.resolveExpressionPrecision(source, bindings.get(context)));
  }

  checkResultPrecision(
    node: CallExpressionNode | ConditionalExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> | null {
    if (!this.shouldCheckPrecision()) return null;
    if (this.resolveExpressionPrecision(node, this.itemPrecisions?.get(context)) !== null) return null;
    const name = node.type === AstNodeType.CallExpression ? node.callee : 'a conditional expression';
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `Cannot mix precision modes in ${name}`,
      },
    };
  }

  checkNumericPrecision(node: BinaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> | null {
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

  evaluateExactCall(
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
          error: recordFailureOperands({ code: error.code, message: error.message }, [argumentAt(node.args, 0)]),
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
        return this.aggregateTypeError(name, haystack ?? null, 'array or string with a text needle');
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
          error: recordFailureOperands({ code: error.code, message: error.message }, [argumentAt(node.args, 0)]),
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
            error: recordFailureOperands({ code: error.code, message: error.message }, [argumentAt(node.args, 0)]),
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
          error: recordFailureOperands({ code: ErrorCode.EvalInvalidArgument, message: 'Invalid ROUND mode' }, [
            modeNode,
          ]),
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
      if (typeof predicate.value !== 'boolean') return this.aggregateTypeError(name, predicate.value, 'boolean');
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

  private aggregateTypeError(operation: string, value: RuntimeValue, expected: string): EvalResult<RuntimeValue> {
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `${operation} expected ${expected}, got ${isExactNumeric(value) ? 'decimal' : typeof value}`,
      },
    };
  }

  evaluateArgumentList(args: readonly ASTNode[], context: EvalContext): EvalResult<RuntimeValue[]> {
    const values: RuntimeValue[] = [];
    for (const arg of args) {
      const result = this.evaluateChecked(arg, context);
      if (!result.ok) return result;
      values.push(result.value);
    }
    return { ok: true, value: values };
  }
}
