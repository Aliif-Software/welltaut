import { CommandType, ErrorCode } from '../constants';
import type { WtEngine } from '../core/engine';
import { getEngineInternalHost } from '../core/engine-internal';
import { WtProtocolError } from '../core/errors';
import { isPlainRecord } from '../core/field-guards';
import type { ActionCommand, ChangeSet, WtSchema } from '../core/model';
import { WtValidation } from './wt-validation';

export interface StateTransition {
  /** Destination input path to source field path. All reads precede writes. */
  readonly updates: Readonly<Record<string, string>>;
  /** A Boolean or numeric 0/1 field in the current state. */
  readonly condition?: string;
  /** Additional staged validation paths. Destinations are always checked. */
  readonly validate?: readonly string[];
}

/** A synchronous failure during repeat(). Earlier iterations remain committed. */
export class TransitionRepeatError extends WtProtocolError {
  constructor(
    readonly executedCount: number,
    override readonly cause: unknown,
  ) {
    const protocol = cause instanceof WtProtocolError ? cause : undefined;
    const message = cause instanceof Error ? cause.message : 'Transition failed.';
    super(protocol?.code ?? ErrorCode.InvalidCommand, `Stopped after ${executedCount} iterations. ${message}`, {
      ...protocol?.details,
      executedCount,
    });
    this.name = 'TransitionRepeatError';
  }
}

function invalid(message: string): never {
  throw new WtProtocolError(ErrorCode.InvalidCommand, message);
}

interface Plan {
  condition: string | undefined;
  copies: [string, string][];
  paths: string[];
}

function snapshot(name: string, definition: StateTransition): Plan {
  if (!isPlainRecord(definition) || !isPlainRecord(definition.updates)) invalid(`Invalid transition "${name}".`);
  const { updates, condition, validate = [] } = definition;
  const copies = Object.entries(updates);
  if (!copies.length) invalid(`Transition "${name}" requires at least one update.`);
  if (!Array.isArray(validate)) invalid(`Invalid validation paths for "${name}".`);
  return { condition, copies, paths: [...copies.map(([path]) => path), ...validate] };
}

function checkPath(schema: WtSchema, path: string) {
  if (typeof path !== 'string' || !Object.hasOwn(schema, path)) invalid(`Unknown transition path "${path}".`);
}

function checkPlan(schema: WtSchema, { condition, copies, paths }: Plan): void {
  if (condition !== undefined) checkPath(schema, condition);
  for (const path of paths) checkPath(schema, path);
  for (const [path, source] of copies) {
    checkPath(schema, source);
    const target = schema[path]!;
    if (target.rule !== undefined || target.group || target.collection) invalid(`Invalid transition target "${path}".`);
  }
}

function enabled(engine: WtEngine, path: string): boolean {
  const { value, error } = engine.explain(path);
  if (!error && !getEngineInternalHost(engine).getVisibilityError(path)) {
    if (typeof value === 'boolean') return value;
    if (value === 0 || value === 1) return value === 1;
    if ((value === '0' || value === '1') && (engine.isDecimalResult(path) || engine.isDecimalInput(path))) {
      return value === '1';
    }
  }
  invalid(`Invalid transition condition "${path}". Expected a Boolean or numeric 0 or 1.`);
}

function referenceCommands(engine: WtEngine, plan: Plan): ActionCommand[] | undefined {
  if (plan.condition !== undefined && !enabled(engine, plan.condition)) return;
  const commands: ActionCommand[] = [];
  for (const [path, source] of plan.copies) {
    const { value, error } = engine.explain(source);
    if (error || value === undefined) invalid(`Cannot read transition source "${source}".`);
    const payload = engine.isDecimalInput(path) && typeof value === 'number' ? String(value) : value;
    commands.push({ type: CommandType.SetValue, path, payload });
  }
  return commands;
}

/** Named synchronous transfers for deterministic schemas. Each iteration is a separate transaction. */
export class EngineTransitions<Name extends string> {
  private readonly plans = new Map<string, Plan>();
  private readonly validation: WtValidation;
  private readonly ownsValidation: boolean;
  private readonly engine: WtEngine;
  private revision = -1;
  private disposed = false;

  constructor(source: WtEngine | WtValidation, definitions: Readonly<Record<Name, StateTransition>>) {
    this.engine = 'engine' in source ? source.engine : source;
    if (!isPlainRecord(definitions)) invalid('Expected a record of transition definitions.');
    for (const name of Object.keys(definitions) as Name[]) {
      this.plans.set(name, snapshot(name, definitions[name]));
    }
    // Do not attach a validation observer if the definitions are invalid.
    this.checkSchema();
    this.ownsValidation = !('engine' in source);
    this.validation = 'engine' in source ? source : new WtValidation(source);
  }

  /** Release only the validation runtime created by the engine constructor overload. */
  destroy(): void {
    if (this.disposed) return;
    if (this.ownsValidation) this.validation.destroy();
    this.disposed = true;
  }

  private checkSchema(): void {
    const engine = this.engine;
    if (this.disposed) invalid('Transitions have been disposed.');
    if (!engine.isCompiled())
      throw new WtProtocolError(ErrorCode.EngineNotCompiled, 'Compile before defining transitions.');
    const host = getEngineInternalHost(engine);
    if (engine.isEmitting() || engine.isInTransaction() || host.isInPreview?.())
      invalid('Transitions require an idle engine.');
    const revision = engine.getSchemaRevision();
    if (revision === this.revision) return;
    const schema = host.getReadonlySchema();
    for (const plan of this.plans.values()) checkPlan(schema, plan);
    this.revision = revision;
  }

  private prepare(name: Name) {
    this.checkSchema();
    const plan = this.plans.get(name);
    if (!plan) invalid(`Unknown transition "${name}".`);
    const { engine } = this;
    const planner = getEngineInternalHost(engine).planTransition;
    const commands = planner
      ? planner({
          updates: Object.fromEntries(plan.copies),
          ...(plan.condition !== undefined && { condition: plan.condition }),
          validate: plan.paths.slice(plan.copies.length),
        })
      : referenceCommands(engine, plan);
    if (!commands) return;
    const preview = this.validation.withPreview(commands, (view, changes) => {
      const error =
        Object.values(changes.errors)[0] ?? Object.values(changes.visibilityErrorChanges ?? {}).find(Boolean);
      if (error) invalid(`Transition failed at ${error.path}: ${error.message}`);
      // A plugin can change the schema while deriving commands.
      checkPlan(getEngineInternalHost(engine).getReadonlySchema(), plan);
      for (const path of plan.paths) if (!view.explain(path).exists) invalid(`Unknown validation path "${path}".`);
      const status = view.getValidationStatus(plan.paths);
      if (!status.ready || !status.valid) invalid(`Transition validation failed at ${status.issues[0]?.path ?? name}.`);
      return changes;
    });
    return { commands, preview };
  }

  /** Return staged changes, or undefined for a false guard. Failures throw synchronously. */
  previewTransition(name: Name): ChangeSet | undefined {
    return this.prepare(name)?.preview;
  }

  /** Return committed changes, or undefined for a false guard. Failures throw synchronously. */
  transition(name: Name): ChangeSet | undefined {
    const prepared = this.prepare(name);
    if (prepared) return this.engine.execute(prepared.commands);
  }

  /** Count completed steps. An iteration failure throws TransitionRepeatError with the same count. */
  repeat(name: Name, limit: number): number {
    if (!Number.isSafeInteger(limit) || limit < 0) invalid('Repeat requires a nonnegative integer limit.');
    let count = 0;
    try {
      while (count < limit && this.transition(name)) count++;
      return count;
    } catch (cause) {
      throw new TransitionRepeatError(count, cause);
    }
  }
}
