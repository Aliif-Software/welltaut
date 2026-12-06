import type { Primitive, EngineValue, DecimalShape, ValueNode } from '../core/model';
import { BigDecimal, type DecimalArithmetic } from './big-decimal';

export type RuntimeValue = Primitive | BigDecimal | RuntimeValue[];

export function encodeValue(value: RuntimeValue): Extract<ValueNode, { kind: 'value' }> {
  if (value instanceof BigDecimal) return { kind: 'value', value: value.toString(), decimal: true };
  if (!Array.isArray(value)) return { kind: 'value', value };
  const entries = value.map(encodeValue);
  const decimal = entries.map((entry) => entry.decimal ?? null);
  return {
    kind: 'value',
    value: entries.map((entry) => entry.value),
    ...(decimal.some((entry) => entry !== null) ? { decimal } : {}),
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
  if (Array.isArray(value) && Array.isArray(shape)) {
    return value.map((entry, index) => decodeValue(entry, shape[index], arithmetic));
  }
  return value;
}
