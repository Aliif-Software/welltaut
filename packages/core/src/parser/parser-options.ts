import { EngineLimit } from '../constants';
import type { BinaryExpressionNode, LiteralNode } from './ast';

export const MAX_EXPRESSION_DEPTH = EngineLimit.MaxExpressionDepth;

export type ParserBinaryOperator = BinaryExpressionNode['operator'];

export type Associativity = 'left' | 'right' | 'none';

export interface BinaryOperatorConfig {
  precedence: number;
  associativity: Associativity;
}

export interface ParserOptions {
  keywordLiterals?: Readonly<Record<string, LiteralNode['value']>>;
  stringEscapes?: Readonly<Record<string, string>>;
  operators?: Partial<Record<ParserBinaryOperator, BinaryOperatorConfig>>;
  maxDepth?: number;
}

export type BinaryOperator = ParserBinaryOperator;

export const DEFAULT_BINARY_OPERATORS: Readonly<Record<BinaryOperator, BinaryOperatorConfig>> = {
  '||': { precedence: 0, associativity: 'left' },
  '&&': { precedence: 1, associativity: 'left' },
  '==': { precedence: 2, associativity: 'none' },
  '!=': { precedence: 2, associativity: 'none' },
  '>=': { precedence: 2, associativity: 'none' },
  '<=': { precedence: 2, associativity: 'none' },
  '>': { precedence: 2, associativity: 'none' },
  '<': { precedence: 2, associativity: 'none' },
  '+': { precedence: 3, associativity: 'left' },
  '-': { precedence: 3, associativity: 'left' },
  '*': { precedence: 4, associativity: 'left' },
  '/': { precedence: 4, associativity: 'left' },
};

export const DEFAULT_KEYWORD_LITERALS: Readonly<Record<string, LiteralNode['value']>> = {
  true: true,
  false: false,
  null: null,
};

export const DEFAULT_STRING_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  t: '\t',
  r: '\r',
  '\\': '\\',
  '"': '"',
  "'": "'",
};

export function mergeOperatorTables(
  defaults: Readonly<Record<BinaryOperator, BinaryOperatorConfig>>,
  overrides?: Partial<Record<BinaryOperator, BinaryOperatorConfig>>,
): Readonly<Record<BinaryOperator, BinaryOperatorConfig>> {
  if (overrides === undefined) {
    return defaults;
  }

  const merged: Record<BinaryOperator, BinaryOperatorConfig> = { ...defaults };

  for (const [operator, config] of Object.entries(overrides) as [BinaryOperator, BinaryOperatorConfig | undefined][]) {
    if (config !== undefined) {
      if (!Number.isFinite(config.precedence) || Math.abs(config.precedence) > Number.MAX_SAFE_INTEGER)
        throw new RangeError('Invalid operator precedence');
      merged[operator] = { ...config };
    } else {
      delete merged[operator];
    }
  }

  return merged;
}

export function sortOperatorTokens(operators: BinaryOperator[]): BinaryOperator[] {
  return operators.slice().sort((left, right) => right.length - left.length);
}
