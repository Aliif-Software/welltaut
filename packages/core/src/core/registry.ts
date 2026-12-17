import { ErrorCode } from '../constants';
import { allBuiltins, isBuiltinEvaluator, matchDefinition } from './builtins';
import { WtProtocolError } from './errors';
import {
  FunctionMode,
  FunctionName,
  type FunctionArity,
  type FunctionCallback,
  type FunctionDefinition,
  type FunctionRegistrationOptions,
  type EvalResult,
  type EngineValue,
  type IFunctionRegistryView,
} from './model';
import { cloneValue } from './transaction';

export interface IFunctionRegistry extends IFunctionRegistryView {
  register(def: FunctionDefinition): void;
  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void;
  /** Undo registrations made during a failed adapter compile, before the registry freezes. */
  captureRegistrationRollback?(): () => void;
  freeze(): void;
}

export class FunctionRegistry implements IFunctionRegistry {
  private definitions = new Map<string, FunctionDefinition>();
  private frozen = false;

  get(name: string): FunctionDefinition | undefined {
    return this.definitions.get(name);
  }

  register(def: FunctionDefinition): void {
    if (this.frozen) {
      throw new WtProtocolError(
        ErrorCode.RegistryFrozen,
        `Cannot register function "${def.name}": registry is frozen. ` +
          'Registration must occur before compile().',
      );
    }

    if (this.definitions.has(def.name)) {
      throw new WtProtocolError(
        ErrorCode.DuplicateFunction,
        `Function "${def.name}" is already registered`,
      );
    }

    const frozenDef: FunctionDefinition = Object.freeze({
      ...def,
      arity: Object.freeze({ ...def.arity }),
    });
    this.definitions.set(def.name, frozenDef);
  }

  registerFunction(
    name: string,
    arity: FunctionArity,
    evaluate: FunctionCallback,
    options?: FunctionRegistrationOptions,
  ): void {
    this.register({
      name,
      arity,
      mode: FunctionMode.Eager,
      ...(options?.pure !== undefined ? { pure: options.pure } : {}),
      // A callback wrapper would erase the built-in identity used for literal checks.
      evaluate: isBuiltinEvaluator(FunctionName.Match, evaluate)
        ? matchDefinition.evaluate
        : (args) => normalizeFunctionResult(evaluate(args.map((arg) => cloneValue(arg)))),
    });
  }

  captureRegistrationRollback(): () => void {
    const previous = new Map(this.definitions);
    return () => {
      // A saved rollback must never reopen a successfully compiled registry.
      if (!this.frozen) this.definitions = previous;
    };
  }

  freeze(): void {
    this.frozen = true;
  }

  isFrozen(): boolean {
    return this.frozen;
  }

  static createWithBuiltins(): FunctionRegistry {
    const registry = new FunctionRegistry();
    for (const def of allBuiltins) {
      registry.register(def);
    }
    return registry;
  }
}

function normalizeFunctionResult(
  result: EngineValue | EvalResult<EngineValue>,
): EvalResult<EngineValue> {
  if (isEvalResult(result)) {
    return result;
  }
  return { ok: true, value: result };
}

function isEvalResult(
  result: EngineValue | EvalResult<EngineValue>,
): result is EvalResult<EngineValue> {
  return typeof result === 'object' && result !== null && !Array.isArray(result) && 'ok' in result;
}
