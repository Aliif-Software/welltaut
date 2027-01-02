import { ErrorCode } from '../constants';
import type { Primitive, EngineValue, DecimalShape, ValueNode } from '../core/model';
import { isLargeSparseArray, mapArrayGraph } from '../core/transaction-values';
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
    () => {
      throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Cyclic array is not supported');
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
  if (!Array.isArray(value) || (!inferDecimal && !Array.isArray(previousShape))) return undefined;

  // One shared array may inherit different decimal slots at different paths.
  type Previous = readonly EngineValue[] | undefined;
  type Shape = readonly (DecimalShape | null)[] | undefined;
  interface Frame {
    readonly value: readonly EngineValue[];
    readonly previous: Previous;
    readonly textColumn: boolean;
    readonly shape: Shape;
    index: number;
    result?: (DecimalShape | null)[];
  }
  const memo = new Map<readonly EngineValue[], Map<Previous, Map<Shape, Frame>>>();
  const stack: Frame[] = [];
  function visit(
    items: EngineValue[],
    prior: EngineValue | undefined,
    decimal: DecimalShape | null | undefined,
  ): Shape {
    const priorItems = inferDecimal && Array.isArray(prior) ? prior : undefined;
    const shape = Array.isArray(decimal) ? decimal : undefined;
    let byPrevious = memo.get(items);
    if (!byPrevious) memo.set(items, (byPrevious = new Map()));
    let byShape = byPrevious.get(priorItems);
    if (!byShape) byPrevious.set(priorItems, (byShape = new Map()));
    const cached = byShape.get(shape);
    if (cached) {
      if (stack.includes(cached)) throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Cyclic array');
      return cached.result;
    }
    const textColumn =
      !!priorItems?.length &&
      items.length > priorItems.length &&
      !shape &&
      priorItems.every((v) => typeof v === 'string');
    const frame: Frame = { value: items, previous: priorItems, shape, textColumn, index: 0 };
    byShape.set(shape, frame);
    stack.push(frame);
    return undefined;
  }

  function assign(frame: Frame, shape: DecimalShape | undefined): void {
    if (!shape) return;
    const result = (frame.result ??= Array.from({ length: frame.value.length }, () => null));
    result[frame.index - 1] = shape;
  }

  visit(value, previous, previousShape);
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (!frame) break;
    if (frame.index === 0 && isLargeSparseArray(frame.value)) {
      throw new DecimalError(ErrorCode.EvalTypeMismatch, 'Sparse array is not supported');
    }
    if (frame.index >= frame.value.length) {
      stack.pop();
      const parent = stack[stack.length - 1];
      if (!parent) return frame.result;
      assign(parent, frame.result);
      continue;
    }
    const i = frame.index++;
    const entry = frame.value[i];
    const prior = frame.previous?.[i];
    const shape = frame.shape?.[i];
    if (Array.isArray(entry)) {
      // Cached shapes are ready now. A new child fills this slot when its frame completes.
      assign(frame, visit(entry, prior, shape));
    } else if (typeof entry === 'string' && !frame.textColumn) {
      assign(frame, overrideDecimalShape(entry, prior, shape, inferDecimal));
    }
  }
  return undefined;
}
