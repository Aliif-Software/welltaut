/** Freeze isolated JSON data at the publication boundary, including nested array values. */
export function immutable<T>(value: T): T {
  const stack: unknown[] = [value];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) continue;
    Object.freeze(item);
    for (const child of Object.values(item)) {
      if (child && typeof child === 'object') stack.push(child);
    }
  }
  return value;
}

/** Compare data from two replies without assuming object key order or identity. */
export function sameData(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left))
    return Array.isArray(right) && left.length === right.length && left.every((v, i) => sameData(v, right[i]));
  if (Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((k) => Object.hasOwn(right, k) && sameData(Reflect.get(left, k), Reflect.get(right, k)))
  );
}
