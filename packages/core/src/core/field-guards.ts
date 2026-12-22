import { FieldMetadataKey } from '../constants';
import { HiddenValueBehavior, PrecisionMode, type EngineValue, type FieldValidationRule } from './model';

export function isPlainRecord<T>(value: T): value is T & Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isHiddenValueBehavior(value: unknown): value is HiddenValueBehavior {
  return (
    value === HiddenValueBehavior.Omit || value === HiddenValueBehavior.Preserve || value === HiddenValueBehavior.Reset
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
    (value['severity'] === undefined || value['severity'] === 'error' || value['severity'] === 'warning')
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
  const added: (readonly unknown[])[] = [];
  const valid = new WeakSet<readonly unknown[]>();
  const cleanup = () => {
    for (const entry of added) active.delete(entry);
  };
  if (active.has(value) || (checkArray && !checkArray(value))) return false;
  active.add(value);
  added.push(value);
  const stack: { readonly array: readonly unknown[]; index: number }[] = [{ array: value, index: 0 }];
  while (stack.length > 0) {
    const top = stack[stack.length - 1];
    if (!top) break;
    if (top.index >= top.array.length) {
      active.delete(top.array);
      valid.add(top.array);
      stack.pop();
      continue;
    }
    const i = top.index++;
    if (Object.hasOwn(top.array, i) === false) {
      cleanup();
      return false;
    }
    const item: unknown = top.array[i];
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) {
        cleanup();
        return false;
      }
      continue;
    }
    if (Array.isArray(item) === false) {
      cleanup();
      return false;
    }
    if (valid.has(item)) continue;
    if (active.has(item) || (checkArray && !checkArray(item))) {
      cleanup();
      return false;
    }
    active.add(item);
    added.push(item);
    stack.push({ array: item, index: 0 });
  }
  return true;
}
