import type { NumericPrecisionContext } from '../../packages/core/src/parser/numeric-evaluation.js';
import { WtProtocolError } from './errors.mts';
import {
  FunctionHost,
  builtinDefinitions,
  registeredCallback,
  type RegistryView,
  type Definition,
  type FunctionCallback,
  type LazyCallback,
  type EvaluationClock,
  type EvaluationScope,
} from './functions.mts';
import { cloneData } from './immutable.mts';
import type {
  ASTNode,
  DecimalOptions,
  DecimalShape,
  EvaluationRequest,
  Precision,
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
const parsed = new WeakMap<
  ASTNode,
  { request: SyntaxRequest; fingerprint: string; dependencies: string[]; functions: string[] }
>();
const builtin = Symbol.for('welltaut.builtin.v1');

function parse(runtime: Host, request: SyntaxRequest): ParseResult {
  const session = runtime.createSession();
  try {
    const reply = session.execute({ parse: request });
    if (!reply.ok) throw new WtProtocolError(reply.code, reply.path);
    if ('error' in reply) return { ok: false, error: reply.error };
    const node = restoreSyntax(reply.nodes)[reply.root]!;
    parsed.set(node, {
      request,
      fingerprint: JSON.stringify(node),
      dependencies: reply.dependencies,
      functions: reply.functions,
    });
    return { ok: true, node };
  } finally {
    session.dispose();
  }
}

function prepare(runtime: Host, node: ASTNode) {
  const known = parsed.get(node);
  const fingerprint = JSON.stringify(node);
  if (known && known.fingerprint === fingerprint) return known;
  // A copied tree can use true, false and null as ordinary identifiers.
  // Give literal nodes private spellings that cannot shadow names in this tree.
  let prefix = 'wtLiteral';
  while (fingerprint.includes(prefix)) prefix += '_';
  const keywordLiterals: Record<string, boolean | null> = {};
  const source = expressionSource(node, (value) => {
    const key = prefix + String(value);
    keywordLiterals[key] = value;
    return key;
  });
  const result = parse(runtime, { source, syntax: { maxDepth: 512, identifiersOnly: true, keywordLiterals } });
  if (!result.ok) throw new WtProtocolError('COMPILE_INVALID_SYNTAX', '', result.error.message);
  return parsed.get(result.node)!;
}

function inputs(scope: EvaluationScope) {
  const decimals: Record<string, DecimalShape> = Object.create(null);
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
    // A scalar decimal mask decodes exact text. A JS number is already materialized.
    if (cell.decimal && !(cell.decimal === true && typeof cell.value === 'number')) decimals[path] = cell.decimal;
    const { value } = cell;
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [name, member] of Object.entries(value)) add(path + '.' + name, member as Input);
    } else add(path, value);
  }
  return { values, errors, ...(Object.keys(decimals).length && { decimals }) };
}

function precisionTable(
  context: NumericPrecisionContext | undefined,
  dependencies: string[],
): EvaluationRequest['precision'] {
  if (!context || !dependencies.length) return;
  const { policy } = context;
  const builtin =
    Object.hasOwn(policy, Symbol.for('welltaut.precisionPolicy.v1')) &&
    Object.hasOwn(policy.getResultPrecision, Symbol.for('welltaut.precisionPolicy.getResultPrecision.v1'));
  if (builtin && policy.promotionEnabled) return;
  const paths: Record<string, Precision> = Object.create(null);
  for (const path of dependencies) {
    if (path === '$item') continue;
    const mode = context.getPrecision(path);
    if (mode) paths[path] = mode;
  }
  if (builtin) return { paths };
  return {
    paths,
    fromStandard: policy.getResultPrecision('STANDARD', 'DECIMAL'),
    fromDecimal: policy.getResultPrecision('DECIMAL', 'STANDARD'),
  };
}

function evaluate(
  runtime: Host,
  registry: RegistryView | undefined,
  node: ASTNode,
  scope: EvaluationScope,
  clock: EvaluationClock,
  decimal?: DecimalOptions,
  precisionContext?: NumericPrecisionContext,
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
    (fn, args) => invokeLazy(runtime, registry, fn, args, clock, decimal, precisionContext),
    undefined,
    undefined,
    clock,
  );
  try {
    host.resolve(functions, registry);

    const precision = node.type === 'Identifier' ? undefined : precisionTable(precisionContext, input.dependencies);
    const reply = host.execute({
      evaluate: { ...request, ...inputs(scope), ...(precision && { precision }), ...(decimal && { decimal }) },
    });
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
  precision?: NumericPrecisionContext,
) {
  const scope: Record<string, EvaluationScope[string]> = Object.create(null);
  for (const [path, value] of Object.entries(args.values))
    scope[path] = { kind: 'value', value, ...(args.decimals?.[path] && { decimal: args.decimals[path] }) };
  for (const [path, error] of Object.entries(args.errors)) scope[path] = { kind: 'error', error };
  const nodes = restoreSyntax(args.nodes);
  const evaluateIn = (node: ASTNode, context: EvaluationScope) =>
    evaluate(runtime, registry, node, context, clock, args.decimal ? (decimal ?? {}) : undefined, precision);
  return fn(
    args.roots.map((id) => nodes[id]!),
    { scope, runtime: clock, evaluateIn, evaluate: (node) => evaluateIn(node, scope) },
  );
}

const defaultDepth = 100;

export function createExpressionTools(runtime: Host) {
  class Parser {
    readonly #options: ParserOptions;
    constructor(options: ParserOptions = {}) {
      const depth = options.maxDepth ?? defaultDepth;
      if (!Number.isInteger(depth) || depth < 1) throw new WtProtocolError('COMPILE_INVALID_METADATA', 'maxDepth');
      this.#options = cloneData(options);
      // Cap actual recursion at the portable stack limit.
      this.#options.maxDepth = Math.min(depth, 512);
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
    readonly #precision?: NumericPrecisionContext;
    constructor(
      registry: RegistryView,
      precision?: NumericPrecisionContext,
      clock: EvaluationClock = utc,
      decimal?: DecimalOptions,
    ) {
      this.#registry = registry;
      this.#precision = precision;
      this.#clock = clock;
      this.#decimal = decimal;
    }
    evaluate(node: ASTNode, scope: EvaluationScope) {
      return evaluate(runtime, this.#registry, node, scope, this.#clock, this.#decimal, this.#precision);
    }
  }
  return {
    Parser,
    Evaluator,
    FunctionRegistry: createRegistryClass(runtime),
    extractCalledFunctions: (node: ASTNode) => prepare(runtime, node).functions.slice(),
    extractDependencies: (node: ASTNode) => prepare(runtime, node).dependencies.slice(),
  };
}

// Engine-only consumers need the registry but not the standalone API classes.
export function createRegistryClass(runtime: Host) {
  // Only the frozen builtins are shared. Each registry owns its mutable map.
  let defaults: Map<string, Definition> | undefined;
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
      this.register({ name, arity, mode: 'eager', evaluate: registeredCallback(fn), ...options });
    }
    static createWithBuiltins() {
      const registry = new FunctionRegistry();
      if (defaults) {
        registry.#entries = new Map(defaults);
        return registry;
      }
      for (const definition of builtinDefinitions().values()) {
        const { name } = definition;
        if (definition.mode === 'lazy') {
          const fn: LazyCallback = (args, context) => {
            if (name === 'IF') {
              const test = context.evaluate(args[0]!);
              if (!test.ok) return test;
              if (typeof test.value !== 'boolean')
                return {
                  ok: false,
                  error: {
                    code: 'EVAL_TYPE_MISMATCH',
                    message: 'IF expected boolean condition, got ' + typeof test.value,
                  },
                };
              return context.evaluate(args[test.value ? 1 : 2]!);
            }
            if (name === 'COALESCE') {
              for (const node of args) {
                const result = context.evaluate(node);
                if (!result.ok || result.value !== null) return result;
              }
              return { ok: true, value: null };
            }
            return context.evaluate({ type: 'CallExpression', callee: name, args: [...args] });
          };
          Object.defineProperty(fn, builtin, { value: name });
          registry.register({ ...definition, evaluate: fn });
        } else {
          const fn: FunctionCallback = (args, clock = utc) => {
            if (name === 'TODAY') {
              const epoch = clock.clock();
              if (Number.isFinite(new Date(epoch).getTime())) {
                try {
                  return { ok: true, value: clock.formatDate(epoch) };
                } catch {
                  /* Invalid host time zone. */
                }
              }
              return {
                ok: false,
                error: { code: 'EVAL_INVALID_ARGUMENT', message: 'TODAY received an invalid timestamp from clock' },
              };
            }
            const scope: Record<string, EvaluationScope[string]> = Object.create(null);
            const nodes = args.map((value, index) => {
              const name = 'arg' + index;
              scope[name] = { kind: 'value', value };
              return { type: 'Identifier' as const, name };
            });
            return evaluate(runtime, undefined, { type: 'CallExpression', callee: name, args: nodes }, scope, clock);
          };
          Object.defineProperty(fn, builtin, { value: name });
          registry.register({ ...definition, evaluate: fn });
        }
      }
      defaults = new Map(registry.#entries);
      return registry;
    }
  }
  return FunctionRegistry;
}

export function parseExpression(runtime: Host, source: string) {
  return parse(runtime, { source, syntax: { maxDepth: defaultDepth } });
}
