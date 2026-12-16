import { describe, it, expect } from 'vitest';

import { AstNodeType, ErrorCode } from '../src/constants';
import { FunctionName } from '../src/core/model';
import type {
  BinaryExpressionNode,
  MemberExpressionNode,
  CallExpressionNode,
} from '../src/parser/ast';
import { Parser } from '../src/parser/parser';

describe('Parser', () => {
  const parser = new Parser();

  describe('literals', () => {
    it('should parse number literal', () => {
      const result = parser.parse('42');
      expect(result).toEqual({
        ok: true,
        node: { type: AstNodeType.Literal, value: 42, raw: '42' },
      });
    });

    it('should parse decimal number', () => {
      const result = parser.parse('3.14');
      expect(result).toEqual({
        ok: true,
        node: { type: AstNodeType.Literal, value: 3.14, raw: '3.14' },
      });
    });

    it('should parse string literal with double quotes', () => {
      const result = parser.parse('"hello"');
      expect(result).toEqual({
        ok: true,
        node: { type: 'Literal', value: 'hello' },
      });
    });

    it('should parse string literal with single quotes', () => {
      const result = parser.parse("'hello'");
      expect(result).toEqual({
        ok: true,
        node: { type: 'Literal', value: 'hello' },
      });
    });

    it('should parse empty string', () => {
      const result = parser.parse('""');
      expect(result).toEqual({
        ok: true,
        node: { type: 'Literal', value: '' },
      });
    });

    it('should parse valid scientific notation literals', () => {
      expect(parser.parse('1e6')).toEqual({
        ok: true,
        node: { type: AstNodeType.Literal, value: 1e6, raw: '1e6' },
      });
      expect(parser.parse('1E-3')).toEqual({
        ok: true,
        node: { type: AstNodeType.Literal, value: 1e-3, raw: '1E-3' },
      });
      expect(parser.parse('2.5e+4')).toEqual({
        ok: true,
        node: { type: AstNodeType.Literal, value: 2.5e4, raw: '2.5e+4' },
      });
    });

    it('should reject malformed scientific notation exponents', () => {
      for (const expr of ['1e', '1e+', '1e2.5']) {
        const result = parser.parse(expr);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.error.message.length).toBeGreaterThan(0);
        }
      }
    });
  });

  describe('identifiers', () => {
    it('should parse simple identifier', () => {
      const result = parser.parse('Price');
      expect(result).toEqual({
        ok: true,
        node: { type: 'Identifier', name: 'Price' },
      });
    });

    it('should parse identifier with underscore', () => {
      const result = parser.parse('total_price');
      expect(result).toEqual({
        ok: true,
        node: { type: 'Identifier', name: 'total_price' },
      });
    });

    it('should parse identifier with digits', () => {
      const result = parser.parse('Price123');
      expect(result).toEqual({
        ok: true,
        node: { type: 'Identifier', name: 'Price123' },
      });
    });
  });

  describe('configuration', () => {
    it('should merge custom keyword literals with defaults', () => {
      const configuredParser = new Parser({
        keywordLiterals: {
          yes: true,
          none: null,
        },
      });

      expect(configuredParser.parse('yes')).toEqual({
        ok: true,
        node: { type: 'Literal', value: true },
      });
      expect(configuredParser.parse('none')).toEqual({
        ok: true,
        node: { type: 'Literal', value: null },
      });
      expect(configuredParser.parse('false')).toEqual({
        ok: true,
        node: { type: 'Literal', value: false },
      });
    });

    it('should merge custom string escapes with defaults', () => {
      const configuredParser = new Parser({
        stringEscapes: {
          s: ' ',
        },
      });

      expect(configuredParser.parse('"first\\ssecond"')).toEqual({
        ok: true,
        node: { type: 'Literal', value: 'first second' },
      });
      expect(configuredParser.parse('"first\\nsecond"')).toEqual({
        ok: true,
        node: { type: 'Literal', value: 'first\nsecond' },
      });
    });

    it('should merge operator config with defaults', () => {
      const configuredParser = new Parser({
        operators: {
          '+': { precedence: 3, associativity: 'left' },
        },
      });

      // Overridden operator works with custom precedence.
      expect(configuredParser.parse('5 + 3').ok).toBe(true);
      // Default operators not mentioned in config are preserved.
      expect(configuredParser.parse('5 - 3').ok).toBe(true);
    });

    it('should match longer configured comparison operators first', () => {
      const configuredParser = new Parser({
        operators: {
          '>': { precedence: 1, associativity: 'none' },
          '>=': { precedence: 1, associativity: 'none' },
        },
      });

      const result = configuredParser.parse('5 >= 3');
      expect(result.ok).toBe(true);

      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('>=');
      }
    });

    it('should allow custom precedence through operator config', () => {
      const configuredParser = new Parser({
        operators: {
          '+': { precedence: 3, associativity: 'left' },
          '*': { precedence: 2, associativity: 'left' },
        },
      });

      // With reversed precedence: + binds tighter than *
      const result = configuredParser.parse('1 + 2 * 3');
      expect(result.ok).toBe(true);

      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('*');
        expect((node.left as BinaryExpressionNode).operator).toBe('+');
      }
    });
  });

  describe('binary expressions', () => {
    it('should parse addition', () => {
      const result = parser.parse('1 + 2');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node.type).toBe('BinaryExpression');
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('+');
      }
    });

    it('should parse subtraction', () => {
      const result = parser.parse('5 - 3');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('-');
      }
    });

    it('should parse multiplication', () => {
      const result = parser.parse('4 * 5');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('*');
      }
    });

    it('should parse division', () => {
      const result = parser.parse('10 / 2');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('/');
      }
    });

    it('should respect operator precedence (multiplication before addition)', () => {
      const result = parser.parse('1 + 2 * 3');
      expect(result.ok).toBe(true);
      if (result.ok) {
        // Should be: 1 + (2 * 3), not (1 + 2) * 3
        const node = result.node as BinaryExpressionNode;
        expect(node).toMatchObject({
          type: 'BinaryExpression',
          operator: '+',
          left: { type: 'Literal', value: 1 },
          right: {
            type: 'BinaryExpression',
            operator: '*',
            left: { type: 'Literal', value: 2 },
            right: { type: 'Literal', value: 3 },
          },
        });
      }
    });

    it('should parse chained operations left-to-right for same precedence', () => {
      const result = parser.parse('10 - 5 - 2');
      expect(result.ok).toBe(true);
      if (result.ok) {
        // Should be: (10 - 5) - 2
        const node = result.node as BinaryExpressionNode;
        expect(node.left.type).toBe('BinaryExpression');
      }
    });
  });

  describe('comparison operators', () => {
    it('should parse greater than', () => {
      const result = parser.parse('5 > 3');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('>');
      }
    });

    it('should parse less than', () => {
      const result = parser.parse('3 < 5');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('<');
      }
    });

    it('should parse equality', () => {
      const result = parser.parse('a == b');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('==');
      }
    });

    it('should parse inequality', () => {
      const result = parser.parse('a != b');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('!=');
      }
    });

    it('should reject chained comparisons', () => {
      const result = parser.parse('a > b > c');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain('Comparison operators cannot be chained');
      }
    });

    it('should reject mixed comparison chains', () => {
      const result = parser.parse('a > b == c');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toContain('Comparison operators cannot be chained');
      }
    });

    it('should allow arithmetic inside comparisons', () => {
      const result = parser.parse('a + b > c');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('>');
        expect(node.left.type).toBe('BinaryExpression');
      }
    });
  });

  describe('member expressions', () => {
    it('should parse simple member access', () => {
      const result = parser.parse('Address.City');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node).toMatchObject({
          type: 'MemberExpression',
          object: { type: 'Identifier', name: 'Address' },
          property: 'City',
        });
      }
    });

    it('should parse chained member access', () => {
      const result = parser.parse('A.B.C');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as MemberExpressionNode;
        expect(node.type).toBe('MemberExpression');
        expect(node.object.type).toBe('MemberExpression');
      }
    });
  });

  describe('index expressions', () => {
    it('should parse array index', () => {
      const result = parser.parse('Items[0]');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node).toMatchObject({
          type: 'IndexExpression',
          object: { type: 'Identifier', name: 'Items' },
          index: 0,
        });
      }
    });

    it('should parse chained index and member', () => {
      const result = parser.parse('Items[0].Price');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as MemberExpressionNode;
        expect(node.type).toBe('MemberExpression');
        expect(node.object.type).toBe('IndexExpression');
      }
    });

    it.each(['Items[01].amount', 'Items[00]', 'Items[ 02 ]'])(
      'rejects padded indices in %s',
      (expression) => {
        expect(parser.parse(expression).ok).toBe(false);
      },
    );

    it('should reject negative index', () => {
      const result = parser.parse('Items[-1]');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe('Negative indices are not supported');
      }
    });
  });

  describe('wildcard expressions', () => {
    it('should parse wildcard access', () => {
      const result = parser.parse('Items[*]');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node).toMatchObject({
          type: 'WildcardExpression',
          object: { type: 'Identifier', name: 'Items' },
        });
      }
    });

    it('should parse wildcard with member access', () => {
      const result = parser.parse('Items[*].Price');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as MemberExpressionNode;
        expect(node.type).toBe('MemberExpression');
        expect(node.object.type).toBe('WildcardExpression');
      }
    });
  });

  describe('function calls', () => {
    it('should parse function call with no arguments', () => {
      const result = parser.parse('FUNC()');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node).toMatchObject({
          type: 'CallExpression',
          callee: 'FUNC',
          args: [],
        });
      }
    });

    it('should parse function call with one argument', () => {
      const result = parser.parse('ABS(-5)');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as CallExpressionNode;
        expect(node.callee).toBe(FunctionName.Abs);
        expect(node.args).toHaveLength(1);
      }
    });

    it('should parse function call with multiple arguments', () => {
      const result = parser.parse('MIN(1, 2)');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as CallExpressionNode;
        expect(node.callee).toBe(FunctionName.Min);
        expect(node.args).toHaveLength(2);
      }
    });

    it('should parse nested function calls', () => {
      const result = parser.parse('ABS(MIN(-5, -10))');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as CallExpressionNode;
        expect(node.callee).toBe(FunctionName.Abs);
        expect(node.args[0]?.type).toBe(AstNodeType.CallExpression);
      }
    });
  });

  describe('complex expressions', () => {
    it('should parse Price * Tax', () => {
      const result = parser.parse('Price * Tax');
      expect(result.ok).toBe(true);
    });

    it('should parse (A + B) * C', () => {
      const result = parser.parse('(A + B) * C');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.left.type).toBe('BinaryExpression');
        expect((node.left as BinaryExpressionNode).operator).toBe('+');
      }
    });

    it('should parse ABS(Price) + Tax', () => {
      const result = parser.parse('ABS(Price) + Tax');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.left.type).toBe('CallExpression');
      }
    });
  });

  describe('error cases', () => {
    it('should reject empty expression', () => {
      const result = parser.parse('');
      expect(result.ok).toBe(false);
    });

    it('should reject whitespace-only expression', () => {
      const result = parser.parse('   ');
      expect(result.ok).toBe(false);
    });

    it('should reject unclosed parenthesis', () => {
      const result = parser.parse('(1 + 2');
      expect(result.ok).toBe(false);
    });

    it('should reject unexpected token', () => {
      const result = parser.parse('1 + @');
      expect(result.ok).toBe(false);
    });

    it('should reject dynamic index (variable)', () => {
      const result = parser.parse('Items[i]');
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe('Dynamic indices are not supported');
      }
    });
  });

  describe('unary operators', () => {
    it('should parse unary minus on identifier', () => {
      const result = parser.parse('-Price');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node.type).toBe('UnaryExpression');
        const node = result.node as import('../src/parser/ast').UnaryExpressionNode;
        expect(node.operator).toBe('-');
        expect(node.argument.type).toBe('Identifier');
      }
    });

    it('should parse unary minus on parenthesized expression', () => {
      const result = parser.parse('-(A + B)');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node.type).toBe('UnaryExpression');
      }
    });

    it('should keep negative number literals intact', () => {
      const result = parser.parse('-5');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node.type).toBe('Literal');
        expect((result.node as import('../src/parser/ast').LiteralNode).value).toBe(-5);
      }
    });

    it('should parse unary NOT', () => {
      const result = parser.parse('!IsActive');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node.type).toBe('UnaryExpression');
        const node = result.node as import('../src/parser/ast').UnaryExpressionNode;
        expect(node.operator).toBe('!');
      }
    });

    it('should parse double unary minus', () => {
      const result = parser.parse('--Price');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node.type).toBe('UnaryExpression');
      }
    });
  });

  describe('logical operators', () => {
    it('should parse logical AND', () => {
      const result = parser.parse('a > 1 && b > 2');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('&&');
      }
    });

    it('should parse logical OR', () => {
      const result = parser.parse('a > 1 || b > 2');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('||');
      }
    });

    it('should give AND higher precedence than OR', () => {
      const result = parser.parse('a || b && c');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('||');
        expect((node.right as BinaryExpressionNode).operator).toBe('&&');
      }
    });

    it('should give comparison higher precedence than AND', () => {
      const result = parser.parse('a > 1 && b > 2');
      expect(result.ok).toBe(true);
      if (result.ok) {
        const node = result.node as BinaryExpressionNode;
        expect(node.operator).toBe('&&');
        expect(node.left.type).toBe('BinaryExpression');
      }
    });
  });

  describe('ternary operator', () => {
    it('should parse simple ternary', () => {
      const result = parser.parse('a > 1 ? 2 : 3');
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.node.type).toBe('ConditionalExpression');
        const node = result.node as import('../src/parser/ast').ConditionalExpressionNode;
        expect(node.test.type).toBe('BinaryExpression');
        expect(node.consequent.type).toBe('Literal');
        expect(node.alternate.type).toBe('Literal');
      }
    });

    it('should parse nested ternary', () => {
      const result = parser.parse('a > 1 ? b > 2 ? 3 : 4 : 5');
      expect(result.ok).toBe(true);
    });

    it('should parse ternary with expressions', () => {
      const result = parser.parse('Price > 100 ? Price * 0.9 : Price');
      expect(result.ok).toBe(true);
    });

    it('should reject ternary without colon', () => {
      const result = parser.parse('a > 1 ? 2');
      expect(result.ok).toBe(false);
    });
  });

  it('rejects expressions deeper than the configured limit', () => {
    const result = parser.parse('('.repeat(200) + '1' + ')'.repeat(200));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe(ErrorCode.ParseMaxDepthExceeded);
    }
  });

  it('reports unexpected end of expression instead of null character at EOF', () => {
    for (const input of ['a +', 'a *', '(', 'a &&']) {
      const result = parser.parse(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe('Unexpected end of expression');
        expect(result.error.message).not.toContain('\u0000');
      }
    }
  });
});
