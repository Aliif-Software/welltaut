import type {
  ASTNode,
  DecimalShape,
  EvaluationResult,
  LazyArguments,
  Command,
  Diagnostic,
  FunctionAnswer,
  FunctionArity,
  FunctionCommand,
  Input,
  Session,
  SessionResult,
} from './calculate.mjs';
import { WtProtocolError } from './errors.mts';
import { cloneData } from './immutable.mts';

export type { FunctionArity };
export type FunctionCallback = (
  args: Input[],
  runtime?: EvaluationClock,
) => Input | { ok: true; value: Input } | { ok: false; error: Diagnostic };

export interface FunctionRegistration {
  name: string;
  arity: FunctionArity;
  evaluate: FunctionCallback;
  pure?: boolean;
}

export interface Registry {
  get(name: string): Definition | undefined;
  isFrozen(): boolean;
  registerFunction(name: string, arity: FunctionArity, evaluate: FunctionCallback, options?: { pure?: boolean }): void;
  captureRegistrationRollback?(): () => void;
  freeze(): void;
}

export interface EvaluationScope {
  readonly [path: string]:
    | { kind: 'value'; value: Input; decimal?: DecimalShape }
    | { kind: 'error'; error: Diagnostic };
}

export interface EvaluationClock {
  clock(): number;
  formatDate(epoch: number): string;
  timeZone: string;
}
export interface LazyContext {
  readonly scope: EvaluationScope;
  readonly runtime: EvaluationClock;
  evaluate(node: ASTNode): EvaluationResult;
  evaluateIn(node: ASTNode, scope: EvaluationScope): EvaluationResult;
}
export type LazyCallback = (args: readonly ASTNode[], context: LazyContext) => EvaluationResult;
type LazyHandler = (evaluate: LazyCallback, args: LazyArguments) => EvaluationResult;
export type RegistryView = Pick<Registry, 'get'>;
export type Definition = {
  readonly name: string;
  readonly arity: FunctionArity;
  readonly pure?: boolean;
} & (
  | { readonly mode: 'eager'; readonly evaluate?: FunctionCallback }
  | { readonly mode: 'lazy'; readonly evaluate?: LazyCallback }
);

export function builtinDefinitions() {
  const entries = new Map<string, Definition>();
  const lazy = new Set(['IF', 'COALESCE', 'ALL', 'ANY', 'COUNT_IF', 'SUM_IF']);
  function add(names: string, arity: FunctionArity) {
    Object.freeze(arity);
    for (const name of names.split(' ')) {
      entries.set(
        name,
        Object.freeze({ name, arity, mode: lazy.has(name) ? 'lazy' : 'eager', pure: name !== 'TODAY' }),
      );
    }
  }
  add('TODAY', { kind: 'exact', count: 0 });
  add('ABS CEIL FLOOR SQRT DECIMAL TO_NUMBER IS_NULL TEXT LEN TRIM UPPER LOWER', { kind: 'exact', count: 1 });
  add('MOD POWER CONTAINS MATCH DATE_ADD DATE_DIFF ALL ANY COUNT_IF', { kind: 'exact', count: 2 });
  add('IF', { kind: 'exact', count: 3 });
  add('ROUND SUM_IF', { kind: 'range', min: 2, max: 3 });
  add('COALESCE CONCAT SUM COUNT MIN MAX AVG', { kind: 'variadic', min: 1 });
  return entries;
}

const builtins = builtinDefinitions();

function normalize(output: ReturnType<FunctionCallback>): FunctionAnswer {
  let value: unknown = output;
  if (typeof output === 'object' && output !== null && !Array.isArray(output) && 'ok' in output) {
    if (output.ok === false) {
      const { code, message, patternProblem, dependencyPath, path, dependencyChain } = output.error;
      return {
        error: {
          code,
          message,
          ...(path !== undefined && { path }),
          ...(dependencyChain !== undefined && { dependencyChain }),
          ...(dependencyPath !== undefined && { dependencyPath }),
          ...(patternProblem !== undefined && { patternProblem }),
        },
      };
    }
    value = output.value;
  }
  const invalid = { error: { code: 'EVAL_TYPE_MISMATCH', message: 'Expected an engine value' } };
  const checking = new Set<unknown>();
  const completed = new Set<unknown>();
  const stack: { value: unknown; end?: boolean }[] = [{ value }];
  while (stack.length) {
    const { value: item, end } = stack.pop()!;
    if (end) {
      checking.delete(item);
      completed.add(item);
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item))
        return { error: { code: 'EVAL_NUMERIC_OVERFLOW', message: 'Expected a finite result' } };
    } else if (Array.isArray(item)) {
      if (completed.has(item)) continue;
      if (checking.has(item) || item.length > 1_048_576) return invalid;
      checking.add(item);
      stack.push({ value: item, end: true });
      for (const child of item) stack.push({ value: child });
    } else if (item !== null && typeof item !== 'boolean' && typeof item !== 'string') {
      return invalid;
    }
  }
  return { value: cloneData(value) as Input };
}

export function builtinIdentity(definition: { evaluate?: unknown }) {
  if (typeof definition.evaluate === 'function') {
    return Object.getOwnPropertyDescriptor(definition.evaluate, Symbol.for('welltaut.builtin.v1'))?.value as
      | string
      | undefined;
  }
}
export function registeredCallback(fn: FunctionCallback): FunctionCallback {
  if (builtinIdentity({ evaluate: fn })) return fn;
  return (args) => {
    const value = fn(cloneData(args));
    if (value && typeof value === 'object' && 'ok' in value) return value;
    return { ok: true, value };
  };
}
function describeFunction(definition: Definition) {
  if (definition.mode === 'lazy') return { ...definition.arity, lazy: true };
  if (builtinIdentity(definition) === 'MATCH') return { ...definition.arity, builtin: 'MATCH' as const };
  return definition.arity;
}

function evaluates(command: Command) {
  return (
    ('stage' in command &&
      ('apply' in command.stage ||
        'derive' in command.stage ||
        'project' in command.stage ||
        'read' in command.stage ||
        'seal' in command.stage ||
        'finish' in command.stage)) ||
    'evaluate' in command ||
    'fieldExpression' in command ||
    'preflight' in command ||
    'compile' in command ||
    'batch' in command ||
    'preview' in command ||
    'restore' in command ||
    'import' in command ||
    'structuredImport' in command ||
    'undo' in command ||
    'redo' in command ||
    'validate' in command ||
    'validationView' in command ||
    'validationStatus' in command ||
    ('asyncValidation' in command && command.asyncValidation.type === 'resolve')
  );
}

/** Execute callbacks only on an unpublished command. Each retry supplies earlier answers in call order. */
export class FunctionHost implements Session {
  readonly #base: Session;
  get reserveSchema() {
    return this.#base.reserveSchema;
  }
  readonly #extensions: Map<string, Definition>;
  get closed() {
    return this.#base.closed;
  }
  #frozen = false;
  #calling = false;

  readonly #registry?: Registry;
  readonly #defaults?: RegistryView | (() => RegistryView);

  readonly view = Object.freeze({
    get: (name: string) =>
      this.#registry
        ? this.#registry.get(name)
        : (this.#extensions.get(name) ??
          (typeof this.#defaults === 'function' ? this.#defaults().get(name) : this.#defaults?.get(name)) ??
          builtins.get(name)),
    isFrozen: () => this.#frozen || !!this.#registry?.isFrozen(),
  });

  dateForEvaluation?: () => string | null;
  readonly #lazy?: LazyHandler;
  readonly clock?: EvaluationClock;
  readonly #onError: (error: unknown) => void;
  constructor(
    base: Session,
    onError: (error: unknown) => void,
    registry?: Registry,
    lazy?: LazyHandler,
    defaults?: RegistryView | (() => RegistryView),
    extensions = new Map<string, Definition>(),
    clock?: EvaluationClock,
  ) {
    this.#extensions = extensions;
    this.clock = clock;
    this.#lazy = lazy;
    this.#defaults = defaults;
    this.#registry = registry;
    this.#onError = onError;
    this.#base = base;
  }

  checkpoint() {
    const previous = new Map(this.#extensions);
    const restore = this.#registry?.captureRegistrationRollback?.();
    return () => {
      if (this.#frozen) return;
      restore?.();
      this.#extensions.clear();
      for (const [key, value] of previous) this.#extensions.set(key, value);
    };
  }

  resolve(names: readonly string[], registry: RegistryView | undefined = this.#registry) {
    if (!registry) return;
    for (const name of names) {
      const definition = registry.get(name);
      if (!definition?.evaluate) {
        if (builtins.has(name))
          this.#extensions.set(name, {
            name,
            mode: 'lazy',
            arity: { kind: 'variadic', min: 0 },
            evaluate: () => ({
              ok: false,
              error: { code: 'EVAL_UNKNOWN_FUNCTION', message: 'Unknown function: ' + name, dependencyPath: name },
            }),
          });
        continue;
      }
      if (builtinIdentity(definition) === name && !(name === 'TODAY' && !this.#registry)) continue;
      this.#extensions.set(name, definition);
    }
  }

  freeze() {
    this.#registry?.freeze();
    this.#frozen = true;
  }

  register(name: string, arity: FunctionArity, evaluate: FunctionCallback, options?: { pure?: boolean }) {
    if (this.#frozen || this.#calling)
      throw new WtProtocolError(
        'WT_REGISTRY_FROZEN',
        '',
        'Cannot register function "' + name + '". The registry is frozen.',
      );
    if (this.#registry) {
      this.#registry.registerFunction(name, arity, evaluate, options);
      this.resolve([name]);
      return;
    }
    if (this.view.get(name))
      throw new WtProtocolError('WT_DUPLICATE_FUNCTION', '', 'Function "' + name + '" is already registered');
    this.#extensions.set(
      name,
      Object.freeze({
        name,
        arity: Object.freeze({ ...arity }),
        mode: 'eager',
        evaluate: registeredCallback(evaluate),
        ...options,
      }),
    );
  }

  get hasExtensions() {
    return this.#extensions.size > 0;
  }

  onRevision(listener: (revision: number | null) => void) {
    return this.#base.onRevision(listener);
  }

  execute<C extends Command | FunctionCommand>(command: C): SessionResult<C> {
    // Without extensions or a calendar, even evaluating commands go
    // directly to Blood. Avoid inspecting every command variant.
    if (!this.#extensions.size && !this.dateForEvaluation) return this.#base.execute(command);
    if ('withFunctions' in command || !evaluates(command)) return this.#base.execute(command);
    // Resolve TODAY only when the evaluator actually reaches the call.
    const calendar = this.dateForEvaluation && !this.#extensions.has('TODAY') ? this.dateForEvaluation : undefined;
    // A targeted staged read can inspect settled inputs. It must never
    // start another callback loop or replay the pending command.
    if (this.#calling && !('stage' in command && 'read' in command.stage))
      throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Cannot evaluate recursively from a host function');
    const functions = Object.fromEntries([...this.#extensions].map(([name, entry]) => [name, describeFunction(entry)]));
    if (calendar) functions.TODAY = { kind: 'exact', count: 0 };
    const answers: Record<string, FunctionAnswer[]> = Object.create(null);
    const request: FunctionCommand = {
      withFunctions: { command, functions, answers },
    };
    for (;;) {
      const reply = this.#base.execute(request);
      if (!reply.ok || !('calls' in reply)) return reply as SessionResult<C>;
      if (this.#calling)
        throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Cannot evaluate recursively from a host function');
      if (!reply.calls.length) throw new WtProtocolError('WT_INVALID_COMMAND');
      request.withFunctions.revision = reply.revision;
      this.#calling = true;
      try {
        for (const { name, scope, args, lazy } of reply.calls) {
          if (calendar && name === 'TODAY') {
            const day = calendar();
            (answers[scope] ??= []).push(
              day === null
                ? { error: { code: 'EVAL_INVALID_ARGUMENT', message: 'Invalid clock value' } }
                : { value: day },
            );
            continue;
          }
          const definition = this.#extensions.get(name);
          if (!definition?.evaluate) throw new WtProtocolError('WT_INVALID_COMMAND', name);
          const entries = (answers[scope] ??= []);
          try {
            if (definition.mode === 'lazy') {
              if (!lazy || !this.#lazy) throw new WtProtocolError('WT_INVALID_COMMAND', name);
              entries.push(normalize(this.#lazy(definition.evaluate, lazy)));
            } else entries.push(normalize(definition.evaluate(args, this.clock)));
          } catch (error) {
            if (error instanceof WtProtocolError && error.details?.reason === 'previewMutation') throw error;
            if (
              !(
                'validate' in command ||
                'validationStatus' in command ||
                'validationView' in command ||
                'asyncValidation' in command
              )
            )
              throw error;
            this.#onError(error);
            entries.push({ error: { code: 'EVAL_CALLBACK_FAILED', message: 'Validation callback failed' } });
          }
        }
      } finally {
        this.#calling = false;
      }
    }
  }

  dispose() {
    this.#base.dispose();
  }
}
