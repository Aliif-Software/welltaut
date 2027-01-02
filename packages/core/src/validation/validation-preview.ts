import { CommandType, ErrorCode } from '../constants';
import { previewMutation, WtProtocolError } from '../core/errors';
import { isPlainRecord } from '../core/field-guards';
import type { ActionCommand, ChangeSet, EngineValue, PreviewView } from '../core/model';
import { observeThenable } from '../core/transaction';
import type { ValidationQuery } from './validation-scope';
import type { CustomValidatorFn, ValidationMessage, ValidationStatus } from './wt-validation';

export type ScopedValidationStatus = ValidationStatus;

export interface ValidationPreviewView extends PreviewView {
  getValidationStatus(query?: ValidationQuery | readonly string[]): ScopedValidationStatus;
}

export type ValidationPreviewCallback<Result> = (
  view: ValidationPreviewView,
  changeSet: ChangeSet,
) => Result & (Extract<Result, PromiseLike<unknown>> extends never ? unknown : never);

export const PreviewCommandLimit = {
  Depth: 64,
  Nodes: 1_000_000,
  Units: 16_777_216,
} as const;

function invalid(): never {
  throw new WtProtocolError(ErrorCode.InvalidCommand, 'Expected plain preview commands.');
}

function limit(actual: number, maximum: number, units: string): void {
  if (actual > maximum) {
    throw new WtProtocolError(ErrorCode.InvalidCommand, 'Preview command limit exceeded.', {
      operation: 'withPreview',
      reason: 'resource',
      actual,
      limit: maximum,
      units,
    });
  }
}

/** Snapshot before execution so a derivation cannot change later input or install a getter. */
class CommandSnapshot {
  private readonly active = new Set<object>();
  private nodes = 1; // The command list itself.
  private units = 0;

  private reserve(depth: number, children: number): void {
    if (children > 0) limit(depth + 1, PreviewCommandLimit.Depth, 'depth');
    // Charge every sibling before descent, including repeated references.
    this.nodes += children;
    limit(this.nodes, PreviewCommandLimit.Nodes, 'nodes');
  }

  private text(value: string): void {
    this.units += value.length;
    limit(this.units, PreviewCommandLimit.Units, 'UTF-16 units');
  }

  private own(target: object, key: PropertyKey, depth: number): unknown {
    const entry = Object.getOwnPropertyDescriptor(target, key);
    if (!entry?.enumerable || !Object.hasOwn(entry, 'value')) invalid();
    return this.copyData(entry.value, depth + 1);
  }

  copyData(value: unknown, depth: number): unknown {
    if (value === null || typeof value !== 'object') {
      if (typeof value === 'symbol' || typeof value === 'function' || typeof value === 'bigint') invalid();
      if (typeof value === 'string') this.text(value);
      return value;
    }
    if (this.active.has(value)) invalid();
    this.active.add(value);
    try {
      if (Array.isArray(value)) {
        if (Object.getPrototypeOf(value) !== Array.prototype) invalid();
        const length = value.length;
        this.reserve(depth, length);
        if (Reflect.ownKeys(value).length !== length + 1) invalid();
        const values: unknown[] = [];
        for (let index = 0; index < length; index++) values.push(this.own(value, index, depth));
        return values;
      }
      if (!isPlainRecord(value)) invalid();
      const keys = Reflect.ownKeys(value);
      this.reserve(depth, keys.length);
      for (const key of keys) {
        if (typeof key !== 'string') invalid();
        this.text(key);
      }
      const result: Record<string, unknown> = Object.create(null);
      for (const key of keys as string[]) result[key] = this.own(value, key, depth);
      return result;
    } finally {
      this.active.delete(value);
    }
  }
}

export function previewCommands(commands: ActionCommand[]): ActionCommand[] {
  if (!Array.isArray(commands)) invalid();
  const copy = new CommandSnapshot().copyData(commands, 0) as ActionCommand[];
  for (const command of copy) {
    if (
      !isPlainRecord(command) ||
      typeof command.type !== 'string' ||
      typeof command.path !== 'string' ||
      (command.origin !== undefined && typeof command.origin !== 'string')
    )
      invalid();
    for (const key of Object.keys(command)) {
      if (key === 'type' || key === 'path' || key === 'origin') continue;
      switch (command.type) {
        case CommandType.MoveItem:
          if (key !== 'rowKey' && key !== 'toPosition') invalid();
          break;
        case CommandType.RemoveItem:
          if (key !== 'index') invalid();
          break;
        default:
          if (command.type === CommandType.Delete || key !== 'payload') invalid();
      }
    }
  }
  // Derivation plugins receive ordinary command records during execute().
  // Copy only the validated top level. Nested payloads retain their isolated representation.
  return copy.map((command) => ({ ...command }));
}

/** Release both the engine view and validation overlay even if a method escapes. */
export function projectValidation<Result>(
  source: { view: PreviewView; read: ValidationPreviewView['getValidationStatus'] } | undefined,
  changes: ChangeSet,
  project: ValidationPreviewCallback<Result>,
): ReturnType<ValidationPreviewCallback<Result>> {
  function active() {
    if (!source)
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'The validation preview has expired.', {
        reason: 'expiredPreview',
      });
    return source;
  }
  function reader(path: string) {
    const { view } = active();
    if (typeof path !== 'string') throw new WtProtocolError(ErrorCode.InvalidCommand, 'Expected a preview path.');
    return view;
  }
  const view = Object.freeze<ValidationPreviewView>({
    get isCompiled() {
      return active().view.isCompiled;
    },
    getValue: (path) => reader(path).getValue(path),
    isFieldVisible: (path) => reader(path).isFieldVisible(path),
    explain: (path) => reader(path).explain(path),
    getCollectionRows: (path) => reader(path).getCollectionRows(path),
    getPresentationRows: (path) => reader(path).getPresentationRows(path),
    getValidationStatus: (query) => active().read(query),
  });
  try {
    return project(view, changes);
  } finally {
    source = undefined;
  }
}

/** A staged callback has a value and path only. Do not close over a live engine. */
export function previewValidator(
  validate: CustomValidatorFn,
  rule: string,
  path: string,
  value: EngineValue | undefined,
): 'valid' | 'failed' | ValidationMessage {
  let accessed = false;
  try {
    const answer = validate(value, {
      path,
      get engine(): never {
        accessed = true;
        throw new WtProtocolError(ErrorCode.InvalidCommand, 'The engine is unavailable to a staged validator.', {
          reason: 'stagedRead',
        });
      },
    });
    if (!observeThenable(answer) && !accessed) return answer === true ? 'valid' : 'failed';
  } catch (error) {
    if (error instanceof WtProtocolError && error.details?.reason === previewMutation) throw error;
  }
  return {
    rule,
    code: ErrorCode.PreviewValidator,
    message: `Cannot evaluate validator "${rule}" in a preview`,
  };
}
