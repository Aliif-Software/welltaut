import { AstNodeType, ErrorCode, RoundingMode } from '../constants';
import { containsValue, sameBuiltinValue, createElementIterationScope, isBuiltinEvaluator } from '../core/builtins';
import {
  FunctionName,
  PrecisionMode,
  type EvalResult,
  type IFunctionRegistryView,
  type ValueNode,
} from '../core/model';
import { isLargeSparseArray, mapArrayGraph, ownArrayIndices } from '../core/transaction-values';
import {
  addTermCounts,
  BigDecimal,
  DecimalArithmetic,
  DecimalError,
  isExactNumeric,
  type ExactNumeric,
} from '../precision/big-decimal';
import { encodeValue, type RuntimeValue } from '../precision/decimal-value';
import { isDefaultResultPrecision, PrecisionPolicy, type IPrecisionPolicy } from '../precision/precision-policy';
import type { ASTNode, BinaryExpressionNode, CallExpressionNode, ConditionalExpressionNode } from './ast';
import { failDecimal, failEval, getPathFromNode } from './expression-paths';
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

type AggregateTerm = { readonly value: ExactNumeric; readonly count: bigint };

function failExpected(
  operation: string,
  value: RuntimeValue,
  expected: string,
  nodes?: readonly ASTNode[],
): EvalResult<RuntimeValue> {
  return failEval(
    ErrorCode.EvalTypeMismatch,
    `${operation} expected ${expected}, got ${isExactNumeric(value) ? 'decimal' : typeof value}`,
    nodes,
  );
}

export interface NumericPrecisionContext {
  readonly policy: IPrecisionPolicy;
  getPrecision(path: string): PrecisionMode | undefined;
}

export class NumericEvaluation {
  selectedBranches: Map<ASTNode, ASTNode> | undefined;
  selectBranch(parent: ASTNode, selected: ASTNode) {
    if (this.shouldCheckPrecision()) (this.selectedBranches ??= new Map()).set(parent, selected);
  }

  expressionPrecisions: Map<ASTNode, ExpressionPrecision> | undefined;
  #itemPrecisions?: WeakMap<EvalContext, ExpressionPrecision>;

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
    if (Array.isArray(left) && Array.isArray(right)) {
      const equal = sameBuiltinValue(left, right, (a, b) => {
        if (
          this.decimal &&
          (isExactNumeric(a) || isExactNumeric(b)) &&
          (isExactNumeric(a) || typeof a === 'number') &&
          (isExactNumeric(b) || typeof b === 'number')
        ) {
          return this.decimal.compare(this.exactNumber(a), this.exactNumber(b)) === 0;
        }
        return a === b;
      });
      return { ok: true, value: equal };
    }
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

  #resolveExpressionPrecision(node: ASTNode, itemPrecision?: ExpressionPrecision): ExpressionPrecision {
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
        return node.operator === '-' ? this.#resolveExpressionPrecision(node.argument, itemPrecision) : undefined;
      case AstNodeType.BinaryExpression:
        if (!this.#isArithmetic(node.operator)) return undefined;
        return this.#combineExpressionPrecision(node, node.left, node.right, itemPrecision);
      case AstNodeType.ConditionalExpression:
        return this.#selectedPrecision(node, itemPrecision);
      case AstNodeType.CallExpression:
        return this.#resolveCallPrecision(node, itemPrecision);
      default:
        return undefined;
    }
  }

  #selectedPrecision(node: ASTNode, itemPrecision: ExpressionPrecision): ExpressionPrecision {
    const selected = this.selectedBranches?.get(node);
    return selected && this.#resolveExpressionPrecision(selected, itemPrecision);
  }

  #resolveCallPrecision(node: CallExpressionNode, itemPrecision: ExpressionPrecision): ExpressionPrecision {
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
        return args[0] && this.#resolveExpressionPrecision(args[0], itemPrecision);
      case FunctionName.SumIf: {
        const source = args[0] && this.#resolveExpressionPrecision(args[0], itemPrecision);
        if (source === null) return null;
        return args[2] ? this.expressionPrecisions?.get(node) : source;
      }
      case FunctionName.If:
      case FunctionName.Coalesce:
        return this.#selectedPrecision(node, itemPrecision);
      case FunctionName.Min:
      case FunctionName.Max:
      case FunctionName.Sum:
      case FunctionName.Avg:
      case FunctionName.Mod:
      case FunctionName.Power: {
        let result: ExpressionPrecision;
        for (let i = 0; i < args.length; i++) {
          const arg = args[i];
          if (arg) result = this.#combinePrecision(result, this.#resolveExpressionPrecision(arg, itemPrecision));
          if (result === null) break;
        }
        return result;
      }
      default:
        return undefined;
    }
  }

  #isArithmetic(operator: BinaryExpressionNode['operator']): boolean {
    return operator === '+' || operator === '-' || operator === '*' || operator === '/';
  }

  #combineExpressionPrecision(
    node: BinaryExpressionNode | ConditionalExpressionNode,
    first: ASTNode,
    second: ASTNode,
    itemPrecision: ExpressionPrecision,
  ): ExpressionPrecision {
    // SUM_IF projections bind $item to the source precision independently of the outer scope.
    const cache = itemPrecision === undefined ? (this.expressionPrecisions ??= new Map()) : undefined;
    if (cache?.has(node)) return cache.get(node);
    const left = this.#resolveExpressionPrecision(first, itemPrecision);
    const right = this.#resolveExpressionPrecision(second, itemPrecision);
    const result = this.#combinePrecision(left, right);
    cache?.set(node, result);
    return result;
  }

  #combinePrecision(left: ExpressionPrecision, right: ExpressionPrecision): ExpressionPrecision {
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
    const bindings = (this.#itemPrecisions ??= new WeakMap());
    if (bindings.has(scope)) return;
    if (node.args[2]) (this.expressionPrecisions ??= new Map()).set(node, undefined);
    const source = argumentAt(node.args, 0);
    bindings.set(scope, this.#resolveExpressionPrecision(source, bindings.get(context)));
  }

  evaluateIteration(node: CallExpressionNode, arg: ASTNode, scope: EvalContext): EvalResult<RuntimeValue> {
    if (!this.shouldCheckPrecision()) return this.evaluateChecked(arg, scope);
    const cache = this.expressionPrecisions;
    const branches = this.selectedBranches;
    this.expressionPrecisions = undefined;
    this.selectedBranches = undefined;
    try {
      const result = this.evaluateChecked(arg, scope);
      if (result.ok && arg === node.args[2] && cache) {
        cache.set(
          node,
          this.#combinePrecision(
            cache.get(node),
            this.#resolveExpressionPrecision(arg, this.#itemPrecisions?.get(scope)),
          ),
        );
      }
      return result;
    } finally {
      this.expressionPrecisions = cache;
      this.selectedBranches = branches;
    }
  }

  checkResultPrecision(
    node: CallExpressionNode | ConditionalExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> | null {
    if (!this.shouldCheckPrecision()) return null;
    if (this.#resolveExpressionPrecision(node, this.#itemPrecisions?.get(context)) !== null) return null;
    const name = node.type === AstNodeType.CallExpression ? node.callee : 'a conditional expression';
    return failEval(ErrorCode.EvalTypeMismatch, `Cannot mix precision modes in ${name}`);
  }

  checkNumericPrecision(node: BinaryExpressionNode, context: EvalContext): EvalResult<RuntimeValue> | null {
    if (!this.shouldCheckPrecision()) return null;
    const itemPrecision = this.#itemPrecisions?.get(context);
    const left = this.#resolveExpressionPrecision(node.left, itemPrecision);
    const right = this.#resolveExpressionPrecision(node.right, itemPrecision);
    if (this.#combinePrecision(left, right) !== null) return null;
    return failEval(
      ErrorCode.EvalTypeMismatch,
      left === null || right === null
        ? 'Cannot mix precision modes in a nested expression'
        : `Cannot mix precision modes ${left} and ${right}`,
    );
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
        return failExpected(name, condition.value, 'boolean', [argumentAt(node.args, 0)]);
      }
      const branch = argumentAt(node.args, condition.value ? 1 : 2);
      this.selectBranch(node, branch);
      return this.evaluateChecked(branch, context);
    }
    if (name === FunctionName.Coalesce) {
      this.selectedBranches?.delete(node);
      for (const arg of node.args) {
        const result = this.evaluateChecked(arg, context);
        if (result.ok && result.value !== null) this.selectBranch(node, arg);
        if (!result.ok || result.value !== null) return result;
      }
      return { ok: true, value: null };
    }

    if (ITERATORS.has(name)) return this.#evaluateExactIterator(node, context, arithmetic);

    if (!EXACT_FUNCTIONS.has(name)) return null;
    if (name === FunctionName.Round || name === FunctionName.Floor || name === FunctionName.Ceil) {
      return this.#evaluateExactRound(node, context, arithmetic);
    }
    const args = this.evaluateArgumentList(node.args, context);
    if (!args.ok) return args;
    if (name === FunctionName.Decimal) {
      const text = args.value[0];
      if (typeof text !== 'string') {
        return failExpected(name, text ?? null, 'string', [argumentAt(node.args, 0)]);
      }
      try {
        return { ok: true, value: arithmetic.parse(text) };
      } catch (error) {
        if (!(error instanceof DecimalError)) throw error;
        return failDecimal(error, [argumentAt(node.args, 0)]);
      }
    }
    if (name === FunctionName.Len) {
      const value = args.value[0];
      if (typeof value !== 'string' && !Array.isArray(value)) {
        return failExpected(name, value ?? null, 'string or array', [argumentAt(node.args, 0)]);
      }
      return { ok: true, value: arithmetic.fromInteger(BigInt(value.length)) };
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
        return failExpected(name, haystack ?? null, 'array or string with a text needle');
      }
      let operand: number | undefined;
      try {
        return {
          ok: true,
          value: containsValue(haystack, needle, (a, b) => {
            if ((isExactNumeric(a) || typeof a === 'number') && (isExactNumeric(b) || typeof b === 'number')) {
              operand = 0;
              const left = this.exactNumber(a);
              operand = 1;
              const right = this.exactNumber(b);
              operand = undefined;
              return arithmetic.compare(left, right) === 0;
            }
            return Object.is(a, b);
          }),
        };
      } catch (error) {
        if (!(error instanceof DecimalError)) throw error;
        return failDecimal(error, operand === undefined ? undefined : [argumentAt(node.args, operand)]);
      }
    }
    if (
      name === FunctionName.Sum ||
      name === FunctionName.Avg ||
      name === FunctionName.Count ||
      name === FunctionName.Min ||
      name === FunctionName.Max
    ) {
      return this.#aggregate(node, args.value, arithmetic);
    }
    let a: ExactNumeric;
    try {
      a = this.exactNumber(args.value[0] ?? null);
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return failDecimal(error, [argumentAt(node.args, 0)]);
    }
    let value: ExactNumeric;
    switch (name) {
      case FunctionName.Abs:
        value = arithmetic.absolute(a);
        break;
      case FunctionName.Mod: {
        let b: ExactNumeric;
        try {
          b = this.exactNumber(args.value[1] ?? null);
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          return failDecimal(error, [argumentAt(node.args, 1)]);
        }
        try {
          value = arithmetic.mod(a, b);
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          return failDecimal(
            error,
            error.code === ErrorCode.EvalDivisionByZero ? [argumentAt(node.args, 1)] : undefined,
          );
        }
        break;
      }
      case FunctionName.Power: {
        let b: ExactNumeric;
        try {
          b = this.exactNumber(args.value[1] ?? null);
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          return failDecimal(error, [argumentAt(node.args, 1)]);
        }
        try {
          value = arithmetic.power(a, b);
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          const culprit =
            error.code === ErrorCode.EvalDivisionByZero
              ? [argumentAt(node.args, 0)]
              : error.code === ErrorCode.EvalInvalidArgument
                ? [argumentAt(node.args, 1)]
                : undefined;
          return failDecimal(error, culprit);
        }
        break;
      }
      case FunctionName.Sqrt:
        try {
          value = arithmetic.sqrt(a);
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          return failDecimal(error, [argumentAt(node.args, 0)]);
        }
        break;
      default:
        throw new DecimalError(ErrorCode.EvalInvalidArguments, 'Unexpected decimal function');
    }
    return { ok: true, value };
  }

  #evaluateExactRound(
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
      return failDecimal(error, [operandNode]);
    }
    if (squareRoot && arithmetic.compare(value, new BigDecimal(0n, 0)) < 0) {
      return failEval(ErrorCode.EvalInvalidArgument, 'SQRT requires a non-negative value', [operandNode]);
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
      return failDecimal(error, [digitsNode]);
    }
    const scale = Number(places);
    if (places === null || !Number.isSafeInteger(scale)) {
      return failEval(ErrorCode.EvalInvalidArgument, 'ROUND requires an integer scale', [digitsNode]);
    }
    let mode = arithmetic.roundingMode;
    if (node.args.length === 3) {
      const modeNode = argumentAt(node.args, 2);
      const resolved = this.evaluateChecked(modeNode, context);
      if (!resolved.ok) return resolved;
      const rounding = Object.values(RoundingMode).find((item) => item === resolved.value);
      if (!rounding) {
        return failEval(ErrorCode.EvalInvalidArgument, 'Invalid ROUND mode', [modeNode]);
      }
      mode = rounding;
    }
    try {
      return { ok: true, value: round(scale, mode) };
    } catch (error) {
      if (!(error instanceof DecimalError) || error.code !== ErrorCode.EvalInvalidArgument) throw error;
      return failDecimal(error, [digitsNode]);
    }
  }

  #aggregate(node: CallExpressionNode, args: RuntimeValue[], arithmetic: DecimalArithmetic): EvalResult<RuntimeValue> {
    const name = node.callee;
    const extrema = name === FunctionName.Min || name === FunctionName.Max;
    const countOnly = name === FunctionName.Count;
    const terms: AggregateTerm[] = [];
    let best: ExactNumeric | null = null;
    let total = 0n;
    const zero = arithmetic.fromInteger(0n);
    const consider = (item: RuntimeValue) => {
      const value = this.exactNumber(item);
      const order = best === null ? 0 : arithmetic.compare(value, best);
      if (best === null || (name === FunctionName.Min ? order < 0 : order > 0)) best = value;
    };

    for (const [index, entry] of args.entries()) {
      if (entry === null) continue;
      try {
        if (!Array.isArray(entry)) {
          if (extrema) consider(entry);
          else {
            total = addTermCounts(total, 1n);
            if (!countOnly) terms.push({ value: this.exactNumber(entry), count: 1n });
          }
          continue;
        }
        // Count every edge, but compute each shared subtree only once. MIN
        // and MAX are independent of multiplicity and need no subtotal.
        let invalid: DecimalError | undefined;
        const term = mapArrayGraph<RuntimeValue, AggregateTerm>(
          entry,
          (current, lookup) => {
            let count = 0n;
            const parts: AggregateTerm[] = [];
            const indices = isLargeSparseArray(current) ? ownArrayIndices(current) : undefined;
            for (let j = 0; j < (indices?.length ?? current.length); j++) {
              const i = indices?.[j] ?? j;
              if (!Object.hasOwn(current, i)) continue;
              const item = current[i];
              if (item === null || item === undefined) continue;
              if (extrema) {
                if (!Array.isArray(item)) consider(item);
                continue;
              }
              const child = Array.isArray(item) ? lookup(item) : undefined;
              count = addTermCounts(count, child?.count ?? 1n);
              if (countOnly || invalid || child?.count === 0n) continue;
              try {
                parts.push(child ?? { value: this.exactNumber(item), count: 1n });
              } catch (error) {
                if (!(error instanceof DecimalError)) throw error;
                // Finish the bounded count so an oversized graph always fails as overflow.
                invalid = error;
              }
            }
            const value = parts.length && !invalid ? arithmetic.aggregateTerms(parts, false, true) : zero;
            return { value: value ?? zero, count };
          },
          () => {
            throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Cyclic array is not supported');
          },
        );
        if (invalid) throw invalid;
        total = addTermCounts(total, term.count);
        if (!countOnly && term.count) terms.push(term);
      } catch (error) {
        if (!(error instanceof DecimalError)) throw error;
        return failDecimal(error, [argumentAt(node.args, index)]);
      }
    }
    if (extrema) return { ok: true, value: best };
    return {
      ok: true,
      value: countOnly ? arithmetic.fromInteger(total) : arithmetic.aggregateTerms(terms, name === FunctionName.Avg),
    };
  }

  #evaluateExactIterator(
    node: CallExpressionNode,
    context: EvalContext,
    arithmetic: DecimalArithmetic,
  ): EvalResult<RuntimeValue> {
    const source = this.evaluateChecked(argumentAt(node.args, 0), context);
    if (!source.ok) return source;
    const name = node.callee;
    if (!Array.isArray(source.value)) {
      return failExpected(name, source.value, 'array', [argumentAt(node.args, 0)]);
    }
    const selectedValues: ExactNumeric[] = [];
    let count = 0n;
    const scope = createElementIterationScope(context);
    if (this.shouldCheckPrecision()) this.bindIteratorPrecision(node, context, scope);
    for (const item of source.value) {
      scope['$item'] = encodeValue(item, arithmetic);
      const predicate = this.evaluateIteration(node, argumentAt(node.args, 1), scope);
      if (!predicate.ok) return predicate;
      if (typeof predicate.value !== 'boolean') return failExpected(name, predicate.value, 'boolean');
      if (name === FunctionName.All && !predicate.value) return { ok: true, value: false };
      if (!predicate.value) continue;
      if (name === FunctionName.Any) return { ok: true, value: true };
      if (name === FunctionName.CountIf) count += 1n;
      if (name === FunctionName.SumIf) {
        const selected =
          node.args.length === 3
            ? this.evaluateIteration(node, argumentAt(node.args, 2), scope)
            : { ok: true as const, value: item };
        if (!selected.ok) return selected;
        try {
          selectedValues.push(this.exactNumber(selected.value));
        } catch (error) {
          if (!(error instanceof DecimalError)) throw error;
          return failDecimal(error, [argumentAt(node.args, node.args.length === 3 ? 2 : 0)]);
        }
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
