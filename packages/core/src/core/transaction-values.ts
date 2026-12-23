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

const LARGE_SPARSE_ARRAY_THRESHOLD = 1024;

export function isLargeSparseArray(value: readonly unknown[]): boolean {
  if (value.length <= LARGE_SPARSE_ARRAY_THRESHOLD) return false;
  // Named properties and symbols do not fill holes. Stop at the first missing index.
  for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i)) return true;
  return false;
}

export function ownArrayIndices(value: readonly unknown[]): number[] {
  const indices: number[] = [];
  for (const key of Object.getOwnPropertyNames(value)) {
    const idx = Number(key);
    if (Number.isInteger(idx) && idx >= 0 && idx < value.length && String(idx) === key) {
      indices.push(idx);
    }
  }
  return indices;
}

export function mapArrayGraph<T, R>(
  root: readonly T[],
  transform: (array: readonly T[], lookup: (child: readonly T[]) => R) => R,
  onCycle?: () => never,
): R {
  const results = new WeakMap<readonly T[], R>();
  const visited = new WeakSet<readonly T[]>();
  const active = new Set<readonly T[]>();
  const order: (readonly T[])[] = [];
  const stack: { readonly array: readonly T[]; readonly sparseIndices?: readonly number[]; index: number }[] = [
    { array: root, ...(isLargeSparseArray(root) ? { sparseIndices: ownArrayIndices(root) } : {}), index: 0 },
  ];
  visited.add(root);
  active.add(root);
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (!top) break;
    const limit = top.sparseIndices ? top.sparseIndices.length : top.array.length;
    if (top.index >= limit) {
      active.delete(top.array);
      order.push(top.array);
      stack.pop();
      continue;
    }
    const idx = top.sparseIndices ? top.sparseIndices[top.index++] : top.index++;
    if (idx === undefined) continue;
    const item = top.array[idx];
    if (!Array.isArray(item)) continue;
    if (active.has(item)) {
      if (onCycle) onCycle();
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Cyclic array is not supported');
    }
    if (!visited.has(item)) {
      visited.add(item);
      active.add(item);
      stack.push({
        array: item,
        ...(isLargeSparseArray(item) ? { sparseIndices: ownArrayIndices(item) } : {}),
        index: 0,
      });
    }
  }
  const lookup = (child: readonly T[]): R => results.get(child) as R;
  for (const array of order) results.set(array, transform(array, lookup));
  return lookup(root);
}

export function snapshotValue(value: EngineValue): ReadonlyEngineValue {
  if (!Array.isArray(value)) return cloneValue(value);
  const memo = new WeakMap<readonly unknown[], unknown[]>();
  const active = new Set<readonly unknown[]>();
  const rootCopy: unknown[] = [];
  rootCopy.length = value.length;
  memo.set(value, rootCopy);
  active.add(value);
  const stack: {
    readonly source: readonly unknown[];
    readonly target: unknown[];
    readonly sparseIndices?: readonly number[];
    index: number;
  }[] = [
    {
      source: value,
      target: rootCopy,
      ...(isLargeSparseArray(value) ? { sparseIndices: ownArrayIndices(value) } : {}),
      index: 0,
    },
  ];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    const limit = frame.sparseIndices ? frame.sparseIndices.length : frame.source.length;
    if (frame.index >= limit) {
      active.delete(frame.source);
      Object.freeze(frame.target);
      stack.pop();
      continue;
    }
    const i = frame.sparseIndices ? frame.sparseIndices[frame.index++] : frame.index++;
    if (i === undefined || !Object.hasOwn(frame.source, i)) continue;
    const item = frame.source[i];
    if (!Array.isArray(item)) {
      frame.target[i] = cloneLeafValue(item);
      continue;
    }
    if (active.has(item)) {
      throw new WtProtocolError(ErrorCode.InvalidCommand, 'Cannot snapshot cyclic value');
    }
    let child = memo.get(item);
    if (!child) {
      child = [];
      child.length = item.length;
      memo.set(item, child);
      active.add(item);
      stack.push({
        source: item,
        target: child,
        ...(isLargeSparseArray(item) ? { sparseIndices: ownArrayIndices(item) } : {}),
        index: 0,
      });
    }
    frame.target[i] = child;
  }
  return rootCopy as ReadonlyEngineValue;
}

/** Freeze detached field values once per array, including repeated siblings. */
export function freezeEngineValue(value: EngineValue): EngineValue {
  if (!Array.isArray(value) || Object.isFrozen(value)) return value;
  const stack: EngineValue[][] = [];
  function enqueue(item: EngineValue | undefined): void {
    if (!Array.isArray(item) || Object.isFrozen(item)) return;
    // Mark on discovery so a second edge cannot enqueue the same array.
    Object.freeze(item);
    stack.push(item);
  }
  enqueue(value);
  while (stack.length) {
    const current = stack.pop();
    if (!current) break;
    if (isLargeSparseArray(current)) {
      for (const index of ownArrayIndices(current)) enqueue(current[index]);
    } else {
      for (const item of current) enqueue(item);
    }
  }
  return value;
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
      ...(node.decimal ? { decimal: cloneValue(node.decimal) as NonNullable<typeof node.decimal> } : {}),
    };
  }
  return { kind: 'error', error: cloneEvalError(node.error) };
}

// Keep unvalidated JavaScript inputs detached without treating records or dates as EngineValue.
interface CloneFrame {
  readonly source: unknown[] | Record<string, unknown>;
  readonly target: unknown[] | Record<string, unknown>;
  readonly keys?: readonly string[];
  readonly indices?: readonly number[];
  index: number;
}

function createCloneContainer(value: unknown): unknown[] | Record<string, unknown> | undefined {
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    copy.length = value.length;
    return copy;
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.getPrototypeOf(value) === null ? (Object.create(null) as Record<string, unknown>) : {};
  }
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
  const memo = new WeakMap<object, unknown[] | Record<string, unknown>>([[rootSource, rootTarget]]);
  const frameFor = (source: CloneFrame['source'], target: CloneFrame['target']): CloneFrame => {
    if (!Array.isArray(source)) return { source, target, index: 0, keys: Object.keys(source) };
    return { source, target, index: 0, ...(isLargeSparseArray(source) ? { indices: ownArrayIndices(source) } : {}) };
  };
  const stack: CloneFrame[] = [frameFor(rootSource, rootTarget)];
  const visit = (entry: unknown): unknown => {
    if (entry === null || typeof entry !== 'object' || entry instanceof Date) return cloneLeafValue(entry);
    const childSource = entry as unknown[] | Record<string, unknown>;
    if (ancestors.has(childSource)) throw new WtProtocolError(ErrorCode.InvalidCommand, 'Cannot clone cyclic value');
    let childTarget = memo.get(childSource);
    if (!childTarget) {
      childTarget = createCloneContainer(childSource);
      if (!childTarget) return cloneLeafValue(childSource);
      memo.set(childSource, childTarget);
      ancestors.add(childSource);
      stack.push(frameFor(childSource, childTarget));
    }
    return childTarget;
  };
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (Array.isArray(frame.source)) {
      const limit = frame.indices?.length ?? frame.source.length;
      if (frame.index >= limit) {
        ancestors.delete(frame.source);
        stack.pop();
        continue;
      }
      const i = frame.indices ? frame.indices[frame.index++] : frame.index++;
      if (i !== undefined && Object.hasOwn(frame.source, i)) (frame.target as unknown[])[i] = visit(frame.source[i]);
      continue;
    }
    const keys = frame.keys ?? [];
    if (frame.index >= keys.length) {
      ancestors.delete(frame.source);
      stack.pop();
      continue;
    }
    const key = keys[frame.index++];
    if (key !== undefined) setOwnProperty(frame.target as Record<string, unknown>, key, visit(frame.source[key]));
  }
  return rootTarget;
}

export function markPairSeen(seen: WeakMap<object, WeakSet<object>>, a: object, b: object): boolean {
  let pairSeen = seen.get(a);
  if (pairSeen?.has(b)) return true;
  if (!pairSeen) seen.set(a, (pairSeen = new WeakSet()));
  pairSeen.add(b);
  return false;
}

export function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right) || (left === 0 && right === 0)) return true;
  let seen: WeakMap<object, WeakSet<object>> | undefined;
  const stack: [unknown, unknown][] = [[left, right]];
  while (stack.length > 0) {
    const pair = stack.pop();
    if (!pair) break;
    const [a, b] = pair;
    if (Object.is(a, b) || (a === 0 && b === 0)) continue;
    if (a instanceof Date || b instanceof Date) {
      if (!(a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime()))) return false;
      continue;
    }
    if (a instanceof RegExp || b instanceof RegExp) {
      if (
        !(
          a instanceof RegExp &&
          b instanceof RegExp &&
          a.source === b.source &&
          a.flags === b.flags &&
          a.lastIndex === b.lastIndex
        )
      )
        return false;
      continue;
    }
    if (Array.isArray(a) && Array.isArray(b)) {
      if (a.length !== b.length) return false;
      if (markPairSeen((seen ??= new WeakMap()), a, b)) continue;
      if (isLargeSparseArray(a) || isLargeSparseArray(b)) {
        const aKeys = ownArrayIndices(a);
        const bKeys = ownArrayIndices(b);
        if (aKeys.length !== bKeys.length) return false;
        for (let j = 0; j < aKeys.length; j += 1) {
          const idx = aKeys[j];
          if (idx === undefined || bKeys[j] !== idx) return false;
          stack.push([a[idx], b[idx]]);
        }
        continue;
      }
      for (let i = 0; i < a.length; i += 1) {
        if (Object.hasOwn(a, i) !== Object.hasOwn(b, i)) return false;
        stack.push([a[i], b[i]]);
      }
      continue;
    }
    if (Array.isArray(a) || Array.isArray(b)) return false;
    if (a instanceof Map || b instanceof Map) {
      if (!(a instanceof Map && b instanceof Map && a.size === b.size)) return false;
      if (markPairSeen((seen ??= new WeakMap()), a, b)) continue;
      for (const [key, val] of a) {
        if (!b.has(key)) return false;
        stack.push([val, b.get(key)]);
      }
      continue;
    }
    if (a instanceof Set || b instanceof Set) {
      if (!(a instanceof Set && b instanceof Set && a.size === b.size)) return false;
      for (const item of a) if (!b.has(item)) return false;
      continue;
    }
    if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
      if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
      if (
        (a instanceof Number && b instanceof Number) ||
        (a instanceof String && b instanceof String) ||
        (a instanceof Boolean && b instanceof Boolean)
      ) {
        if (!Object.is(a.valueOf(), b.valueOf()) && !(a.valueOf() === 0 && b.valueOf() === 0)) return false;
        continue;
      }
      const aKeys = Object.keys(a);
      const bKeys = Object.keys(b);
      if (aKeys.length !== bKeys.length) return false;
      if (markPairSeen((seen ??= new WeakMap()), a, b)) continue;
      for (const key of aKeys) {
        if (!Object.hasOwn(b, key)) return false;
        stack.push([(a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]]);
      }
      continue;
    }
    return false;
  }
  return true;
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
    return valuesEqual(left.value, right.value) && valuesEqual(left.decimal, right.decimal);
  }
  if (left.kind === 'error' && right.kind === 'error') {
    return evalErrorsEqual(left.error, right.error);
  }
  return false;
}
