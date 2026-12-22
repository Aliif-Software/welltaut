import type { Primitive, EngineValue, DecimalShape, ValueNode } from '../core/model';
import { mapArrayGraph } from '../core/transaction-values';
import { DecimalError, isExactNumeric, type ExactNumeric, type DecimalArithmetic } from './big-decimal';

export type RuntimeValue = Primitive | ExactNumeric | RuntimeValue[];

export function encodeValue(value: RuntimeValue, arithmetic: DecimalArithmetic): Extract<ValueNode, { kind: 'value' }> {
  if (isExactNumeric(value)) {
    return { kind: 'value', value: arithmetic.materialize(value).toString(), decimal: true };
  }
  if (!Array.isArray(value)) return { kind: 'value', value };
  const root = mapArrayGraph<RuntimeValue, { value: EngineValue[]; decimal: (DecimalShape | null)[] | undefined }>(
    value,
    (current, lookup) => {
      const values: EngineValue[] = [];
      values.length = current.length;
      let shapes: (DecimalShape | null)[] | undefined;
      for (let i = 0; i < current.length; i += 1) {
        const entry = current[i];
        if (isExactNumeric(entry)) {
          values[i] = arithmetic.materialize(entry).toString();
          (shapes ??= Array.from({ length: current.length }, () => null))[i] = true;
        } else if (Array.isArray(entry)) {
          const encoded = lookup(entry);
          values[i] = encoded.value;
          if (encoded.decimal) (shapes ??= Array.from({ length: current.length }, () => null))[i] = encoded.decimal;
        } else {
          values[i] = entry ?? null;
        }
      }
      return { value: values, decimal: shapes };
    },
  );
  return {
    kind: 'value',
    value: root.value,
    ...(root.decimal ? { decimal: root.decimal } : {}),
  };
}

export function decodeValue(
  value: EngineValue,
  shape: DecimalShape | null | undefined,
  arithmetic: DecimalArithmetic,
): RuntimeValue {
  if (shape === true && typeof value === 'string') {
    return arithmetic.parse(value, arithmetic.maxIntermediateDigits);
  }
  if (!Array.isArray(value) || !Array.isArray(shape)) return value;
  const memo = new WeakMap<readonly EngineValue[], WeakMap<readonly (DecimalShape | null)[], RuntimeValue[]>>();
  const lookup = (arr: readonly EngineValue[], s: readonly (DecimalShape | null)[]): RuntimeValue[] | undefined =>
    memo.get(arr)?.get(s);
  const store = (arr: readonly EngineValue[], s: readonly (DecimalShape | null)[], out: RuntimeValue[]): void => {
    let inner = memo.get(arr);
    if (!inner) {
      inner = new WeakMap();
      memo.set(arr, inner);
    }
    inner.set(s, out);
  };
  const rootOut: RuntimeValue[] = [];
  rootOut.length = value.length;
  store(value, shape, rootOut);
  const stack: {
    readonly value: readonly EngineValue[];
    readonly shape: readonly (DecimalShape | null)[];
    readonly target: RuntimeValue[];
  }[] = [{ value, shape, target: rootOut }];
  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) break;
    for (let i = 0; i < frame.value.length; i += 1) {
      const entry = frame.value[i];
      const entryShape = frame.shape[i];
      if (entryShape === true && typeof entry === 'string') {
        frame.target[i] = arithmetic.parse(entry, arithmetic.maxIntermediateDigits);
      } else if (Array.isArray(entry) && Array.isArray(entryShape)) {
        const existing = lookup(entry, entryShape);
        if (existing) {
          frame.target[i] = existing;
        } else {
          const child: RuntimeValue[] = [];
          child.length = entry.length;
          store(entry, entryShape, child);
          frame.target[i] = child;
          stack.push({ value: entry, shape: entryShape, target: child });
        }
      } else {
        frame.target[i] = entry ?? null;
      }
    }
  }
  return rootOut;
}

export function overrideDecimalShape(
  value: EngineValue,
  previous: EngineValue | undefined,
  previousShape: DecimalShape | null | undefined,
  inferDecimal: DecimalArithmetic | undefined,
): DecimalShape | undefined {
  if (typeof value === 'string') {
    if (previousShape === true) return true;
    if (!inferDecimal || (previous !== null && previous !== undefined)) return undefined;
    try {
      inferDecimal.parse(value, inferDecimal.maxIntermediateDigits);
      return true;
    } catch (error) {
      if (!(error instanceof DecimalError)) throw error;
      return undefined;
    }
  }
  if (!Array.isArray(value)) return undefined;
  type Node = {
    readonly value: readonly EngineValue[];
    readonly previous: readonly EngineValue[] | undefined;
    readonly previousShape: readonly (DecimalShape | null)[] | undefined;
  };
  const postOrder: Node[] = [];
  const memo = new WeakMap<readonly EngineValue[], DecimalShape | null>();
  const visited = new WeakSet<readonly EngineValue[]>();
  const isUnkeyed = (node: Node): boolean => node.previous === undefined && node.previousShape === undefined;
  const dfs: { readonly node: Node; index: number }[] = [
    {
      node: {
        value,
        previous: Array.isArray(previous) ? previous : undefined,
        previousShape: Array.isArray(previousShape) ? previousShape : undefined,
      },
      index: 0,
    },
  ];
  while (dfs.length > 0) {
    const frame = dfs[dfs.length - 1];
    if (!frame) break;
    if (frame.index >= frame.node.value.length) {
      postOrder.push(frame.node);
      dfs.pop();
      continue;
    }
    const i = frame.index++;
    const entry = frame.node.value[i];
    if (!Array.isArray(entry)) continue;
    const childPrev = frame.node.previous?.[i];
    const childShape = frame.node.previousShape?.[i];
    const child: Node = {
      value: entry,
      previous: Array.isArray(childPrev) ? childPrev : undefined,
      previousShape: Array.isArray(childShape) ? childShape : undefined,
    };
    if (isUnkeyed(child)) {
      if (visited.has(entry)) continue;
      visited.add(entry);
    }
    dfs.push({ node: child, index: 0 });
  }
  let rootResult: DecimalShape | null = null;
  for (const node of postOrder) {
    let shapes: (DecimalShape | null)[] | undefined;
    for (let i = 0; i < node.value.length; i += 1) {
      const entry = node.value[i];
      const childPrev = node.previous?.[i];
      const childShape = node.previousShape?.[i];
      let resolved: DecimalShape | null = null;
      if (typeof entry === 'string') {
        if (childShape === true) resolved = true;
        else if (inferDecimal && (childPrev === null || childPrev === undefined)) {
          try {
            inferDecimal.parse(entry, inferDecimal.maxIntermediateDigits);
            resolved = true;
          } catch (error) {
            if (!(error instanceof DecimalError)) throw error;
          }
        }
      } else if (Array.isArray(entry)) {
        resolved = memo.get(entry) ?? null;
      }
      if (resolved !== null) {
        (shapes ??= Array.from({ length: node.value.length }, () => null))[i] = resolved;
      }
    }
    const result = shapes ?? null;
    memo.set(node.value, result);
    if (node.value === value && node === postOrder[postOrder.length - 1]) rootResult = result;
  }
  return rootResult ?? undefined;
}
