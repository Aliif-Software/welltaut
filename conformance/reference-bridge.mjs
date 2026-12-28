// Test-only adapter. The trace is replayed for each observation so both library
// targets can exercise the original suites before the long-lived ABI is ready.
import { runNative, runWasm } from './targets.mjs';
const invoke = process.env.WT_TARGET === 'native' ? runNative : runWasm;
function probe(name, text) {
  return invoke(name, Buffer.from(text), 65536);
}

export function wildcardMatcher(pattern) {
  return (path) => probe('match', JSON.stringify([pattern, path])) === '1';
}

export class DependencyGraph {
  #trace = [];
  register(target, deps) {
    this.#trace.push(['register', target, ...deps]);
  }
  unregister(target) {
    this.#trace.push(['unregister', target]);
  }
  replaceWildcardEdges(key, paths) {
    this.#trace.push(['replace', key, ...paths]);
  }
  addWildcardEdge(key, path) {
    this.#trace.push(['add', key, path]);
  }
  removeWildcardEdge(key, path) {
    this.#trace.push(['remove', key, path]);
  }
  clearDynamicEdgesForPrefix(prefix) {
    this.#trace.push(['clear', prefix]);
  }
  resetDynamic() {
    this.#trace.push(['reset', '-']);
  }
  clone() {
    const copy = new DependencyGraph();
    copy.#trace = [...this.#trace, ['clone', '-']];
    return copy;
  }
  #query(...command) {
    const input = [...this.#trace, command].map((parts) => parts.join('\t')).join('\n');
    const result = probe('graph', input).slice(0, -1);
    if (result === 'COMPILE_CYCLE_DETECTED') throw new Error(result);
    return result ? result.split('\t') : [];
  }
  hasPath(path) {
    return this.#query('has', path)[0] === 'true';
  }
  getDependencies(path) {
    return this.#query('deps', path);
  }
  getDependents(path) {
    return this.#query('users', path);
  }
  getExecutionPlan(changes) {
    return this.#query('plan', ...changes);
  }
  detectCycles() {
    return this.#query('cycles', '-').map((group) => group.split(','));
  }
}

const dependencies = new WeakMap();
export function extractDependencies(node) {
  const paths = dependencies.get(node);
  if (!paths) throw new Error('Expected a parsed expression');
  return paths.slice();
}

function buildTree(tokens) {
  const stack = [];
  for (const token of tokens) {
    const separator = token.indexOf(':');
    const type = separator < 0 ? token : token.slice(0, separator);
    const value = token.slice(separator + 1);
    switch (type) {
      case 'number':
        stack.push({ type: 'Literal', raw: value, value: Number(value) });
        break;
      case 'text':
        stack.push({ type: 'Literal', value });
        break;
      case 'bool':
        stack.push({ type: 'Literal', value: value === 'true' });
        break;
      case 'null':
        stack.push({ type: 'Literal', value: null });
        break;
      case 'id':
        stack.push({ type: 'Identifier', name: value });
        break;
      case 'unary':
        stack.push({ type: 'UnaryExpression', operator: value, argument: stack.pop() });
        break;
      case 'binary': {
        const [left, right] = stack.splice(-2);
        stack.push({ type: 'BinaryExpression', operator: value, left, right });
        break;
      }
      case 'conditional': {
        const [test, consequent, alternate] = stack.splice(-3);
        stack.push({ type: 'ConditionalExpression', test, consequent, alternate });
        break;
      }
      case 'call': {
        const [callee, count] = value.split(':');
        stack.push({ type: 'CallExpression', callee, args: stack.splice(stack.length - Number(count)) });
        break;
      }
      case 'member':
        stack.push({ type: 'MemberExpression', object: stack.pop(), property: value });
        break;
      case 'index':
        stack.push({ type: 'IndexExpression', object: stack.pop(), index: Number(value) });
        break;
      case 'wildcard':
        stack.push({ type: 'WildcardExpression', object: stack.pop() });
        break;
      default:
        throw new Error(token);
    }
  }
  if (stack.length !== 1) throw new Error('Invalid parser output');
  return stack[0];
}

export class Parser {
  constructor(options = {}) {
    this.options = {
      depth: options.maxDepth ?? 100,
      keywords: Object.entries(options.keywordLiterals ?? {}).map(([key, v]) => [
        key,
        v === null ? 'null' : typeof v,
        String(v),
      ]),
      escapes: Object.entries(options.stringEscapes ?? {}),
      operators: Object.entries(options.operators ?? {}).map(([key, v]) => [
        key,
        String(v?.precedence ?? 0),
        v?.associativity ?? 'disabled',
      ]),
    };
  }
  parse(source) {
    const [tokens] = JSON.parse(probe('parser', JSON.stringify({ ...this.options, sources: [source] })));
    if (tokens[0].startsWith('error:'))
      return {
        ok: false,
        error: { position: Number(tokens[0].slice(6)), message: tokens[1], code: tokens[2] || undefined },
      };
    const marker = tokens.indexOf('dependencies');
    const node = buildTree(tokens.slice(0, marker));
    dependencies.set(node, tokens.slice(marker + 1));
    return { ok: true, node };
  }
}

// The bridge accepts parser output and converts standalone expression trees
// into fully parenthesized source before crossing the probe boundary.
function sourceFor(node) {
  switch (node.type) {
    case 'Literal':
      return node.raw ?? JSON.stringify(node.value);
    case 'Identifier':
      return node.name;
    case 'UnaryExpression': {
      if (!['-', '!'].includes(node.operator)) throw new TypeError('Unknown unary operator: ' + node.operator);
      return `(${node.operator}(${sourceFor(node.argument)}))`;
    }
    case 'BinaryExpression': {
      if (!['+', '-', '*', '/', '==', '!=', '>', '<', '>=', '<=', '&&', '||'].includes(node.operator))
        throw new TypeError('Unknown operator: ' + node.operator);
      return `(${sourceFor(node.left)} ${node.operator} ${sourceFor(node.right)})`;
    }
    case 'ConditionalExpression':
      return `(${sourceFor(node.test)} ? ${sourceFor(node.consequent)} : ${sourceFor(node.alternate)})`;
    case 'CallExpression':
      return `${node.callee}(${node.args.map(sourceFor).join(',')})`;
    case 'IndexExpression':
      return `${sourceFor(node.object)}[${node.index}]`;
    case 'MemberExpression':
      return `${sourceFor(node.object)}.${node.property}`;
    case 'WildcardExpression':
      return `${sourceFor(node.object)}[*]`;
    default:
      throw new TypeError('Unknown AST node type');
  }
}
function encodeInput(key, value) {
  if (Array.isArray(value)) return [key, 'array', JSON.stringify(value.map((item) => encodeInput('', item)))];
  return [key, value === null ? 'null' : typeof value, String(value)];
}
function decodeOutput(encoded) {
  const split = encoded.indexOf(':');
  const field = encoded.slice(split + 1);
  if (encoded === 'null') return null;
  switch (encoded.slice(0, split)) {
    case 'string':
      return field;
    case 'number':
      return Number(field);
    case 'boolean':
      return field === 'true';
    case 'array':
      return JSON.parse(field).map(decodeOutput);
    default:
      throw new Error('Unexpected value ' + encoded);
  }
}
export class Evaluator {
  constructor(registry, precision, runtime, decimal) {
    this.decimal = decimal !== undefined;
    this.runtime = runtime;
  }
  evaluate(node, context) {
    let source;
    try {
      source = sourceFor(node);
    } catch (error) {
      return { ok: false, error: { code: 'EVAL_INVALID_ARGUMENTS', message: error.message } };
    }
    const entries = Object.entries(context).map(([key, cell]) => encodeInput(key, cell.value));
    const now = new Date(this.runtime?.clock?.() ?? Date.now());
    const today = [
      String(now.getUTCFullYear()).padStart(4, '0'),
      String(now.getUTCMonth() + 1).padStart(2, '0'),
      String(now.getUTCDate()).padStart(2, '0'),
    ].join('-');
    const result = probe('evaluator', JSON.stringify({ source, context: entries, today, decimal: this.decimal }));
    if (result.startsWith('error:')) {
      const [, code, ...detail] = result.split(':');
      return { ok: false, error: { code, message: detail.join(':') } };
    }
    if (result.startsWith('decimal:')) return { ok: true, value: result.slice(8), decimal: true };
    return { ok: true, value: decodeOutput(result) };
  }
}
