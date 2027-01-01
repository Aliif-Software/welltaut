import { ErrorCode } from '../constants';
import { isValidEngineValue } from '../core/field-guards';
import { type EvalResult, type ValueNode } from '../core/model';
import { compareWildcardPaths, selectedWildcard } from '../core/path';
import { wildcardMatcher } from '../graph/dependency-graph';
import { DecimalArithmetic, isExactNumeric } from '../precision/big-decimal';
import { decodeValue, type RuntimeValue } from '../precision/decimal-value';
import type {
  ASTNode,
  LiteralNode,
  IdentifierNode,
  MemberExpressionNode,
  IndexExpressionNode,
  WildcardExpressionNode,
} from './ast';
import { recordFailureOperands, getScopedPath, getWildcardPath } from './expression-paths';
import { type EvalContext } from './numeric-evaluation';

/** Resolves literals and reads from the current evaluation scope. */
export class ValueEvaluation {
  constructor(
    private readonly decimal: DecimalArithmetic | undefined,
    private readonly evaluateChecked: (node: ASTNode, context: EvalContext) => EvalResult<RuntimeValue>,
  ) {}

  private readValue(node: Extract<ValueNode, { kind: 'value' }>): RuntimeValue {
    return this.decimal ? decodeValue(node.value, node.decimal, this.decimal) : node.value;
  }

  evaluateLiteral(node: LiteralNode): EvalResult<RuntimeValue> {
    if (node.numericOverflow && node.raw) {
      if (this.decimal) return { ok: true, value: this.decimal.parse(node.raw) };
      return {
        ok: false,
        error: { code: ErrorCode.EvalNumericOverflow, message: 'Numeric literal exceeds Standard range' },
      };
    }
    const value =
      this.decimal && typeof node.value === 'number' ? this.decimal.parse(node.raw ?? String(node.value)) : node.value;
    return { ok: true, value };
  }

  evaluateIdentifier(node: IdentifierNode, context: EvalContext): EvalResult<RuntimeValue> {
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

  /** Exact declarations such as val[0] take precedence over indexing an array named val. */
  private evaluateScopedValue(
    node: MemberExpressionNode | IndexExpressionNode,
    context: EvalContext,
  ): EvalResult<RuntimeValue> | undefined {
    const scopedPath = getScopedPath(node);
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

  evaluateMemberExpression(node: MemberExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
    const fullWildcardPath = getWildcardPath(node);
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

    // JavaScript callers can supply records outside the typed evaluation context.
    const value: unknown = Object.hasOwn(obj, node.property) ? Reflect.get(obj, node.property) : undefined;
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

    // Let evaluateChecked report numeric overflow consistently with other expression results.
    if (typeof value === 'number' || isValidEngineValue(value)) return { ok: true, value };
    return {
      ok: false,
      error: {
        code: ErrorCode.EvalTypeMismatch,
        message: `Property "${node.property}" is not an engine value`,
        dependencyPath: node.property,
      },
    };
  }

  private evaluateWildcardPath(wildcardPath: string, context: EvalContext): EvalResult<RuntimeValue> {
    // A terminal collection wildcard is already bound to row keys by the engine.
    const rows = context[wildcardPath];
    if (rows?.kind === 'value' && Array.isArray(rows.value)) return { ok: true, value: rows.value };
    const selected = selectedWildcard.get(context);
    const values: RuntimeValue[] = [];
    const paths =
      selected?.name === wildcardPath ? selected.paths : Object.keys(context).filter(wildcardMatcher(wildcardPath));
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

  evaluateIndexExpression(node: IndexExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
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

  evaluateWildcardExpression(node: WildcardExpressionNode, context: EvalContext): EvalResult<RuntimeValue> {
    const wildcardPath = getWildcardPath(node);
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
}
