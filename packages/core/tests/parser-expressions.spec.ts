import { describe, it, expect } from 'vitest';

import { AstNodeType, ErrorCode } from '../src/constants';
import { FunctionName } from '../src/core/model';
import type { BinaryExpressionNode, MemberExpressionNode, CallExpressionNode } from '../src/parser/ast';
import { Parser } from '../src/parser/parser';

describe('Parser', () => {
  const parser = new Parser();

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

    it.each(['Items[01].amount', 'Items[00]', 'Items[ 02 ]'])('rejects padded indices in %s', (expression) => {
      expect(parser.parse(expression).ok).toBe(false);
    });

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
