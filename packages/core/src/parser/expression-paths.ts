import { AstNodeType } from '../constants';
import { type EvalError } from '../core/model';
import { isExactNumeric, type DecimalError } from '../precision/big-decimal';
import { type RuntimeValue } from '../precision/decimal-value';
import type { ASTNode } from './ast';

const failureOperandNames = new WeakMap<EvalError, readonly string[]>();

export function getScopedPath(node: ASTNode): string | null {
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

export function recordFailureOperands(error: EvalError, nodes: readonly ASTNode[]): EvalError {
  const refs: string[] = [];
  for (const node of nodes) {
    const ref = getScopedPath(node);
    if (ref === null) return error;
    if (!refs.includes(ref)) refs.push(ref);
  }
  if (refs.length > 0) failureOperandNames.set(error, refs);
  return error;
}

export function isExactNumericOrFiniteNumber(value: RuntimeValue): boolean {
  return isExactNumeric(value) || (typeof value === 'number' && Number.isFinite(value));
}

export function recordEqualityFailureOperands(error: EvalError, nodes: readonly ASTNode[]): EvalError {
  const refs: string[] = [];
  for (const node of nodes) {
    if (node.type === AstNodeType.Literal) continue;
    const ref = getScopedPath(node);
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

export function failEval(
  code: EvalError['code'],
  message: string,
  nodes?: readonly ASTNode[],
): { ok: false; error: EvalError } {
  const error: EvalError = { code, message };
  if (nodes?.length) recordFailureOperands(error, nodes);
  return { ok: false, error };
}

export function failDecimal(error: DecimalError, nodes?: readonly ASTNode[]): { ok: false; error: EvalError } {
  return failEval(error.code, error.message, nodes);
}

export function collectBadOperands(
  leftNode: ASTNode,
  rightNode: ASTNode,
  leftOk: boolean,
  rightOk: boolean,
): ASTNode[] {
  const bad: ASTNode[] = [];
  if (!leftOk) bad.push(leftNode);
  if (!rightOk) bad.push(rightNode);
  return bad;
}

export function getWildcardPath(node: ASTNode): string | null {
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

export function getPathFromNode(node: ASTNode): string {
  switch (node.type) {
    case AstNodeType.Identifier:
      return node.name;
    case AstNodeType.UnaryExpression:
      return `${node.operator}${getPathFromNode(node.argument)}`;
    case AstNodeType.MemberExpression:
      return `${getPathFromNode(node.object)}.${node.property}`;
    case AstNodeType.IndexExpression:
      return `${getPathFromNode(node.object)}[${node.index}]`;
    case AstNodeType.WildcardExpression:
      return `${getPathFromNode(node.object)}[*]`;
    default:
      return '';
  }
}
