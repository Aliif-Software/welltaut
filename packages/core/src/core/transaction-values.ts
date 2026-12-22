import { ErrorCode } from '../constants';
import { WtProtocolError } from './errors';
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
  if (!Array.isArray(value)) return cloneValue(value);
  const rootCopy: unknown[] = [];
  rootCopy.length = value.length;
  const stack: { readonly source: readonly unknown[]; readonly target: unknown[] }[] = [
    { source: value, target: rootCopy },
  ];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) break;
    for (let i = 0; i < frame.source.length; i += 1) {
      const item = frame.source[i];
      if (Array.isArray(item)) {
        const child: unknown[] = [];
        child.length = item.length;
        frame.target[i] = child;
        stack.push({ source: item, target: child });
      } else {
        frame.target[i] = cloneLeafValue(item);
      }
    }
    Object.freeze(frame.target);
  }
  return rootCopy as ReadonlyEngineValue;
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
interface CloneFrame {
  readonly source: unknown[] | Record<string, unknown>;
  readonly target: unknown[] | Record<string, unknown>;
  readonly keys?: readonly string[];
  index: number;
}

function createCloneContainer(value: unknown): unknown[] | Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    copy.length = value.length;
    return copy;
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) return {};
  return undefined;
}

function cloneLeafValue(value: unknown): unknown {
  if (value === 0) return 0;
  if (value instanceof Date) return new Date(value.getTime());
  return value;
}

export function cloneValue(value: EngineValue): EngineValue;
export function cloneValue(value: unknown): unknown;
export function cloneValue(value: unknown): unknown {
  const rootTarget = createCloneContainer(value);
  if (rootTarget === undefined) return cloneLeafValue(value);
  const rootSource = value as unknown[] | Record<string, unknown>;
  const ancestors = new Set<object>([rootSource]);
  const stack: CloneFrame[] = [
    {
      source: rootSource,
      target: rootTarget,
      ...(Array.isArray(rootSource) ? {} : { keys: Object.keys(rootSource) }),
      index: 0,
    },
  ];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (Array.isArray(frame.source)) {
      const target = frame.target as unknown[];
      if (frame.index >= frame.source.length) {
        ancestors.delete(frame.source);
        stack.pop();
        continue;
      }
      const i = frame.index++;
      if (!Object.hasOwn(frame.source, i)) continue;
      const entry = frame.source[i];
      const childTarget = createCloneContainer(entry);
      if (childTarget === undefined) {
        target[i] = cloneLeafValue(entry);
        continue;
      }
      const childSource = entry as unknown[] | Record<string, unknown>;
      if (ancestors.has(childSource)) {
        throw new WtProtocolError(ErrorCode.InvalidCommand, 'Cannot clone cyclic value');
      }
      target[i] = childTarget;
      ancestors.add(childSource);
      stack.push({
        source: childSource,
        target: childTarget,
        ...(Array.isArray(childSource) ? {} : { keys: Object.keys(childSource) }),
        index: 0,
      });
      continue;
    }
    const keys = frame.keys ?? [];
    if (frame.index >= keys.length) {
      ancestors.delete(frame.source);
      stack.pop();
      continue;
    }
    const key = keys[frame.index++];
    if (key === undefined) continue;
    const entry = frame.source[key];
    const target = frame.target as Record<string, unknown>;
    const childTarget = createCloneContainer(entry);
    if (childTarget === undefined) {
      setOwnProperty(target, key, cloneLeafValue(entry));
      continue;
    }
    const childSource = entry as unknown[] | Record<string, unknown>;
    if (ancestors.has(childSource)) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Cannot clone cyclic value');
    }
    setOwnProperty(target, key, childTarget);
    ancestors.add(childSource);
    stack.push({
      source: childSource,
      target: childTarget,
      ...(Array.isArray(childSource) ? {} : { keys: Object.keys(childSource) }),
      index: 0,
    });
  }
  return rootTarget;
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
