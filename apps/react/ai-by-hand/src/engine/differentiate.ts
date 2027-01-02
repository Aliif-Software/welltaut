import { Parser, type ASTNode, type WtSchema } from 'welltaut';

type Objective = { loss: string; parameters: readonly string[] };
type Pullback = (name: string, term: string) => void;

// Propagate a symbolic adjoint through one expression. Unsupported syntax fails closed.
function propagate(node: ASTNode, seed: string, add: Pullback, compact: (rule: string) => string): string {
  const visit = (child: ASTNode, term: string) => propagate(child, compact(term), add, compact);
  const print = (child: ASTNode) => compact(propagate(child, '', () => {}, compact));
  switch (node.type) {
    case 'Identifier':
      if (seed) add(node.name, seed);
      return node.name;
    case 'Literal':
      if (typeof node.value === 'number') return node.raw ?? String(node.value);
      break;
    case 'UnaryExpression':
      if (node.operator === '-') return `(-${visit(node.argument, seed && `(-${seed})`)})`;
      break;
    case 'BinaryExpression': {
      const { operator, left, right } = node;
      if (!['+', '-', '*', '/'].includes(operator)) break;
      const a = print(left),
        b = print(right);
      if (seed) {
        visit(left, operator === '*' ? `(${seed} * ${b})` : operator === '/' ? `(${seed} / ${b})` : seed);
        visit(
          right,
          operator === '*'
            ? `(${seed} * ${a})`
            : operator === '/'
              ? `(-${seed} * ${a} / POWER(${b}, 2))`
              : operator === '-'
                ? `(-${seed})`
                : seed,
        );
      }
      return `(${a} ${operator} ${b})`;
    }
    case 'CallExpression': {
      const [x, y] = node.args;
      if (node.args.length !== 2) break;
      if (node.callee === 'POWER' && y.type === 'Literal' && y.value === 2) {
        const a = print(x);
        if (seed) visit(x, `(${seed} * 2 * ${a})`);
        return `POWER(${a}, 2)`;
      }
      if (node.callee === 'MAX' && x.type === 'Literal' && x.value === 0) {
        const a = print(y);
        if (seed) visit(y, `IF(${a} > 0, ${seed}, 0)`);
        return `MAX(0, ${a})`;
      }
      break;
    }
  }
  throw new Error('Unsupported derivative for ' + (node.type === 'CallExpression' ? node.callee : node.type));
}

// Keep repeated uses of a parameter from adding a linear chain of nested additions.
function sum(terms: string[]): string {
  if (terms.length === 1) return terms[0];
  const middle = Math.floor(terms.length / 2);
  return '(' + sum(terms.slice(0, middle)) + ' + ' + sum(terms.slice(middle)) + ')';
}

// Reverse topological traversal keeps shared subexpressions as individual WellTaut fields.
export function differentiate(schema: WtSchema, { loss, parameters }: Objective): WtSchema {
  const parser = new Parser();
  const gradients: WtSchema = {};
  const intermediates = new Map<string, string>();
  function compact(rule: string): string {
    // Printed subexpressions and adjoints can nest much deeper than the source.
    if (rule.split('(').length <= 13) return rule;
    const stored = intermediates.get(rule);
    if (stored) return stored;
    const key = 'partial_' + intermediates.size;
    if (Object.hasOwn(schema, key)) throw new Error('Intermediate field already exists ' + key);
    gradients[key] = { rule };
    intermediates.set(rule, key);
    return key;
  }
  const order: string[] = [];
  const visiting = new Set<string>();
  const edges = new Map<string, [string, string][]>();
  function visit(path: string) {
    if (visiting.has(path)) throw new Error('Cycle at ' + path);
    if (edges.has(path)) return;
    if (!Object.hasOwn(schema, path)) throw new Error('Missing field ' + path);
    visiting.add(path);
    const terms: [string, string][] = [];
    const rule = schema[path].rule;
    if (rule) {
      const parsed = parser.parse(rule);
      if (!parsed.ok) throw new Error(path + ' ' + parsed.error.message);
      propagate(parsed.node, 'd_' + path, (name, term) => terms.push([name, term]), compact);
      for (const [name] of terms) visit(name);
    }
    edges.set(path, terms);
    order.push(path);
    visiting.delete(path);
  }
  visit(loss);
  const contributions = new Map<string, string[]>([[loss, ['1']]]);
  for (const path of order.reverse()) {
    const name = 'd_' + path;
    if (Object.hasOwn(schema, name)) throw new Error('Gradient field already exists ' + name);
    const inputs = edges.get(path);
    const partials = contributions.get(path);
    if (!inputs || !partials) throw new Error('Incomplete gradient for ' + path);
    const rule = sum(partials);
    const checked = parser.parse(rule);
    if (!checked.ok) throw new Error('Cannot generate gradient ' + name + ': ' + checked.error.message);
    gradients[name] = { rule };
    for (const [dep, term] of inputs) {
      const terms = contributions.get(dep) ?? [];
      terms.push(term);
      contributions.set(dep, terms);
    }
  }
  for (const path of parameters) if (!edges.has(path)) throw new Error('Disconnected parameter ' + path);
  return gradients;
}
