import type {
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

export type { FunctionArity };
export type FunctionCallback = (args: Input[]) => Input | { ok: true; value: Input } | { ok: false; error: Diagnostic };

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

interface Definition {
  readonly name: string;
  readonly arity: FunctionArity;
  readonly mode: 'lazy' | 'eager';
  readonly pure?: boolean;
  readonly evaluate?: FunctionCallback;
}

function builtinDefinitions() {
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
    if (output.ok === false) return { error: { code: output.error.code, message: output.error.message } };
    value = output.value;
  }
  const invalid = { error: { code: 'EVAL_TYPE_MISMATCH', message: 'Expected an engine value' } };
  const checking = new Set<unknown>();
  const stack: { value: unknown; end?: boolean }[] = [{ value }];
  while (stack.length) {
    const { value: item, end } = stack.pop()!;
    if (end) {
      checking.delete(item);
    } else if (typeof item === 'number') {
      if (!Number.isFinite(item))
        return { error: { code: 'EVAL_NUMERIC_OVERFLOW', message: 'Expected a finite result' } };
    } else if (Array.isArray(item)) {
      if (checking.has(item) || item.length > 1_048_576) return invalid;
      checking.add(item);
      stack.push({ value: item, end: true });
      for (const child of item) stack.push({ value: child });
    } else if (item !== null && typeof item !== 'boolean' && typeof item !== 'string') {
      return invalid;
    }
  }
  return { value: structuredClone(value) as Input };
}

function evaluates(command: Command) {
  return (
    ('stage' in command && ('apply' in command.stage || 'read' in command.stage || 'seal' in command.stage)) ||
    'compile' in command ||
    'batch' in command ||
    'preview' in command ||
    'restore' in command ||
    'import' in command ||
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
  readonly #extensions = new Map<string, Definition>();
  #frozen = false;
  #calling = false;

  readonly #registry?: Registry;

  readonly view = Object.freeze({
    get: (name: string) =>
      this.#registry ? this.#registry.get(name) : (this.#extensions.get(name) ?? builtins.get(name)),
    isFrozen: () => this.#frozen || !!this.#registry?.isFrozen(),
  });

  readonly #onError: (error: unknown) => void;
  constructor(base: Session, onError: (error: unknown) => void, registry?: Registry) {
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

  resolve(names: readonly string[]) {
    if (!this.#registry) return;
    for (const name of names) {
      const definition = this.#registry.get(name);
      if (!definition?.evaluate) continue;
      const builtin = Symbol.for('welltaut.builtin.v1');
      if (Object.getOwnPropertyDescriptor(definition.evaluate, builtin)?.value === name) continue;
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
      Object.freeze({ name, arity: Object.freeze({ ...arity }), mode: 'eager', evaluate, ...options }),
    );
  }

  onRevision(listener: (revision: number | null) => void) {
    return this.#base.onRevision(listener);
  }

  execute<C extends Command | FunctionCommand>(command: C): SessionResult<C> {
    if ('withFunctions' in command || !this.#extensions.size || !evaluates(command)) return this.#base.execute(command);
    if (this.#calling)
      throw new WtProtocolError('WT_INVALID_COMMAND', '', 'Cannot evaluate recursively from a host function');
    const functions = Object.fromEntries([...this.#extensions].map(([name, entry]) => [name, entry.arity]));
    const answers: Record<string, FunctionAnswer[]> = Object.create(null);
    const request: FunctionCommand = { withFunctions: { command, functions, answers } };
    for (;;) {
      const reply = this.#base.execute(request);
      if (!reply.ok || !('calls' in reply)) return reply as SessionResult<C>;
      if (!reply.calls.length) throw new WtProtocolError('WT_INVALID_COMMAND');
      request.withFunctions.revision = reply.revision;
      this.#calling = true;
      try {
        for (const { name, scope, args } of reply.calls) {
          const evaluate = this.#extensions.get(name)?.evaluate;
          if (!evaluate) throw new WtProtocolError('WT_INVALID_COMMAND', name);
          const entries = (answers[scope] ??= []);
          try {
            entries.push(normalize(evaluate(args)));
          } catch (error) {
            if (error instanceof WtProtocolError && error.details.reason === 'previewMutation') throw error;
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
    this.#extensions.clear();
  }
}
