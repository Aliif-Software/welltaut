import { WtProtocolError } from './errors.mts';
import {
  FunctionHost,
  builtinDefinitions,
  type RegistryView,
  type Definition,
  type FunctionCallback,
  type LazyCallback,
  type EvaluationClock,
  type EvaluationScope,
} from './functions.mts';
import type {
  ASTNode,
  DecimalOptions,
  Diagnostic,
  EvaluationResult,
  FunctionArity,
  Input,
  LazyArguments,
  ParseResult,
  ParserOptions,
  Runtime,
  SyntaxRequest,
} from './protocol.mjs';
import { restoreSyntax, expressionSource } from './syntax.mts';

type Host = Pick<Runtime, 'createSession'>;
export function utcDay(epoch: number) {
  const date = new Date(epoch);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) throw new RangeError('Date is outside the supported range');
  return [
    String(year).padStart(4, '0'),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

const utc: EvaluationClock = {
  clock: Date.now,
  timeZone: 'UTC',
  formatDate: utcDay,
};
const parsed = new WeakMap<ASTNode, { request: SyntaxRequest; dependencies: string[]; functions: string[] }>();
const builtin = Symbol.for('welltaut.builtin.v1');

function parse(runtime: Host, request: SyntaxRequest): ParseResult {
  const session = runtime.createSession();
  try {
    const reply = session.execute({ parse: request });
    if (!reply.ok) throw new WtProtocolError(reply.code, reply.path);
    if ('error' in reply) return { ok: false, error: reply.error };
    const node = restoreSyntax(reply.nodes)[reply.root]!;
    const functions = reply.nodes.flatMap((n) => (n.type === 'CallExpression' ? [n.callee] : []));
    parsed.set(node, { request, dependencies: reply.dependencies, functions });
    return { ok: true, node };
  } finally {
    session.dispose();
  }
}

function prepare(runtime: Host, node: ASTNode) {
  const known = parsed.get(node);
  if (known) return known;
  const result = parse(runtime, { source: expressionSource(node) });
  if (!result.ok) throw new WtProtocolError('COMPILE_INVALID_SYNTAX', '', result.error.message);
  return parsed.get(result.node)!;
}

function inputs(scope: EvaluationScope) {
  const values: Record<string, Input> = Object.create(null);
  const errors: Record<string, Diagnostic> = Object.create(null);
  function add(path: string, value: Input) {
    if (typeof value === 'number' && !Number.isFinite(value))
      errors[path] = { code: 'EVAL_NUMERIC_OVERFLOW', message: 'Expected a finite number' };
    else if (value !== null && typeof value === 'object' && !Array.isArray(value))
      errors[path] = { code: 'EVAL_TYPE_MISMATCH', message: 'Expected an engine value' };
    else values[path] = value;
  }
  for (const [path, cell] of Object.entries(scope)) {
    if (cell.kind === 'error') {
      errors[path] = cell.error;
      continue;
    }
    const { value } = cell;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [name, member] of Object.entries(value)) add(path + '.' + name, member as Input);
    } else add(path, value);
  }
  return { values, errors };
}

function evaluate(
  runtime: Host,
  registry: RegistryView | undefined,
  node: ASTNode,
  scope: EvaluationScope,
  clock: EvaluationClock,
  decimal?: DecimalOptions,
): EvaluationResult {
  let input;
  try {
    input = prepare(runtime, node);
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof WtProtocolError)) throw error;
    return { ok: false, error: { code: 'EVAL_INVALID_ARGUMENTS', message: error.message } };
  }
  const { request, functions } = input;
  const host = new FunctionHost(
    runtime.createSession(),
    () => {},
    undefined,
    (fn, args) => invokeLazy(runtime, registry, fn, args, clock, decimal),
  );
  try {
    host.resolve(functions, registry);
    let today: string | null = null;
    if (functions.includes('TODAY')) {
      try {
        const date = clock.formatDate(clock.clock());
        if (date.length === 10) today = date;
      } catch {
        /* An invalid host clock is an evaluation error in TODAY. */
      }
    }
    const reply = host.execute({ evaluate: { ...request, ...inputs(scope), today, ...(decimal && { decimal }) } });
    return reply.ok ? reply.result : { ok: false, error: { code: reply.code, message: reply.message ?? reply.code } };
  } finally {
    host.dispose();
  }
}

export function invokeLazy(
  runtime: Host,
  registry: RegistryView | undefined,
  fn: LazyCallback,
  args: LazyArguments,
  clock: EvaluationClock,
  decimal?: DecimalOptions,
) {
  const scope: Record<string, EvaluationScope[string]> = Object.create(null);
  for (const [path, value] of Object.entries(args.values)) scope[path] = { kind: 'value', value };
  for (const [path, error] of Object.entries(args.errors)) scope[path] = { kind: 'error', error };
  const nodes = restoreSyntax(args.nodes);
  const evaluateIn = (node: ASTNode, context: EvaluationScope) =>
    evaluate(runtime, registry, node, context, clock, decimal);
  return fn(
    args.roots.map((id) => nodes[id]!),
    { scope, runtime: clock, evaluateIn, evaluate: (node) => evaluateIn(node, scope) },
  );
}

export function createExpressionTools(runtime: Host) {
  class Parser {
    readonly #options: ParserOptions;
    constructor(options: ParserOptions = {}) {
      const depth = options.maxDepth ?? 100;
      if (!Number.isInteger(depth) || depth < 1 || depth > 512)
        throw new WtProtocolError('COMPILE_INVALID_METADATA', 'maxDepth');
      this.#options = structuredClone(options);
      if (this.#options.operators)
        this.#options.operators = Object.fromEntries(
          Object.entries(this.#options.operators).map(([name, op]) => [name, op ?? null]),
        );
    }
    parse(source: string) {
      return parse(runtime, { source, syntax: this.#options });
    }
  }
  class Evaluator {
    readonly #registry: RegistryView;
    readonly #clock: EvaluationClock;
    readonly #decimal?: DecimalOptions;
    constructor(registry: RegistryView, _precision?: unknown, clock: EvaluationClock = utc, decimal?: DecimalOptions) {
      this.#registry = registry;
      this.#clock = clock;
      this.#decimal = decimal;
    }
    evaluate(node: ASTNode, scope: EvaluationScope) {
      return evaluate(runtime, this.#registry, node, scope, this.#clock, this.#decimal);
    }
  }
  class FunctionRegistry {
    #entries = new Map<string, Definition>();
    #frozen = false;
    get(name: string) {
      return this.#entries.get(name);
    }
    freeze() {
      this.#frozen = true;
    }
    isFrozen() {
      return this.#frozen;
    }
    captureRegistrationRollback() {
      const previous = new Map(this.#entries);
      return () => {
        if (!this.#frozen) this.#entries = previous;
      };
    }
    register(def: Definition) {
      if (this.#frozen)
        throw new WtProtocolError(
          'WT_REGISTRY_FROZEN',
          def.name,
          'Cannot register function when the registry is frozen',
        );
      if (this.#entries.has(def.name))
        throw new WtProtocolError('WT_DUPLICATE_FUNCTION', def.name, 'Function already registered');
      this.#entries.set(def.name, Object.freeze({ ...def, arity: Object.freeze({ ...def.arity }) }));
    }
    registerFunction(name: string, arity: FunctionArity, fn: FunctionCallback, options?: { pure?: boolean }) {
      const wrapped: FunctionCallback = (args) => {
        const value = fn(structuredClone(args));
        if (value && typeof value === 'object' && 'ok' in value) return value;
        return { ok: true, value };
      };
      this.register({ name, arity, mode: 'eager', evaluate: Object.hasOwn(fn, builtin) ? fn : wrapped, ...options });
    }
    static createWithBuiltins() {
      const registry = new FunctionRegistry();
      for (const definition of builtinDefinitions().values()) {
        const { name } = definition;
        if (definition.mode === 'lazy') {
          const fn: LazyCallback = (args, context) =>
            evaluate(
              runtime,
              undefined,
              { type: 'CallExpression', callee: name, args: [...args] },
              context.scope,
              context.runtime,
            );
          Object.defineProperty(fn, builtin, { value: name });
          registry.register({ ...definition, evaluate: fn });
        } else {
          const fn: FunctionCallback = (args) => {
            const scope: Record<string, EvaluationScope[string]> = Object.create(null);
            const nodes = args.map((value, index) => {
              const name = 'arg' + index;
              scope[name] = { kind: 'value', value };
              return { type: 'Identifier' as const, name };
            });
            return evaluate(runtime, undefined, { type: 'CallExpression', callee: name, args: nodes }, scope, utc);
          };
          Object.defineProperty(fn, builtin, { value: name });
          registry.register({ ...definition, evaluate: fn });
        }
      }
      return registry;
    }
  }
  return {
    Parser,
    Evaluator,
    FunctionRegistry,
    extractDependencies: (node: ASTNode) => prepare(runtime, node).dependencies.slice(),
  };
}
