import { AstNodeType } from '../constants';
import { ROW_WILDCARD } from '../core/path';
import type { ASTNode, CallExpressionNode } from '../parser/ast';

// Extract dependencies from AST
export function extractDependencies(ast: ASTNode): string[] {
  const deps = new Set<string>();

  const extract = (node: ASTNode): void => {
    switch (node.type) {
      case AstNodeType.Identifier:
        deps.add(node.name);
        break;

      case AstNodeType.UnaryExpression:
        extract(node.argument);
        break;

      case AstNodeType.MemberExpression: {
        const parentPath = getPathFromNode(node.object);
        if (parentPath === null) {
          extract(node.object);
        } else {
          deps.add(`${parentPath}.${node.property}`);
        }
        break;
      }

      case AstNodeType.IndexExpression: {
        const objPath = getPathFromNode(node.object);
        if (objPath === null) {
          extract(node.object);
        } else if (objPath.includes(ROW_WILDCARD)) {
          // Terminal subscripts index the array produced by the wildcard. Bind the
          // whole column so sparse membership changes also invalidate the result.
          let column = node.object;
          while (column.type === AstNodeType.IndexExpression) column = column.object;
          extract(column);
        } else {
          deps.add(`${objPath}[${node.index}]`);
        }
        break;
      }

      case AstNodeType.WildcardExpression: {
        const wildcardObjPath = getPathFromNode(node.object);
        if (wildcardObjPath === null) {
          extract(node.object);
        } else {
          deps.add(`${wildcardObjPath}[*]`);
        }
        break;
      }

      case AstNodeType.BinaryExpression:
        extract(node.left);
        extract(node.right);
        break;

      case AstNodeType.ConditionalExpression:
        extract(node.test);
        extract(node.consequent);
        extract(node.alternate);
        break;

      case AstNodeType.CallExpression:
        for (const arg of node.args) {
          extract(arg);
        }
        break;

      case AstNodeType.Literal:
        break;
    }
  };

  const getPathFromNode = (node: ASTNode): string | null => {
    switch (node.type) {
      case AstNodeType.Identifier:
        return node.name;
      case AstNodeType.MemberExpression: {
        const base = getPathFromNode(node.object);
        return base === null ? null : `${base}.${node.property}`;
      }
      case AstNodeType.IndexExpression: {
        const base = getPathFromNode(node.object);
        return base === null ? null : `${base}[${node.index}]`;
      }
      case AstNodeType.WildcardExpression: {
        const base = getPathFromNode(node.object);
        return base === null ? null : `${base}[*]`;
      }
      default:
        return null;
    }
  };

  extract(ast);
  return Array.from(deps);
}

export function extractCalledFunctions(ast: ASTNode): string[] {
  const callees = new Set<string>();
  visitCalls(ast, (node) => callees.add(node.callee));
  return Array.from(callees);
}

export function visitCalls(ast: ASTNode, onCall: (call: CallExpressionNode) => void): void {
  const visit = (node: ASTNode): void => {
    switch (node.type) {
      case AstNodeType.Literal:
      case AstNodeType.Identifier:
        break;
      case AstNodeType.UnaryExpression:
        visit(node.argument);
        break;
      case AstNodeType.BinaryExpression:
        visit(node.left);
        visit(node.right);
        break;
      case AstNodeType.ConditionalExpression:
        visit(node.test);
        visit(node.consequent);
        visit(node.alternate);
        break;
      case AstNodeType.MemberExpression:
      case AstNodeType.IndexExpression:
      case AstNodeType.WildcardExpression:
        visit(node.object);
        break;
      case AstNodeType.CallExpression:
        onCall(node);
        for (const arg of node.args) {
          visit(arg);
        }
        break;
    }
  };

  visit(ast);
}
