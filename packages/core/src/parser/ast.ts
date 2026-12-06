// AST Node types as defined in final-draft.md Section 5

import type { ErrorCode } from '../constants';

export interface LiteralNode {
  type: 'Literal';
  value: number | string | boolean | null;
  /** Source lexeme for numeric literals. */
  raw?: string;
}

export interface IdentifierNode {
  type: 'Identifier';
  name: string;
}

export interface UnaryExpressionNode {
  type: 'UnaryExpression';
  operator: '-' | '!';
  argument: ASTNode;
}

export interface BinaryExpressionNode {
  type: 'BinaryExpression';
  operator: '+' | '-' | '*' | '/' | '>' | '<' | '>=' | '<=' | '==' | '!=' | '&&' | '||';
  left: ASTNode;
  right: ASTNode;
}

export interface MemberExpressionNode {
  type: 'MemberExpression';
  object: ASTNode;
  property: string;
  optional: false; // optional chaining out of scope in v0.1
}

export interface IndexExpressionNode {
  type: 'IndexExpression';
  object: ASTNode;
  index: number; // non-negative integer literal only in v0.1
}

export interface WildcardExpressionNode {
  type: 'WildcardExpression';
  object: ASTNode; // example: Identifier('Invoices') for Invoices[*]
}

export interface CallExpressionNode {
  type: 'CallExpression';
  callee: string;
  args: ASTNode[];
}

export interface ConditionalExpressionNode {
  type: 'ConditionalExpression';
  test: ASTNode;
  consequent: ASTNode;
  alternate: ASTNode;
}

export type ASTNode =
  | LiteralNode
  | IdentifierNode
  | UnaryExpressionNode
  | BinaryExpressionNode
  | MemberExpressionNode
  | IndexExpressionNode
  | WildcardExpressionNode
  | CallExpressionNode
  | ConditionalExpressionNode;

// Parse result type
export interface ParseError {
  message: string;
  position: number;
  code?: ErrorCode;
}

export type ParseResult = { ok: true; node: ASTNode } | { ok: false; error: ParseError };
