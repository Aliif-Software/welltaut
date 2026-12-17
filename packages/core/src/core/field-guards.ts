import { FieldMetadataKey } from '../constants';
import {
  HiddenValueBehavior,
  PrecisionMode,
  type EngineValue,
  type FieldValidationRule,
} from './model';

export function isPlainRecord<T>(value: T): value is T & Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isHiddenValueBehavior(value: unknown): value is HiddenValueBehavior {
  return (
    value === HiddenValueBehavior.Omit ||
    value === HiddenValueBehavior.Preserve ||
    value === HiddenValueBehavior.Reset
  );
}

export function isPrecisionMode(value: unknown): value is PrecisionMode {
  return value === PrecisionMode.Standard || value === PrecisionMode.Decimal;
}

export function isValidationRule(value: unknown): value is FieldValidationRule {
  return (
    isPlainRecord(value) &&
    typeof value[FieldMetadataKey.Rule] === 'string' &&
    typeof value['message'] === 'string' &&
    (value['severity'] === undefined ||
      value['severity'] === 'error' ||
      value['severity'] === 'warning')
  );
}

export function isValidEngineValue(
  value: unknown,
  ancestors?: Set<readonly unknown[]>,
  checkArray?: (value: readonly unknown[]) => boolean,
): value is EngineValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value) === false) return false;
  // Reusing the same array in separate branches is valid. Only reject ancestor references.
  const active = ancestors ?? new Set<readonly unknown[]>();
  if (active.has(value) || (checkArray && !checkArray(value))) return false;
  active.add(value);
  for (let i = 0; i < value.length; i++) {
    if (
      Object.hasOwn(value, i) === false ||
      isValidEngineValue(value[i], active, checkArray) === false
    ) {
      return false;
    }
  }
  active.delete(value);
  return true;
}
