import { ValueNode, ChangeSet, EvalError, EngineValue, ReadonlyEngineValue } from './model';

/** Observe a rejected continuation without awaiting or reading a foreign getter twice. */
export function observeThenable(result: unknown): boolean {
  if (result === null || (typeof result !== 'object' && typeof result !== 'function')) return false;
  const then: unknown = Reflect.get(result, 'then');
  if (typeof then !== 'function') return false;
  void new Promise<unknown>((resolve, reject) => {
    Reflect.apply(then, result, [resolve, reject]);
  }).catch(() => {});
  return true;
}

export function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return;
  }
  target[key] = value;
}

export function cloneEvalError(error: EvalError): EvalError {
  return {
    // Scalar diagnostics, including patternProblem, travel with every detached copy.
    ...error,
    ...(error.dependencyChain !== undefined ? { dependencyChain: [...error.dependencyChain] } : {}),
  };
}

export const EMPTY_RECORD = Object.freeze({});
export const EMPTY_PATHS: readonly string[] = Object.freeze([]);

export function emptyChangeSet(transactionId: string, timestamp: number): ChangeSet {
  return Object.freeze({
    transactionId,
    timestamp,
    changes: EMPTY_RECORD,
    errors: EMPTY_RECORD,
    deletedPaths: EMPTY_PATHS,
    visibilityChanges: EMPTY_RECORD,
  });
}

export function snapshotValue(value: EngineValue): ReadonlyEngineValue {
  return Array.isArray(value) ? Object.freeze(Array.from(value, snapshotValue)) : cloneValue(value);
}

export function freezeDetachedError(error: EvalError): Readonly<EvalError> {
  if (error.dependencyChain) Object.freeze(error.dependencyChain);
  return Object.freeze(error);
}

/** Visibility preparation already detached these diagnostics from the committed cache. */
export function withVisibilityChanges(
  changeSet: ChangeSet,
  visibility: {
    readonly visibilityChanges: Record<string, boolean>;
    readonly visibilityErrorChanges: Record<string, EvalError | null>;
  },
  orderChangedPaths: readonly string[] = [],
  presenceChangedPaths: readonly string[] = [],
): ChangeSet {
  const { visibilityChanges, visibilityErrorChanges } = visibility;
  const hasErrors = Object.keys(visibilityErrorChanges).length > 0;
  if (
    !orderChangedPaths.length &&
    !presenceChangedPaths.length &&
    !hasErrors &&
    Object.keys(visibilityChanges).length === 0
  )
    return changeSet;
  if (hasErrors) {
    for (const error of Object.values(visibilityErrorChanges)) {
      if (error) freezeDetachedError(error);
    }
  }
  return Object.freeze({
    ...changeSet,
    visibilityChanges: Object.freeze(visibilityChanges),
    ...(orderChangedPaths.length ? { orderChangedPaths: Object.freeze(orderChangedPaths) } : {}),
    ...(presenceChangedPaths.length ? { presenceChangedPaths: Object.freeze(presenceChangedPaths) } : {}),
    ...(hasErrors ? { visibilityErrorChanges: Object.freeze(visibilityErrorChanges) } : {}),
  });
}

export function cloneNode(node: ValueNode): ValueNode {
  if (node.kind === 'value') {
    return {
      kind: 'value',
      value: cloneValue(node.value),
      ...(node.decimal ? { decimal: structuredClone(node.decimal) } : {}),
    };
  }
  return { kind: 'error', error: cloneEvalError(node.error) };
}

// Keep unvalidated JavaScript inputs detached without treating records or dates as EngineValue.
export function cloneValue(value: EngineValue): EngineValue;
export function cloneValue(value: unknown): unknown;
export function cloneValue(value: unknown): unknown {
  if (value === 0) return 0;
  if (Array.isArray(value)) {
    return value.map(cloneValue);
  }
  if (value instanceof Date) return new Date(value.getTime());
  if (value !== null && typeof value === 'object') {
    const copy: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      setOwnProperty(copy, key, cloneValue(entry));
    }
    return copy;
  }
  return value;
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left instanceof Date || right instanceof Date) {
    return left instanceof Date && right instanceof Date && Object.is(left.getTime(), right.getTime());
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, i) => valuesEqual(item, right[i]));
  }
  if (Array.isArray(left) || Array.isArray(right)) return false;
  if (left !== null && right !== null && typeof left === 'object' && typeof right === 'object') {
    if (Object.getPrototypeOf(left) !== Object.getPrototypeOf(right)) return false;
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every(
        (key) =>
          Object.hasOwn(right, key) &&
          valuesEqual((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
      )
    );
  }
  return false;
}

export function evalErrorsEqual(left: EvalError | undefined, right: EvalError | undefined): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.code === right.code &&
      left.message === right.message &&
      left.patternProblem === right.patternProblem &&
      left.path === right.path &&
      left.dependencyPath === right.dependencyPath &&
      left.phase === right.phase &&
      left.rowKey === right.rowKey &&
      valuesEqual(left.dependencyChain, right.dependencyChain))
  );
}

export function nodeEquals(left: ValueNode | undefined, right: ValueNode | undefined): boolean {
  if (left === right) return true;
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === 'value' && right.kind === 'value') {
    return valuesEqual(left.value, right.value) && JSON.stringify(left.decimal) === JSON.stringify(right.decimal);
  }
  if (left.kind === 'error' && right.kind === 'error') {
    return evalErrorsEqual(left.error, right.error);
  }
  return false;
}
