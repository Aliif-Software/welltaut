import type { DecimalShape } from '../../packages/core/src/core/model/value.js';
import type { ASTNode } from '../../packages/core/src/parser/ast.js';
export type { DecimalShape };
import type { DecimalOptions, Diagnostic, Input, Precision } from './protocol.mjs';

export type BinaryOperator = '+' | '-' | '*' | '/' | '>' | '<' | '>=' | '<=' | '==' | '!=' | '&&' | '||';
export interface OperatorConfig {
  precedence: number;
  associativity: 'left' | 'right' | 'none';
}
export interface ParserOptions {
  maxDepth?: number;
  keywordLiterals?: Readonly<Record<string, string | boolean | number | null>>;
  stringEscapes?: Readonly<Record<string, string>>;
  operators?: Partial<Record<BinaryOperator, OperatorConfig | null>>;
}

export interface SyntaxRequest {
  source: string;
  syntax?: ParserOptions;
}
export type ParseError = { position: number; message: string; code?: string };
export type EvaluationResult = { ok: true; value: Input; decimal?: true } | { ok: false; error: Diagnostic };
export interface EvaluationRequest extends SyntaxRequest {
  values?: Record<string, Input>;
  errors?: Record<string, Diagnostic>;
  decimal?: DecimalOptions;
  decimals?: Record<string, DecimalShape>;
  precision?: {
    paths: Record<string, Precision>;
    fromStandard?: Precision | null;
    fromDecimal?: Precision | null;
  };
  today?: string | null;
}

type Leaf =
  | { type: 'Literal'; value: string | number | boolean | null; raw?: string }
  | { type: 'Identifier'; name: string };
interface Nodes<Child> {
  UnaryExpression: { type: 'UnaryExpression'; operator: '-' | '!'; argument: Child };
  BinaryExpression: { type: 'BinaryExpression'; operator: BinaryOperator; left: Child; right: Child };
  ConditionalExpression: { type: 'ConditionalExpression'; test: Child; consequent: Child; alternate: Child };
  CallExpression: { type: 'CallExpression'; callee: string; args: Child[] };
  IndexExpression: { type: 'IndexExpression'; object: Child; index: number };
  MemberExpression: { type: 'MemberExpression'; object: Child; property: string };
  WildcardExpression: { type: 'WildcardExpression'; object: Child };
}
export type { ASTNode };
export type SyntaxNode = Leaf | { type: 'Number'; raw: string } | Nodes<number>[keyof Nodes<number>];
export type ParseReply =
  | { ok: true; error: ParseError }
  | { ok: true; nodes: SyntaxNode[]; root: number; dependencies: string[]; functions: string[] };
export type ParseResult = { ok: false; error: ParseError } | { ok: true; node: ASTNode };
export interface LazyArguments {
  nodes: SyntaxNode[];
  roots: number[];
  values: Record<string, Input>;
  errors: Record<string, Diagnostic>;
}

export function restoreSyntax(records: readonly SyntaxNode[]): ASTNode[] {
  const nodes: ASTNode[] = [];
  function child(id: number) {
    const node = nodes[id];
    if (!node) throw new TypeError('Invalid expression node reference');
    return node;
  }
  for (const record of records) {
    switch (record.type) {
      case 'Number':
        nodes.push({ type: 'Literal', value: Number(record.raw), raw: record.raw });
        break;
      case 'Literal':
      case 'Identifier':
        nodes.push(record);
        break;
      case 'UnaryExpression':
        nodes.push({ ...record, argument: child(record.argument) });
        break;
      case 'BinaryExpression':
        nodes.push({ ...record, left: child(record.left), right: child(record.right) });
        break;
      case 'ConditionalExpression':
        nodes.push({
          ...record,
          test: child(record.test),
          consequent: child(record.consequent),
          alternate: child(record.alternate),
        });
        break;
      case 'CallExpression':
        nodes.push({ ...record, args: record.args.map(child) });
        break;
      case 'MemberExpression':
      case 'IndexExpression':
      case 'WildcardExpression':
        nodes.push({ ...record, object: child(record.object) });
        break;
    }
  }
  return nodes;
}

const operators = new Set(['+', '-', '*', '/', '>', '<', '>=', '<=', '==', '!=', '&&', '||']);

// A manually assembled node has no original source. Emit explicit grouping
// and preserve the raw decimal lexeme when one is available.
export function expressionSource(node: ASTNode): string {
  switch (node.type) {
    case 'Literal':
      return node.raw ?? JSON.stringify(node.value);
    case 'Identifier':
      return node.name;
    case 'UnaryExpression':
      return '(' + node.operator + expressionSource(node.argument) + ')';
    case 'BinaryExpression':
      if (!operators.has(node.operator)) throw new TypeError('Unknown operator: ' + node.operator);
      return '(' + expressionSource(node.left) + ' ' + node.operator + ' ' + expressionSource(node.right) + ')';
    case 'ConditionalExpression':
      return (
        '(' +
        expressionSource(node.test) +
        '?' +
        expressionSource(node.consequent) +
        ':' +
        expressionSource(node.alternate) +
        ')'
      );
    case 'CallExpression':
      return node.callee + '(' + node.args.map(expressionSource).join(',') + ')';
    case 'IndexExpression':
      return expressionSource(node.object) + '[' + node.index + ']';
    case 'MemberExpression':
      return expressionSource(node.object) + '.' + node.property;
    case 'WildcardExpression':
      return expressionSource(node.object) + '[*]';
    default:
      throw new TypeError('Unknown AST node type');
  }
}
