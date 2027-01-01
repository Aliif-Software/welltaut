import type { ErrorCode } from '../constants';

export interface LiteralNode {
  type: 'Literal';
  value: number | string | boolean | null;
  /** Source lexeme for numeric literals. */
  raw?: string;
  /** Only the raw lexeme is representable. Decimal evaluation can parse it directly. */
  numericOverflow?: true;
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
}

export interface IndexExpressionNode {
  type: 'IndexExpression';
  object: ASTNode;
  index: number; // Non-negative integer literal.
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
