import { AstNodeType, ErrorCode } from '../constants';
import { WtProtocolError } from '../core/errors';
import { parseRowIndex } from '../core/path';
import type { ASTNode, BinaryExpressionNode, CallExpressionNode, LiteralNode, ParseResult } from './ast';
import {
  type BinaryOperator,
  type BinaryOperatorConfig,
  type ParserOptions,
  MAX_EXPRESSION_DEPTH,
  DEFAULT_BINARY_OPERATORS,
  DEFAULT_STRING_ESCAPES,
  DEFAULT_KEYWORD_LITERALS,
  sortOperatorTokens,
  mergeOperatorTables,
} from './parser-options';
export {
  MAX_EXPRESSION_DEPTH,
  type ParserBinaryOperator,
  type BinaryOperatorConfig,
  type ParserOptions,
  type Associativity,
} from './parser-options';

const oversized = new WeakSet<ASTNode>();
export function hasOversizedLiteral(ast: ASTNode): boolean {
  return oversized.has(ast) || Reflect.get(ast, Symbol.for('welltaut.oversized')) === true;
}

export class Parser {
  private oversizedLiteral = false;
  private input: string = '';
  private position: number = 0;
  private readonly binaryOperators: Readonly<Record<BinaryOperator, BinaryOperatorConfig>>;
  private readonly operatorTokens: readonly BinaryOperator[];
  private readonly keywordLiterals: Readonly<Record<string, LiteralNode['value']>>;
  private readonly stringEscapes: Readonly<Record<string, string>>;
  private readonly maxDepth: number;
  private depth = 0;

  private readonly accessParsers: Readonly<Record<string, (node: ASTNode) => ASTNode>> = {
    '.': (node) => this.parseMemberAccess(node),
    '[': (node) => this.parseIndexAccess(node),
  };

  private readonly indexParsers: Readonly<Record<string, (object: ASTNode) => ASTNode>> = {
    '*': (object) => this.parseWildcardAccess(object),
    '-': () => this.error('Negative indices are not supported'),
  };

  constructor(options: ParserOptions = {}) {
    this.binaryOperators = mergeOperatorTables(DEFAULT_BINARY_OPERATORS, options.operators);
    this.operatorTokens = sortOperatorTokens(Object.keys(this.binaryOperators) as BinaryOperator[]);
    this.keywordLiterals = { ...DEFAULT_KEYWORD_LITERALS, ...options.keywordLiterals };
    this.stringEscapes = { ...DEFAULT_STRING_ESCAPES, ...options.stringEscapes };
    const maxDepth = options.maxDepth ?? MAX_EXPRESSION_DEPTH;
    if (!Number.isInteger(maxDepth) || maxDepth < 4) {
      throw new WtProtocolError(
        ErrorCode.CompileInvalidMetadata,
        `Invalid parser maxDepth: expected an integer of at least 4, got ${String(maxDepth)}`,
      );
    }
    this.maxDepth = maxDepth;
  }

  private parenthesizedNodes = new WeakSet<ASTNode>();

  parse(input: string): ParseResult {
    this.input = input;
    this.oversizedLiteral = false;
    this.position = 0;
    this.depth = 0;
    this.parenthesizedNodes = new WeakSet<ASTNode>();

    if (this.input.trim() === '') {
      return {
        ok: false,
        error: { message: 'Empty expression', position: 0 },
      };
    }

    try {
      const node = this.parseExpression();
      this.skipWhitespace();

      if (this.position < this.input.length) {
        return {
          ok: false,
          error: {
            message: `Unexpected token at position ${this.position}`,
            position: this.position,
          },
        };
      }

      if (this.oversizedLiteral) oversized.add(node);
      return { ok: true, node };
    } catch (error) {
      if (error instanceof ParseErrorException) {
        return {
          ok: false,
          error: {
            message: error.message,
            position: error.position,
            ...(error.code ? { code: error.code } : {}),
          },
        };
      }
      throw error;
    } finally {
      // A long-lived engine must not retain the last speculative expression.
      this.input = '';
      this.position = 0;
    }
  }

  private withDepth<T>(fn: () => T): T {
    if (++this.depth > this.maxDepth) {
      this.depth--;
      this.error('Expression nesting exceeds maximum depth', ErrorCode.ParseMaxDepthExceeded);
    }
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  // Expression parsing with operator precedence
  // Lowest: ternary, then binary operators by precedence table.
  private parseExpression(): ASTNode {
    return this.withDepth(() => this.parseConditional());
  }

  private parseConditional(): ASTNode {
    return this.withDepth(() => {
      const test = this.parseBinaryExpression(-Infinity);

      this.skipWhitespace();
      if (this.match('?')) {
        const consequent = this.parseConditional();
        this.skipWhitespace();
        if (!this.match(':')) {
          this.error('Expected ":" in ternary expression');
        }
        const alternate = this.parseConditional();
        return { type: AstNodeType.ConditionalExpression, test, consequent, alternate };
      }

      return test;
    });
  }

  // Precedence-climbing parser for binary operators.
  // See https://eli.thegreenplace.net/2012/08/02/parsing-expressions-by-precedence-climbing
  private parseBinaryExpression(minimumPrecedence: number, inclusive = true): ASTNode {
    return this.withDepth(() => {
      let left = this.parseUnary();
      let chainDepth = 0;

      while (true) {
        this.skipWhitespace();
        const operator = this.matchOperatorFromTable();

        if (operator === undefined) {
          return left;
        }

        const operatorConfig = this.binaryOperators[operator];
        if (
          operatorConfig.precedence < minimumPrecedence ||
          (!inclusive && operatorConfig.precedence === minimumPrecedence)
        ) {
          // Rollback: the operator belongs to an outer level.
          this.position -= operator.length;
          return left;
        }

        // Non-associative operators cannot be chained unless explicitly parenthesized.
        if (
          operatorConfig.associativity === 'none' &&
          left.type === AstNodeType.BinaryExpression &&
          !this.parenthesizedNodes.has(left)
        ) {
          const leftNode = left as BinaryExpressionNode;
          const leftConfig = this.binaryOperators[leftNode.operator];
          if (leftConfig?.precedence === operatorConfig.precedence && leftConfig.associativity === 'none') {
            this.error('Comparison operators cannot be chained');
          }
        }

        chainDepth += 1;
        if (this.depth + chainDepth > this.maxDepth) {
          this.error('Expression nesting exceeds maximum depth', ErrorCode.ParseMaxDepthExceeded);
        }

        const right = this.parseBinaryExpression(operatorConfig.precedence, operatorConfig.associativity === 'right');
        left = this.createBinaryExpression(operator, left, right);
      }
    });
  }

  private parseUnary(): ASTNode {
    return this.withDepth(() => {
      this.skipWhitespace();

      // Unary minus: -expr
      // Keep negative number literals intact (e.g., -5).
      if (this.peek() === '-' && !this.isDigit(this.input[this.position + 1] ?? '\0')) {
        this.position++;
        const argument = this.parseUnary();
        return { type: AstNodeType.UnaryExpression, operator: '-', argument };
      }

      // Unary NOT: !expr (but not !=, which is handled by the binary operator table).
      if (this.peek() === '!' && this.input[this.position + 1] !== '=') {
        this.position++;
        const argument = this.parseUnary();
        return { type: AstNodeType.UnaryExpression, operator: '!', argument };
      }

      return this.parsePrimaryWithAccess();
    });
  }

  private parsePrimaryWithAccess(): ASTNode {
    const primary = this.parsePrimary();
    return this.parseAccessChain(primary);
  }

  private parsePrimary(): ASTNode {
    this.skipWhitespace();

    if (this.isIdentifierStart()) {
      return this.parseIdentifierLike();
    }

    if (this.canStartNumber()) {
      return this.parseNumberLiteral();
    }

    if (this.isQuote(this.peek())) {
      return this.parseStringLiteral();
    }

    if (this.match('(')) {
      return this.parseParenthesizedExpression();
    }

    if (this.position >= this.input.length) {
      this.error('Unexpected end of expression');
    }

    this.error(`Unexpected character: ${this.peek()}`);
  }

  private parseIdentifierLike(): ASTNode {
    const name = this.parseIdentifier();

    if (this.match('(')) {
      return this.parseCallExpression(name);
    }

    if (Object.hasOwn(this.keywordLiterals, name)) {
      const literalValue = this.keywordLiterals[name];
      if (literalValue !== undefined) {
        return { type: AstNodeType.Literal, value: literalValue };
      }
    }

    return { type: AstNodeType.Identifier, name };
  }

  private parseParenthesizedExpression(): ASTNode {
    const expression = this.parseExpression();
    this.skipWhitespace();

    if (!this.match(')')) {
      this.error('Expected closing parenthesis');
    }

    this.parenthesizedNodes.add(expression);
    return expression;
  }

  private parseCallExpression(callee: string): CallExpressionNode {
    const args: ASTNode[] = [];

    this.skipWhitespace();

    if (this.peek() === ')') {
      this.consume(')');
      return { type: AstNodeType.CallExpression, callee, args };
    }

    while (true) {
      this.skipWhitespace();
      args.push(this.parseExpression());

      this.skipWhitespace();
      if (this.match(')')) {
        break;
      }

      if (!this.match(',')) {
        this.error('Expected comma or closing parenthesis');
      }
    }

    return { type: AstNodeType.CallExpression, callee, args };
  }

  private parseAccessChain(node: ASTNode): ASTNode {
    let current = node;
    let chainDepth = 0;

    while (true) {
      this.skipWhitespace();
      const parseAccess = this.accessParsers[this.peek()];

      if (parseAccess === undefined) {
        return current;
      }

      chainDepth += 1;
      if (this.depth + chainDepth > this.maxDepth) {
        this.error('Expression nesting exceeds maximum depth', ErrorCode.ParseMaxDepthExceeded);
      }

      current = parseAccess(current);
    }
  }

  private parseMemberAccess(object: ASTNode): ASTNode {
    this.consume('.');
    this.skipWhitespace();

    return {
      type: AstNodeType.MemberExpression,
      object,
      property: this.parseIdentifier(),
    };
  }

  private parseIndexAccess(object: ASTNode): ASTNode {
    this.consume('[');
    this.skipWhitespace();

    const parseKnownIndex = this.indexParsers[this.peek()];

    if (parseKnownIndex !== undefined) {
      return parseKnownIndex(object);
    }

    if (this.isDigit(this.peek())) {
      return this.parseNumericIndexAccess(object);
    }

    if (this.isAlpha(this.peek())) {
      this.error('Dynamic indices are not supported');
    }

    this.error('Invalid index expression');
  }

  private parseWildcardAccess(object: ASTNode): ASTNode {
    this.consume('*');
    this.skipWhitespace();

    if (!this.match(']')) {
      this.error('Expected closing bracket after wildcard');
    }

    return { type: AstNodeType.WildcardExpression, object };
  }

  private parseNumericIndexAccess(object: ASTNode): ASTNode {
    const token = this.parseNumberString();
    const index = parseRowIndex(token);
    if (index === undefined) {
      this.error(token.startsWith('0') ? 'Padded indices are not supported' : 'Index exceeds safe integer range');
    }

    this.skipWhitespace();

    if (!this.match(']')) {
      this.error('Expected closing bracket');
    }

    return { type: AstNodeType.IndexExpression, object, index };
  }

  private parseIdentifier(): string {
    let result = '';

    while (this.position < this.input.length) {
      const char = String.fromCodePoint(this.input.codePointAt(this.position) ?? 0);
      if (result ? /[$_\p{ID_Continue}]/u.test(char) : this.isIdentifierStart()) {
        result += char;
        this.position += char.length;
      } else {
        break;
      }
    }

    if (result === '') {
      this.error('Expected identifier');
    }

    return result;
  }

  private parseNumberLiteral(): LiteralNode {
    const start = this.position;
    let hasDot = false;

    if (this.peek() === '-') {
      this.position++;
    }

    while (this.position < this.input.length) {
      const char = this.peek();
      if (this.isDigit(char)) {
        this.position++;
      } else if (char === '.' && !hasDot) {
        hasDot = true;
        this.position++;
      } else {
        break;
      }
    }

    const expChar = this.peek();
    if (expChar === 'e' || expChar === 'E') {
      this.position++;
      const signChar = this.peek();
      if (signChar === '+' || signChar === '-') {
        this.position++;
      }
      const expDigitsStart = this.position;
      while (this.position < this.input.length && this.isDigit(this.peek())) {
        this.position++;
      }
      if (this.position === expDigitsStart) {
        this.error('Invalid number literal exponent');
      }
      if (this.peek() === '.') {
        this.error('Unexpected "." in number literal exponent');
      }
    }

    const numStr = this.input.substring(start, this.position);
    const value = parseFloat(numStr);

    if (isNaN(value)) {
      this.error('Invalid number literal');
    }

    if (!Number.isFinite(value)) {
      this.oversizedLiteral = true;
      return { type: AstNodeType.Literal, value: null, raw: numStr, numericOverflow: true };
    }
    return { type: AstNodeType.Literal, value, raw: numStr };
  }

  private parseNumberString(): string {
    const start = this.position;

    while (this.position < this.input.length && this.isDigit(this.peek())) {
      this.position++;
    }

    return this.input.substring(start, this.position);
  }

  private parseStringLiteral(): LiteralNode {
    const quote = this.peek();
    this.position++; // consume opening quote

    let value = '';

    while (this.position < this.input.length) {
      const char = this.peek();

      if (char === quote) {
        this.position++; // consume closing quote
        return { type: AstNodeType.Literal, value };
      }

      if (char === '\\') {
        this.position++;
        if (this.position === this.input.length) break;
        const escaped = this.stringEscapes[this.peek()];
        if (escaped === undefined) this.error('Unknown string escape');
        value += escaped;
        this.position++;
        continue;
      }

      value += char;
      this.position++;
    }

    this.error('Unterminated string literal');
  }

  private peek(): string {
    if (this.position >= this.input.length) {
      return '\0';
    }

    const char = this.input[this.position];
    return char !== undefined ? char : '\0';
  }

  private match(expected: string): boolean {
    this.skipWhitespace();

    if (!this.input.startsWith(expected, this.position)) {
      return false;
    }

    this.position += expected.length;
    return true;
  }

  private matchOperatorFromTable(): BinaryOperator | undefined {
    this.skipWhitespace();

    for (const operator of this.operatorTokens) {
      if (this.input.startsWith(operator, this.position)) {
        this.position += operator.length;
        return operator;
      }
    }

    return undefined;
  }

  private consume(expected: string): void {
    this.skipWhitespace();

    if (!this.input.startsWith(expected, this.position)) {
      this.error(`Expected: ${expected}`);
    }

    this.position += expected.length;
  }

  private skipWhitespace(): void {
    while (this.position < this.input.length && /\s/.test(this.peek())) {
      this.position++;
    }
  }

  private isAlpha(char: string): boolean {
    return /[a-zA-Z]/.test(char);
  }

  private isIdentifierStart(): boolean {
    return /[$_\p{ID_Start}]/u.test(String.fromCodePoint(this.input.codePointAt(this.position) ?? 0));
  }

  private isDigit(char: string): boolean {
    return /[0-9]/.test(char);
  }

  private isQuote(char: string): boolean {
    return char === '"' || char === "'";
  }

  private canStartNumber(): boolean {
    const current = this.peek();

    if (current === '-') {
      return this.isDigit(this.input[this.position + 1] ?? '\0');
    }

    return this.isDigit(current) || current === '.';
  }

  private createBinaryExpression(operator: BinaryOperator, left: ASTNode, right: ASTNode): BinaryExpressionNode {
    return { type: AstNodeType.BinaryExpression, operator, left, right };
  }

  private error(message: string, code?: ErrorCode): never {
    throw new ParseErrorException(message, this.position, code);
  }
}

class ParseErrorException extends Error {
  constructor(
    message: string,
    public position: number,
    public code?: ErrorCode,
  ) {
    super(message);
    this.name = 'ParseErrorException';
  }
}
