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
  identifiersOnly?: boolean;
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
  | { type: 'Literal'; value: string | number | boolean | null; raw?: string; numericOverflow?: true }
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
  decimal?: boolean;
  nodes: SyntaxNode[];
  roots: number[];
  decimals?: Record<string, DecimalShape>;
  values: Record<string, Input>;
  errors: Record<string, Diagnostic>;
}

export function restoreSyntax(records: readonly SyntaxNode[]): ASTNode[] {
  const nodes: ASTNode[] = [];
  const overflow = Symbol.for('welltaut.oversized');
  let oversized = false;
  function child(id: number) {
    const node = nodes[id];
    if (!node) throw new TypeError('Invalid expression node reference');
    oversized ||= Reflect.get(node, overflow) === true;
    return node;
  }
  for (const record of records) {
    oversized = false;
    switch (record.type) {
      case 'Number':
        nodes.push(
          Number.isFinite(Number(record.raw))
            ? { type: 'Literal', value: Number(record.raw), raw: record.raw }
            : { type: 'Literal', value: null, raw: record.raw, numericOverflow: true },
        );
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
    const node = nodes[nodes.length - 1];
    if (node && (oversized || (node.type === 'Literal' && node.numericOverflow))) {
      Object.defineProperty(node, overflow, { value: true });
    }
  }
  return nodes;
}

const operators = new Set(['+', '-', '*', '/', '>', '<', '>=', '<=', '==', '!=', '&&', '||']);

// A manually assembled node has no original source. Emit explicit grouping
// and preserve the raw decimal lexeme when one is available.
export function expressionSource(node: ASTNode, keyword?: (value: boolean | null) => string): string {
  const emit = (child: ASTNode) => expressionSource(child, keyword);
  switch (node.type) {
    case 'Literal':
      if (node.numericOverflow && node.raw && !Number.isFinite(Number(node.raw)) && !Number.isNaN(Number(node.raw)))
        return node.raw;
      if (typeof node.value === 'string') return '"' + node.value.replace(/["\\]/g, '\\$&') + '"';
      if (typeof node.value === 'number')
        return node.raw && Number(node.raw) === node.value ? node.raw : String(node.value);
      return keyword ? keyword(node.value) : String(node.value);
    case 'Identifier':
      return node.name;
    case 'UnaryExpression':
      return '(' + node.operator + emit(node.argument) + ')';
    case 'BinaryExpression':
      if (!operators.has(node.operator)) throw new TypeError('Unknown operator: ' + node.operator);
      return '(' + emit(node.left) + ' ' + node.operator + ' ' + emit(node.right) + ')';
    case 'ConditionalExpression':
      return '(' + emit(node.test) + '?' + emit(node.consequent) + ':' + emit(node.alternate) + ')';
    case 'CallExpression':
      return node.callee + '(' + node.args.map(emit).join(',') + ')';
    case 'IndexExpression':
      return emit(node.object) + '[' + node.index + ']';
    case 'MemberExpression':
      return emit(node.object) + '.' + node.property;
    case 'WildcardExpression':
      return emit(node.object) + '[*]';
    default:
      throw new TypeError('Unknown AST node type');
  }
}
